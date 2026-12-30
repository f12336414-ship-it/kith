import { isPlanWorker } from '../permissions/worker-authority.js';
import type { ModelChoice, ModelPin } from '../../contracts/model-types.js'; import type { WorkerRoutingRequirements } from '../../contracts/worker-types.js';
import { createHash, randomUUID } from 'node:crypto';
import { projectSlug as canonicalSlug } from '../../kernel/project-slug.js';
import { isTempScopeId, normalizeScopeId, parseWorkstreamScopeSlug, workstreamScopeId } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { ApprovalRepo, SchedulerControlRepo, TaskRepo, WorkstreamRepo } from '../../contracts/ports.js';
import type { TaskCapabilityCeiling, TaskTrustedContext, TaskTrustedOrigin } from '../../contracts/task-control-types.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskHumanCheckReason, TaskRecord } from '../../contracts/types.js';
import { intersectCapabilityCeilings, isUserInitiatedOrigin, narrowerAutonomy, normalizeAutonomy } from '../../domain/permissions/capability-ceiling.js';
import { CircuitBreaker } from '../../kernel/circuit-breaker.js';
import { redactJson, redactSecrets } from '../../kernel/dlp.js';
import { stableJson } from '../../kernel/stable-json.js';
import { TaskLifecycleService } from './task-lifecycle-service.js';

export interface TaskStoreAdmissionOptions {
  workstreams?: Pick<WorkstreamRepo, 'getBySlug'>;
  schedulerControl?: SchedulerControlRepo;
  locks?: { releaseAll(taskId: string): number; releaseOrphaned?(): number };
  lifecycle?: TaskLifecycleService;
}

const FORGED_PAYLOAD_KEYS = ['_model', '_originScopeId', '_originMessageId', '_capability', '_parentTaskId', '_stopGeneration', '_origin', '_trusted', '_memoryLineage', '_worker', 'workerAssignment', 'workerId', 'workerProfile'] as const;

export class TaskStoreService {
  private readonly lifecycle: TaskLifecycleService;

  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly eventBus: EventBusPort,
    private readonly breaker = new CircuitBreaker(),
    private readonly approvalRepo?: ApprovalRepo,
    private readonly pinModel?: (scope: string, payload: Record<string, unknown>, once?: ModelChoice, requirements?: WorkerRoutingRequirements) => ModelPin,
    private readonly admission?: TaskStoreAdmissionOptions,
    lifecycle?: TaskLifecycleService,
  ) {
    this.lifecycle = lifecycle ?? admission?.lifecycle ?? new TaskLifecycleService(taskRepo);
  }

  reconcileOnStartup(): { recoveredIds: string[]; needsCheckIds: string[] } {
    const active = this.taskRepo.listActive();
    const recoveredIds: string[] = [];
    const needsCheckIds: string[] = [];
    const ctrl = this.admission?.schedulerControl?.getControlState();

    for (const task of active) {
      if (task.kind === 'system-sandbox' && (task.status === 'queued' || task.status === 'waiting_approval')) {
        this.lifecycle.cancel(task.id, { reason: 'Cancelled interrupted system sandbox task on startup.', ignoreTerminal: true });
        this.admission?.locks?.releaseAll(task.id);
        continue;
      }
      if (task.status === 'queued' && ctrl && (task.stopGeneration ?? 0) < ctrl.stopGeneration) {
        const receipt = { taskId: task.id, scopeId: task.scopeId, status: 'cancelled' as const, summary: 'Cancelled queued task from superseded stop generation.', finishedAt: new Date().toISOString() };
        this.lifecycle.cancel(task.id, { reason: receipt.summary, receipt, fromStatuses: ['queued'], ignoreTerminal: true });
        this.admission?.locks?.releaseAll(task.id);
        this.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'cancelled', summary: 'Cancelled stale queued task after stop generation advance.' });
        continue;
      }
      if (task.status !== 'running' && task.status !== 'waiting_approval') continue;
      if (task.sideEffect || task.effectStarted || task.status === 'waiting_approval') {
        const wasApproval = task.status === 'waiting_approval';
        const reason: TaskHumanCheckReason = wasApproval ? 'approval_interrupted' : 'crash_interrupted';
        this.lifecycle.pauseForReview(task.id, reason, { recovery: true });
        this.admission?.locks?.releaseAll(task.id);
        needsCheckIds.push(task.id);
        this.eventBus.emit('task.updated', {
          taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check',
          summary: wasApproval ? 'Approval prompt interrupted by service restart; awaiting human check.' : 'Interrupted during previous run with side effects; awaiting human check.',
        });
      } else {
        this.lifecycle.requeueAfterCrash(task.id);
        this.admission?.locks?.releaseAll(task.id);
        recoveredIds.push(task.id);
        this.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'queued', summary: 'Re-queued idempotent task after restart.' });
      }
    }
    this.admission?.locks?.releaseOrphaned?.();
    if (this.approvalRepo) {
      for (const appr of this.approvalRepo.listPending()) this.approvalRepo.resolve(appr.id, 'denied', 'Cleared orphaned approval after service restart');
    }
    return { recoveredIds, needsCheckIds };
  }

  dispatchTask(input: DispatchTaskInput, once?: ModelChoice, trusted?: TaskTrustedContext<TaskRecord>): DispatchTaskResult {
    const control = this.admission?.schedulerControl?.getControlState();
    if (control?.state === 'stopped') {
      throw Object.assign(new Error('系统处于急停状态，已阻止新任务受理；请先在界面恢复自动运行。'), { code: 'SCHEDULER_STOPPED' });
    }
    const kind = input.kind.trim();
    if (kind === 'system-sandbox') throw new Error('Reserved task kind');
    if (!kind || !input.title.trim()) throw new Error('Task kind and title are required');
    if (input.queueProfile && !['fast', 'workspace', 'heavy'].includes(input.queueProfile)) throw new Error('Invalid queue profile');

    const origin: TaskTrustedOrigin = trusted?.origin ?? (kind === 'workstream-step' ? 'workstream_schedule' : 'system');
    const mergedPayload = { ...input.payload };
    for (const key of FORGED_PAYLOAD_KEYS) delete mergedPayload[key];
    const externalCaller = origin === 'user_web' || origin === 'user_im' || origin === 'user_chat' || origin === 'subtask';
    if (externalCaller && (['workstream-step', 'mission-step', 'temp-worker'].includes(kind) || Object.hasOwn(mergedPayload, 'autonomy'))) {
      throw Object.assign(new Error('工作自动化须通过工位调度器运行'), { code: 'TASK_CONFLICT' });
    }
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

    const parent = trusted?.parentTaskId ? this.taskRepo.getById(trusted.parentTaskId) : null;
    if (trusted?.parentTaskId && !parent) throw Object.assign(new Error('父任务不存在，拒绝委派'), { code: 'TASK_CONFLICT' });
    if (origin === 'subtask' && parent) {
      if (isPlanWorker(parent)) throw Object.assign(new Error('计划执行任务禁止自行派发子任务'), { code: 'TASK_CONFLICT' });
      if (parent.capabilityCeiling?.ephemeralWorker || (parent.capabilityCeiling?.delegationDepth ?? 0) >= 1) {
        throw Object.assign(new Error('外包临时工禁止二次转包或派发子任务'), { code: 'TASK_CONFLICT' });
      }
      if (parent.scopeId === 'ws:discovery' && scopeId !== 'ws:discovery') {
        throw Object.assign(new Error('探索工位子任务禁止跨工位升级执行'), { code: 'TASK_CONFLICT' });
      }
      if (parent.scopeId?.startsWith('ws:') && scopeId !== parent.scopeId) {
        throw Object.assign(new Error('子任务禁止越权派发到其他工位'), { code: 'TASK_CONFLICT' });
      }
      if (parent.capabilityCeiling?.previewOnly && scopeId !== parent.scopeId) {
        throw Object.assign(new Error('仅预览子任务禁止扩大作用域'), { code: 'TASK_CONFLICT' });
      }
    }
    if (isTempScopeId(scopeId) && (!trusted?.ephemeralWorker || origin !== 'mission')) {
      throw Object.assign(new Error('临时外包作用域仅允许通过协作编排器签发'), { code: 'TASK_CONFLICT' });
    }

    const ceiling = this.buildCapabilityCeiling(scopeId, projectSlug ?? null, origin, mergedPayload, trusted, parent);
    const normalizedKeys = input.resourceKeys
      ? [...new Set(input.resourceKeys.map((k) => k.trim()).filter(Boolean))].sort()
      : undefined;
    if (normalizedKeys?.some(k => /^worker:/i.test(k))) throw new Error('Worker slot locks are coordinator-owned');
    const sideEffect = ceiling.readOnly ? false : Boolean(input.sideEffect || mergedPayload.sandboxCommand);
    const payloadJson = redactJson(mergedPayload);
    const idempotencyKey = input.idempotencyKey?.trim() || this.computeIdempotencyKey({ ...input, resourceKeys: normalizedKeys, sideEffect, payload: mergedPayload });

    const checkExisting = (existing: TaskRecord): DispatchTaskResult => {
      const { _model, _originScopeId, ...original } = JSON.parse(existing.payloadJson);
      if ((mergedPayload.mailRequest || original.mailRequest) && (existing.parentTaskId !== trusted?.parentTaskId || existing.originKind !== origin)) {
        throw Object.assign(new Error('Duplicate mail task has different delegation ancestry'), { code: 'TASK_CONFLICT' });
      }
      if (once && (_model?.connectionId !== once.connectionId || _model?.model !== once.model)) {
        throw Object.assign(new Error('已有任务使用其他模型，请核对原任务'), { code: 'TASK_CONFLICT' });
      }
      if (existing.capabilityCeiling?.previewOnly !== ceiling.previewOnly || existing.capabilityCeiling?.readOnly !== ceiling.readOnly) {
        throw Object.assign(new Error('幂等键与现有任务权限约束不匹配'), { code: 'TASK_CONFLICT' });
      }
      if (input.idempotencyKey && kind !== 'workstream-step' &&
        (existing.kind !== kind || existing.title !== redactSecrets(input.title.trim()) ||
         existing.queueProfile !== (input.queueProfile ?? 'workspace') ||
         stableJson(existing.resourceKeys ?? []) !== stableJson(normalizedKeys ?? []) ||
         stableJson(original) !== stableJson(JSON.parse(payloadJson)))) {
        throw Object.assign(new Error('Idempotency key already belongs to a different instruction'), { code: 'TASK_CONFLICT' });
      }
      this.eventBus.emit('task.created', {
        taskId: existing.id, scopeId, kind: existing.kind, title: existing.title, queueProfile: existing.queueProfile, deduplicated: true,
      });
      return { task: existing, deduplicated: true };
    };

    if (!input.forceRerun) {
      const existing = this.taskRepo.findByActiveIdempotencyKey(idempotencyKey, scopeId);
      if (existing) return checkExisting(existing);
    }

    const pin = typeof mergedPayload.sandboxCommand === 'string' ? undefined : this.pinModel?.(scopeId, mergedPayload, once, {kind,sideEffect,capabilityCeiling:ceiling});
    this.breaker.checkTaskDispatchQuota();
    const now = new Date().toISOString();
    const payloadObj = JSON.parse(payloadJson) as Record<string, unknown>;
    if (pin) payloadObj._model = pin;
    if (originScopeId && originScopeId !== scopeId) payloadObj._originScopeId = originScopeId;
    const task: TaskRecord = {
      id: `task_${randomUUID()}`, scopeId, kind, title: redactSecrets(input.title.trim()),
      queueProfile: input.queueProfile ?? 'workspace', status: 'queued',
      idempotencyKey: input.forceRerun ? `${idempotencyKey}:${randomUUID()}` : idempotencyKey,
      sideEffect, payloadJson: JSON.stringify(payloadObj), resourceKeys: normalizedKeys,
      originKind: origin, originMessageId: trusted?.originMessageId?.trim() || undefined, parentTaskId: trusted?.parentTaskId, stopGeneration: control?.stopGeneration ?? 0,
      capabilityCeiling: ceiling, createdAt: now, updatedAt: now,
    };

    try {
      if (trusted?.persistTask) trusted.persistTask(task);
      else this.taskRepo.create(task);
    } catch (err) {
      if (!input.forceRerun && err instanceof Error && /UNIQUE/i.test(err.message)) {
        const raced = this.taskRepo.findByActiveIdempotencyKey(idempotencyKey, scopeId);
        if (raced) return checkExisting(raced);
      }
      throw err;
    }
    this.eventBus.emit('task.created', {
      taskId: task.id, scopeId: task.scopeId, kind: task.kind, title: task.title, queueProfile: task.queueProfile, deduplicated: false,
    });
    return { task, deduplicated: false };
  }

  private buildCapabilityCeiling(
    scopeId: string,
    projectSlug: string | null,
    origin: TaskTrustedOrigin,
    mergedPayload: Record<string, unknown>,
    trusted?: TaskTrustedContext<TaskRecord>,
    parent?: TaskRecord | null,
  ): TaskCapabilityCeiling {
    let base: TaskCapabilityCeiling;
    if (isTempScopeId(scopeId)) {
      base = {
        autonomy: 'manual',
        ephemeralWorker: true,
        denyPlatformWrites: true,
        allowedWriteRoots: trusted?.allowedWriteRoots ?? [],
        origin,
        missionId: trusted?.missionId,
        missionNodeId: trusted?.missionNodeId,
        tempRole: trusted?.tempRole,
        delegationDepth: trusted?.delegationDepth ?? 1,
      };
    } else if (scopeId === 'ws:discovery') {
      const allowed = origin === 'discovery' || origin === 'recovery' || isUserInitiatedOrigin(origin) || (origin === 'subtask' && parent?.scopeId === 'ws:discovery');
      if (!allowed) throw Object.assign(new Error('无权访问探索工位只读范围'), { code: 'TASK_CONFLICT' });
      base = { autonomy: 'manual', readOnly: true, denyPlatformWrites: true, allowDiscoveryReadOnly: true, origin };
    } else if (projectSlug) {
      const ws = this.admission?.workstreams?.getBySlug(projectSlug);
      if (this.admission?.workstreams) {
        if (!ws) throw Object.assign(new Error(`工位不存在: ${projectSlug}`), { code: 'TASK_CONFLICT' });
        if (ws.status === 'done' || ws.status === 'archived' || ws.status === 'paused') {
          throw Object.assign(new Error(`工位当前状态为 ${ws.status}，已拒绝新任务`), { code: 'TASK_CONFLICT' });
        }
        const readOnlyRecovery = mergedPayload.recoveryMode === 'reconcile_readonly';
        const missionUser = origin === 'mission' && trusted?.userInitiated === true;
        if (ws.autonomy === 'manual' && !isUserInitiatedOrigin(origin) && !readOnlyRecovery && origin !== 'subtask' && !missionUser) {
          throw Object.assign(new Error('手动模式工位仅允许明确本人指令启动'), { code: 'TASK_CONFLICT' });
        }
        const requestedAutonomy = mergedPayload.autonomyLimit ?? mergedPayload.autonomy;
        base = {
          autonomy: requestedAutonomy ? narrowerAutonomy(requestedAutonomy, ws.autonomy) : normalizeAutonomy(ws.autonomy),
          ...(readOnlyRecovery ? { readOnly: true, denyPlatformWrites: true } : {}),
          origin,
          workstreamControlRevision: ws.controlRevision ?? 1,
        };
      } else {
        base = {
          autonomy: normalizeAutonomy(mergedPayload.autonomyLimit ?? mergedPayload.autonomy, 'full'),
          ...(mergedPayload.recoveryMode === 'reconcile_readonly' ? { readOnly: true, denyPlatformWrites: true } : {}),
          origin,
        };
      }
    } else {
      base = { autonomy: 'manual', origin };
    }
    const narrow = {
      origin, parentTaskId: trusted?.parentTaskId,
      previewOnly: trusted?.previewOnly ?? (mergedPayload.previewOnly === true ? true : undefined),
      readOnly: trusted?.readOnly, denyPlatformWrites: trusted?.denyPlatformWrites,
      allowDiscoveryReadOnly: trusted?.allowDiscoveryReadOnly, ephemeralWorker: trusted?.ephemeralWorker,
      allowedWriteRoots: trusted?.allowedWriteRoots,
      missionId: trusted?.missionId, missionNodeId: trusted?.missionNodeId,
      tempRole: trusted?.tempRole, delegationDepth: trusted?.delegationDepth, userInitiated: trusted?.userInitiated,
      memoryLineage: trusted?.memoryLineage,
    };
    const merged = intersectCapabilityCeilings(base, narrow);
    return parent?.capabilityCeiling ? intersectCapabilityCeilings(parent.capabilityCeiling, merged) : merged;
  }

  inspectTask(taskId: string): TaskRecord | null { return this.taskRepo.getById(taskId); }
  listTasks(limit = 50): TaskRecord[] { return this.taskRepo.list(limit); }
  listActiveTasks(): TaskRecord[] { return this.taskRepo.listActive(); }

  private computeIdempotencyKey(input: DispatchTaskInput): string {
    const normalized = stableJson({
      kind: input.kind.trim(), title: input.title.trim(), queue: input.queueProfile ?? 'workspace',
      sideEffect: Boolean(input.sideEffect), resourceKeys: input.resourceKeys ?? [], payload: input.payload ?? {},
    });
    const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 24);
    return `${input.kind.trim()}:${digest}`;
  }
}
