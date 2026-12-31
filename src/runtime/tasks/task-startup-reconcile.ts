import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type {
  ApprovalRepo,
  ExternalActionRepo,
  SchedulerControlRepo,
  TaskRepo,
  WorkstreamRepo,
} from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import type { TaskHumanCheckReason, TaskRecord } from '../../contracts/types.js';
import { TaskLifecycleService } from './task-lifecycle-service.js';

export interface TaskStartupReconcileDeps {
  taskRepo: TaskRepo;
  lifecycle: TaskLifecycleService;
  eventBus: EventBusPort;
  approvalRepo?: ApprovalRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listByTask' | 'listRecent'>;
  workstreams?: Pick<WorkstreamRepo, 'getBySlug'>;
  schedulerControl?: SchedulerControlRepo;
  locks?: { releaseAll(taskId: string): number; releaseOrphaned?(): number };
  isTaskPlanActive?: (task: TaskRecord) => boolean;
}

export interface TaskStartupReconcileResult {
  recoveredIds: string[];
  needsCheckIds: string[];
  preservedApprovalTaskIds: string[];
  cancelledIds: string[];
}

function listTaskActions(actionRepo: TaskStartupReconcileDeps['actionRepo'], taskId: string): number {
  if (!actionRepo) return 0;
  if (typeof actionRepo.listByTask === 'function') return actionRepo.listByTask(taskId).length;
  return actionRepo.listRecent({ taskId }).length;
}

function isApprovalTaskPlanValid(task: TaskRecord, deps: TaskStartupReconcileDeps): boolean {
  if (task.kind === 'system-sandbox') return false;
  const slug = parseWorkstreamScopeSlug(task.scopeId);
  if (slug && deps.workstreams) {
    const ws = deps.workstreams.getBySlug(slug);
    if (!ws || ws.status !== 'active') return false;
    const pinnedRev = task.capabilityCeiling?.workstreamControlRevision;
    if (pinnedRev !== undefined && (ws.controlRevision ?? 1) !== pinnedRev) return false;
  }
  if (deps.isTaskPlanActive) {
    try {
      if (!deps.isTaskPlanActive(task)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function selectRelevantApproval(task: TaskRecord, approvals: ApprovalRecord[]): ApprovalRecord | undefined {
  if (!approvals.length) return undefined;
  if (task.activeAttemptId) {
    const matched = approvals.find((a) => a.attemptId === task.activeAttemptId);
    if (matched) return matched;
  }
  return approvals[0];
}

function isNotExpired(appr: ApprovalRecord, nowMs: number): boolean {
  if (!appr.expiresAt) return true;
  const ts = Date.parse(appr.expiresAt);
  return Number.isFinite(ts) && ts > nowMs;
}

export function reconcileTasksOnStartup(deps: TaskStartupReconcileDeps): TaskStartupReconcileResult {
  const active = deps.taskRepo.listActive();
  const recoveredIds: string[] = [];
  const needsCheckIds: string[] = [];
  const preservedApprovalTaskIds: string[] = [];
  const cancelledIds: string[] = [];
  const preservedApprovalIds = new Set<string>();
  const ctrl = deps.schedulerControl?.getControlState();
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  for (const task of active) {
    if (task.kind === 'system-sandbox' && (task.status === 'queued' || task.status === 'waiting_approval')) {
      deps.lifecycle.cancel(task.id, { reason: 'Cancelled interrupted system sandbox task on startup.', ignoreTerminal: true });
      deps.locks?.releaseAll(task.id);
      cancelledIds.push(task.id);
      continue;
    }
    const stopGenStale = Boolean(ctrl && (task.stopGeneration ?? 0) < ctrl.stopGeneration);
    if (task.status === 'queued' && stopGenStale) {
      const receipt = {
        taskId: task.id, scopeId: task.scopeId, status: 'cancelled' as const,
        summary: 'Cancelled queued task from superseded stop generation.', finishedAt: nowIso,
      };
      deps.lifecycle.cancel(task.id, { reason: receipt.summary, receipt, fromStatuses: ['queued'], ignoreTerminal: true });
      deps.locks?.releaseAll(task.id);
      cancelledIds.push(task.id);
      deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'cancelled', summary: 'Cancelled stale queued task after stop generation advance.' });
      deps.eventBus.emit('task.cancelled', { taskId: task.id });
      continue;
    }
    if (task.status !== 'running' && task.status !== 'waiting_approval') continue;

    if (task.status === 'waiting_approval') {
      const taskApprovals = deps.approvalRepo?.listByTask?.(task.id) ?? [];
      const latest = selectRelevantApproval(task, taskApprovals);
      const hasEffect = Boolean(task.effectStarted);
      const hasActions = listTaskActions(deps.actionRepo, task.id) > 0;
      const planOk = isApprovalTaskPlanValid(task, deps);

      if (stopGenStale) {
        if (hasEffect || hasActions) {
          deps.lifecycle.pauseForReview(task.id, 'approval_interrupted', { recovery: true });
          deps.locks?.releaseAll(task.id);
          needsCheckIds.push(task.id);
          deps.eventBus.emit('task.updated', {
            taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check',
            summary: 'Approval-waiting task hit emergency stop after side effects started; awaiting human check.',
          });
          continue;
        }
        const receipt = {
          taskId: task.id, scopeId: task.scopeId, status: 'cancelled' as const,
          summary: 'Cancelled approval-waiting task from superseded stop generation.', finishedAt: nowIso,
        };
        deps.lifecycle.cancel(task.id, { reason: receipt.summary, receipt, fromStatuses: ['waiting_approval'], ignoreTerminal: true });
        deps.locks?.releaseAll(task.id);
        cancelledIds.push(task.id);
        deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'cancelled', summary: receipt.summary });
        deps.eventBus.emit('task.cancelled', { taskId: task.id });
        continue;
      }

      if (latest && latest.status === 'approved' && !latest.consumedAt && !hasEffect && !hasActions && planOk && latest.actionDigest && isNotExpired(latest, nowMs)) {
        deps.lifecycle.requeueFromApproval(task.id, latest.id, { recovery: true });
        deps.locks?.releaseAll(task.id);
        recoveredIds.push(task.id);
        deps.eventBus.emit('task.updated', {
          taskId: task.id, scopeId: task.scopeId, status: 'queued',
          summary: 'Re-queued task with persisted approval after service restart.',
        });
        continue;
      }

      if (latest && latest.status === 'denied' && !hasEffect && !hasActions && task.kind !== 'system-sandbox') {
        const summary = `审批已拒绝（${latest.title}），服务重启后已终止任务。`;
        const receipt = { taskId: task.id, scopeId: task.scopeId, status: 'cancelled' as const, summary, finishedAt: nowIso };
        deps.lifecycle.cancel(task.id, { reason: summary, receipt, fromStatuses: ['waiting_approval'], ignoreTerminal: true });
        deps.approvalRepo?.markConsumed?.(latest.id, task.activeAttemptId, nowIso);
        deps.locks?.releaseAll(task.id);
        cancelledIds.push(task.id);
        deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'cancelled', summary });
        deps.eventBus.emit('task.cancelled', { taskId: task.id });
        continue;
      }

      if (latest && latest.status === 'pending' && !hasEffect && !hasActions && planOk && latest.actionDigest && isNotExpired(latest, nowMs)) {
        deps.lifecycle.suspendApprovalOnRestart(task.id);
        deps.locks?.releaseAll(task.id);
        preservedApprovalIds.add(latest.id);
        preservedApprovalTaskIds.push(task.id);
        continue;
      }

      deps.lifecycle.pauseForReview(task.id, 'approval_interrupted', { recovery: true });
      deps.locks?.releaseAll(task.id);
      needsCheckIds.push(task.id);
      deps.eventBus.emit('task.updated', {
        taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check',
        summary: 'Approval prompt interrupted by service restart; awaiting human check.',
      });
      continue;
    }

    if (task.sideEffect || task.effectStarted || listTaskActions(deps.actionRepo, task.id) > 0) {
      const reason: TaskHumanCheckReason = 'crash_interrupted';
      deps.lifecycle.pauseForReview(task.id, reason, { recovery: true });
      deps.locks?.releaseAll(task.id);
      needsCheckIds.push(task.id);
      deps.eventBus.emit('task.updated', {
        taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check',
        summary: 'Interrupted during previous run with side effects; awaiting human check.',
      });
    } else if (stopGenStale) {
      const receipt = {
        taskId: task.id, scopeId: task.scopeId, status: 'cancelled' as const,
        summary: 'Cancelled interrupted read-only task from superseded stop generation.', finishedAt: nowIso,
      };
      deps.lifecycle.cancel(task.id, { reason: receipt.summary, receipt, fromStatuses: ['running'], ignoreTerminal: true });
      deps.locks?.releaseAll(task.id);
      cancelledIds.push(task.id);
      deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'cancelled', summary: receipt.summary });
      deps.eventBus.emit('task.cancelled', { taskId: task.id });
    } else {
      deps.lifecycle.requeueAfterCrash(task.id);
      deps.locks?.releaseAll(task.id);
      recoveredIds.push(task.id);
      deps.eventBus.emit('task.updated', {
        taskId: task.id, scopeId: task.scopeId, status: 'queued',
        summary: 'Re-queued idempotent task after restart.',
      });
    }
  }

  deps.locks?.releaseOrphaned?.();
  if (deps.approvalRepo) {
    for (const appr of deps.approvalRepo.listPending()) {
      if (preservedApprovalIds.has(appr.id)) continue;
      deps.approvalRepo.resolve(appr.id, 'denied', 'Cleared orphaned approval after service restart');
    }
  }
  return { recoveredIds, needsCheckIds, preservedApprovalTaskIds, cancelledIds };
}
