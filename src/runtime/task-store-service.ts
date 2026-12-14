import type { ModelChoice, ModelPin } from '../contracts/model-types.js';
import { createHash, randomUUID } from 'node:crypto';
import { projectSlug as canonicalSlug } from '../kernel/project-slug.js';
import { normalizeScopeId, parseWorkstreamScopeSlug, workstreamScopeId } from '../contracts/context-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type { ApprovalRepo, TaskRepo } from '../contracts/ports.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskHumanCheckReason, TaskRecord } from '../contracts/types.js';
import { CircuitBreaker } from '../kernel/circuit-breaker.js';
import { redactJson, redactSecrets } from '../kernel/dlp.js';
import { stableJson } from '../kernel/stable-json.js';

export class TaskStoreService {
  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly eventBus: EventBusPort,
    private readonly breaker = new CircuitBreaker(),
    private readonly approvalRepo?: ApprovalRepo,
    private readonly pinModel?: (scope: string, payload: Record<string, unknown>, once?: ModelChoice) => ModelPin,
  ) {}

  reconcileOnStartup(): { recoveredIds: string[]; needsCheckIds: string[] } {
    const active = this.taskRepo.listActive();
    const recoveredIds: string[] = [];
    const needsCheckIds: string[] = [];

    for (const task of active) {
      if (task.kind === 'system-sandbox' && (task.status === 'queued' || task.status === 'waiting_approval')) {
        this.taskRepo.updateStatus(task.id, 'cancelled');
        continue;
      }
      if (task.status !== 'running' && task.status !== 'waiting_approval') continue;
      if (task.sideEffect || task.status === 'waiting_approval') {
        const wasApproval = task.status === 'waiting_approval';
        const reason: TaskHumanCheckReason = wasApproval ? 'approval_interrupted' : 'crash_interrupted';
        this.taskRepo.updateStatus(task.id, 'needs_human_check', undefined, reason);
        needsCheckIds.push(task.id);
        this.eventBus.emit('task.updated', {
          taskId: task.id, scopeId: task.scopeId,
          status: 'needs_human_check',
          summary: wasApproval
            ? 'Approval prompt interrupted by service restart; awaiting human check.'
            : 'Interrupted during previous run with side effects; awaiting human check.',
        });
      } else {
        this.taskRepo.updateStatus(task.id, 'queued');
        recoveredIds.push(task.id);
        this.eventBus.emit('task.updated', {
          taskId: task.id, scopeId: task.scopeId,
          status: 'queued',
          summary: 'Re-queued idempotent task after restart.',
        });
      }
    }
    if (this.approvalRepo) {
      for (const appr of this.approvalRepo.listPending()) {
        this.approvalRepo.resolve(appr.id, 'denied', 'Cleared orphaned approval after service restart');
      }
    }
    return { recoveredIds, needsCheckIds };
  }

  dispatchTask(input: DispatchTaskInput, once?: ModelChoice): DispatchTaskResult {
    if (input.kind.trim() === 'system-sandbox') throw new Error('Reserved task kind');
    if (!input.kind.trim() || !input.title.trim()) throw new Error('Task kind and title are required');
    if (input.queueProfile && !['fast', 'workspace', 'heavy'].includes(input.queueProfile)) throw new Error('Invalid queue profile');
    const mergedPayload = { ...input.payload };
    delete mergedPayload._model;
    delete mergedPayload._originScopeId;
    for (const key of ['skillIds', 'cwd', 'sandboxCommand', 'allowNetwork'] as const) {
      if (input[key] !== undefined) mergedPayload[key] = input[key];
    }
    const project = input.project?.trim() || (typeof mergedPayload.project === 'string' ? mergedPayload.project.trim() : '');
    const scopeId = project ? workstreamScopeId(canonicalSlug(project)) : normalizeScopeId(input.scopeId);
    const originScopeId = input.originScopeId?.trim() ? normalizeScopeId(input.originScopeId) : undefined;
    const projectSlug = parseWorkstreamScopeSlug(scopeId);
    if (project && !projectSlug) throw new Error('Invalid workstream slug');
    if (input.scopeId && scopeId !== input.scopeId) throw Object.assign(new Error('Task scope does not match project'), { code: 'TASK_CONFLICT' });
    if (projectSlug) mergedPayload.project = projectSlug;
    const normalizedKeys = input.resourceKeys
      ? [...new Set(input.resourceKeys.map((k) => k.trim()).filter(Boolean))].sort()
      : undefined;
    const sideEffect = Boolean(input.sideEffect || mergedPayload.sandboxCommand);
    const payloadJson = redactJson(mergedPayload);
    const idempotencyKey = input.idempotencyKey?.trim() || this.computeIdempotencyKey({ ...input, resourceKeys: normalizedKeys, sideEffect, payload: mergedPayload });
    if (!input.forceRerun) {
      const existing = this.taskRepo.findByActiveIdempotencyKey(idempotencyKey, scopeId);
      if (existing) {
        const { _model, _originScopeId, ...original } = JSON.parse(existing.payloadJson);
        if (once && (_model?.connectionId !== once.connectionId || _model?.model !== once.model)) {
          throw Object.assign(new Error('已有任务使用其他模型，请核对原任务'), { code: 'TASK_CONFLICT' });
        }
        if (input.idempotencyKey && input.kind !== 'workstream-step' &&
          (existing.kind !== input.kind.trim() || existing.title !== redactSecrets(input.title.trim()) ||
           existing.queueProfile !== (input.queueProfile ?? 'workspace') ||
           stableJson(existing.resourceKeys ?? []) !== stableJson(normalizedKeys ?? []) ||
           stableJson(original) !== stableJson(JSON.parse(payloadJson)))) {
          throw Object.assign(new Error('Idempotency key already belongs to a different instruction'), { code: 'TASK_CONFLICT' });
        }
        this.eventBus.emit('task.created', {
          taskId: existing.id, scopeId,
          kind: existing.kind,
          title: existing.title,
          queueProfile: existing.queueProfile,
          deduplicated: true,
        });
        return { task: existing, deduplicated: true };
      }
    }

    const pin = typeof mergedPayload.sandboxCommand === 'string' ? undefined : this.pinModel?.(scopeId, mergedPayload, once);
    this.breaker.checkTaskDispatchQuota();
    const now = new Date().toISOString();
    const payloadObj = JSON.parse(payloadJson) as Record<string, unknown>;
    if (pin) payloadObj._model = pin;
    if (originScopeId && originScopeId !== scopeId) payloadObj._originScopeId = originScopeId;
    const task: TaskRecord = {
      id: `task_${randomUUID()}`, scopeId,
      kind: input.kind.trim(),
      title: redactSecrets(input.title.trim()),
      queueProfile: input.queueProfile ?? 'workspace',
      status: 'queued',
      idempotencyKey: input.forceRerun ? `${idempotencyKey}:${randomUUID()}` : idempotencyKey,
      sideEffect,
      payloadJson: JSON.stringify(payloadObj),
      resourceKeys: normalizedKeys,
      createdAt: now,
      updatedAt: now,
    };

    this.taskRepo.create(task);
    this.eventBus.emit('task.created', {
      taskId: task.id, scopeId: task.scopeId,
      kind: task.kind,
      title: task.title,
      queueProfile: task.queueProfile,
      deduplicated: false,
    });
    return { task, deduplicated: false };
  }

  inspectTask(taskId: string): TaskRecord | null {
    return this.taskRepo.getById(taskId);
  }

  listTasks(limit = 50): TaskRecord[] {
    return this.taskRepo.list(limit);
  }

  listActiveTasks(): TaskRecord[] {
    return this.taskRepo.listActive();
  }

  private computeIdempotencyKey(input: DispatchTaskInput): string {
    const normalized = stableJson({
      kind: input.kind.trim(),
      title: input.title.trim(),
      queue: input.queueProfile ?? 'workspace',
      sideEffect: Boolean(input.sideEffect),
      resourceKeys: input.resourceKeys ?? [],
      payload: input.payload ?? {},
    });
    const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 24);
    return `${input.kind.trim()}:${digest}`;
  }
}
