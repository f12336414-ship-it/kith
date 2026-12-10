import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { EventBusPort } from '../contracts/events.js';
import type { ApprovalRepo, TaskRepo, WorkstreamRepo } from '../contracts/ports.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskRecord } from '../contracts/types.js';
import { CircuitBreaker } from '../kernel/circuit-breaker.js';
import { redactSecrets } from '../kernel/dlp.js';

export class TaskStoreService {
  constructor(
    private readonly taskRepo: TaskRepo,
    private readonly eventBus: EventBusPort,
    private readonly breaker = new CircuitBreaker(),
    private readonly workstreamRepo?: WorkstreamRepo,
    private readonly approvalRepo?: ApprovalRepo
  ) {}

  reconcileOnStartup(): { recoveredIds: string[]; needsCheckIds: string[] } {
    const active = this.taskRepo.listActive();
    const recoveredIds: string[] = [];
    const needsCheckIds: string[] = [];

    for (const task of active) {
      if (task.status !== 'running' && task.status !== 'waiting_approval') continue;
      if (task.sideEffect || task.status === 'waiting_approval') {
        const wasApproval = task.status === 'waiting_approval';
        this.taskRepo.updateStatus(task.id, 'needs_human_check');
        needsCheckIds.push(task.id);
        this.eventBus.emit('task.updated', {
          taskId: task.id,
          status: 'needs_human_check',
          summary: wasApproval
            ? 'Approval prompt interrupted by service restart; awaiting human check.'
            : 'Interrupted during previous run with side effects; awaiting human check.',
        });
      } else {
        this.taskRepo.updateStatus(task.id, 'queued');
        recoveredIds.push(task.id);
        this.eventBus.emit('task.updated', {
          taskId: task.id,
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

  dispatchTask(input: DispatchTaskInput): DispatchTaskResult {
    const withSkills =
      input.skillIds?.length && !Array.isArray(input.payload?.skillIds)
        ? { ...(input.payload ?? {}), skillIds: input.skillIds }
        : (input.payload ?? {});
    const mergedPayload =
      input.project?.trim() && typeof withSkills.project !== 'string'
        ? { ...withSkills, project: input.project.trim() }
        : withSkills;
    const rawProject = typeof mergedPayload.project === 'string' ? mergedPayload.project : '';
    const projectSlug = rawProject.trim() ? path.basename(rawProject.trim().replace(/\.md$/i, '')).toLowerCase() : '';
    const idempotencyKey = input.idempotencyKey?.trim() || this.computeIdempotencyKey({ ...input, payload: mergedPayload });
    if (!input.forceRerun) {
      const existing = this.taskRepo.findByActiveIdempotencyKey(idempotencyKey);
      if (existing) {
        if (projectSlug) {
          this.workstreamRepo?.linkTask(projectSlug, existing.id);
        }
        this.eventBus.emit('task.created', {
          taskId: existing.id,
          kind: existing.kind,
          title: existing.title,
          queueProfile: existing.queueProfile,
          deduplicated: true,
        });
        return { task: existing, deduplicated: true };
      }
    }

    this.breaker.checkTaskDispatchQuota();
    const now = new Date().toISOString();
    const normalizedKeys = input.resourceKeys
      ? [...new Set(input.resourceKeys.map((k) => k.trim()).filter(Boolean))].sort()
      : undefined;
    const task: TaskRecord = {
      id: `task_${randomUUID().slice(0, 8)}`,
      kind: input.kind.trim(),
      title: redactSecrets(input.title.trim()),
      queueProfile: input.queueProfile ?? 'workspace',
      status: 'queued',
      idempotencyKey: input.forceRerun ? `${idempotencyKey}:${Date.now()}` : idempotencyKey,
      sideEffect: Boolean(input.sideEffect),
      payloadJson: redactSecrets(JSON.stringify(mergedPayload)),
      resourceKeys: normalizedKeys,
      createdAt: now,
      updatedAt: now,
    };

    if (this.taskRepo.createWithWorkstreamLink) {
      this.taskRepo.createWithWorkstreamLink(task, projectSlug || undefined);
    } else {
      this.taskRepo.create(task);
      if (projectSlug) {
        this.workstreamRepo?.linkTask(projectSlug, task.id);
      }
    }
    this.eventBus.emit('task.created', {
      taskId: task.id,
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

  listTasksByIds(ids: string[]): TaskRecord[] {
    return this.taskRepo.listByIds(ids);
  }

  listTasks(limit = 50): TaskRecord[] {
    return this.taskRepo.list(limit);
  }

  listActiveTasks(): TaskRecord[] {
    return this.taskRepo.listActive();
  }

  cancelTask(taskId: string): { cancelled: boolean; task: TaskRecord | null } {
    const existing = this.taskRepo.getById(taskId);
    if (!existing) return { cancelled: false, task: null };
    if (['done', 'failed', 'cancelled'].includes(existing.status)) {
      return { cancelled: false, task: existing };
    }
    this.taskRepo.updateStatus(taskId, 'cancelled');
    const updated = this.taskRepo.getById(taskId);
    this.eventBus.emit('task.cancelled', { taskId });
    this.eventBus.emit('task.updated', { taskId, status: 'cancelled', summary: 'Cancelled by user/partner.' });
    return { cancelled: true, task: updated };
  }

  private computeIdempotencyKey(input: DispatchTaskInput): string {
    const normalized = JSON.stringify({
      kind: input.kind.trim(),
      payload: input.payload ?? {},
    });
    const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 24);
    return `${input.kind.trim()}:${digest}`;
  }
}
