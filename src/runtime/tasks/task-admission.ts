import { McpNamespaceError } from '../../contracts/mcp-names.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { ApprovalRepo, ExternalActionRepo, ExternalMcpPort, TaskRepo } from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import { TaskTransitionError, type TaskAttemptRecord } from '../../contracts/task-lifecycle.js';
import type { TaskHumanCheckReason, TaskQueueProfile, TaskRecord } from '../../contracts/types.js';
import type { WorkerRepo } from '../../contracts/worker-types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import type { TaskApprovalGate } from '../permissions/task-approval-gate.js';
import { prepareTask } from '../workstreams/workstream-context.js';
import { ResourceLockManager } from './resource-lock.js';
import { TaskLifecycleService } from './task-lifecycle-service.js';
import { taskResources } from './task-resources.js';
import { claimExecution, type WorkerQueueReason } from './worker-assignment.js';

export type RunningPhase = 'running' | 'paused_approval' | 'resuming_approval';

export interface AdmissionRunEntry {
  task: TaskRecord;
  attemptId: string;
  phase: RunningPhase;
  resourceKeys: string[];
  acceptingTools: boolean;
  signal: AbortSignal;
  resumeRequestedAt?: number;
  resumeWaiter?: (admitted: boolean) => void;
}

export const PROFILE_LIMITS: Record<TaskQueueProfile, number> = { fast: 4, workspace: 2, heavy: 1 };
export const DEFAULT_MAX_PAUSED_SESSIONS = 4;

const errorMessage = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));
const hasTaskActions = (
  actionRepo: Pick<ExternalActionRepo, 'listByTask' | 'listRecent'> | undefined,
  taskId: string,
): boolean => Boolean(
  actionRepo
    ? (typeof actionRepo.listByTask === 'function'
        ? actionRepo.listByTask(taskId).length
        : actionRepo.listRecent({ taskId }).length)
    : 0,
);

export interface AdmissionTickDeps {
  taskRepo: TaskRepo;
  lifecycle: TaskLifecycleService;
  locks: ResourceLockManager;
  gate: TaskApprovalGate;
  eventBus: EventBusPort;
  externalMcps: ExternalMcpPort;
  workerProfiles?: Pick<WorkerRepo, 'list'>;
  actionRepo?: Pick<ExternalActionRepo, 'listByTask' | 'listRecent'>;
  approvalRepo?: ApprovalRepo;
  admission?: (task: TaskRecord, active: Iterable<{ task: TaskRecord; phase?: RunningPhase }>) => 'ready' | 'wait' | 'review';
  prepareDeps: Parameters<typeof prepareTask>[1];
  maxPausedSessions: number;
  ctrlGen: number;
  isHalted: () => boolean;
  cancelTask: (taskId: string) => void;
  pauseReview: (task: TaskRecord, summary: string) => void;
  pauseReviewAttempt: (entry: AdmissionRunEntry, reason: TaskHumanCheckReason, summary: string) => void;
  startClaimed: (task: TaskRecord, attempt: TaskAttemptRecord, keys: string[], resources: ReturnType<typeof taskResources>) => AdmissionRunEntry;
}

export function runUnifiedAdmissionTick<T extends AdmissionRunEntry>(
  running: Map<string, T>,
  workerWaiting: Map<string, WorkerQueueReason>,
  deps: AdmissionTickDeps,
): { blockedKeys: Set<string>; retryMs: number } {
  const blockedKeys = new Set<string>();
  let retryMs = Infinity;
  const activeRunning: T[] = [];
  const counts: Record<TaskQueueProfile, number> = { fast: 0, workspace: 0, heavy: 0 };
  let hotPausedCount = 0;

  for (const entry of running.values()) {
    if (entry.phase === 'running') {
      activeRunning.push(entry);
      counts[entry.task.queueProfile] += 1;
    } else {
      hotPausedCount += 1;
    }
  }

  // Phase 1: Re-admit approved/denied paused attempts in FIFO order through the exact same capacity & lock gates.
  const resuming = [...running.values()]
    .filter((entry) => entry.phase === 'resuming_approval')
    .sort((a, b) => (a.resumeRequestedAt ?? 0) - (b.resumeRequestedAt ?? 0));

  for (const entry of resuming) {
    if (deps.isHalted()) break;
    if (!entry.acceptingTools || entry.signal.aborted) {
      const resolve = entry.resumeWaiter;
      entry.resumeWaiter = undefined;
      resolve?.(false);
      continue;
    }
    if ((entry.task.stopGeneration ?? 0) !== deps.ctrlGen) {
      const liveTask = deps.taskRepo.getById(entry.task.id) ?? entry.task;
      if (liveTask.effectStarted || hasTaskActions(deps.actionRepo, entry.task.id)) {
        deps.pauseReviewAttempt(entry, 'approval_interrupted', '审批恢复前已触发急停且任务存在副作用，需人工核对。');
      } else {
        deps.cancelTask(entry.task.id);
      }
      const resolve = entry.resumeWaiter;
      entry.resumeWaiter = undefined;
      resolve?.(false);
      continue;
    }
    if (!deps.gate.isTaskPlanActive(entry.task)) {
      const liveTask = deps.taskRepo.getById(entry.task.id) ?? entry.task;
      if (liveTask.effectStarted || hasTaskActions(deps.actionRepo, entry.task.id)) {
        deps.pauseReviewAttempt(entry, 'approval_interrupted', '审批等待期间任务计划已变更且存在副作用，需人工核对。');
      } else {
        deps.cancelTask(entry.task.id);
      }
      const resolve = entry.resumeWaiter;
      entry.resumeWaiter = undefined;
      resolve?.(false);
      continue;
    }
    if (counts[entry.task.queueProfile] >= PROFILE_LIMITS[entry.task.queueProfile]) continue;
    const modelDecision = deps.admission?.(entry.task, running.values());
    if (modelDecision === 'wait') continue;
    if (modelDecision === 'review') {
      deps.pauseReviewAttempt(entry, 'model_review', '原模型或凭据版本不可用，审批恢复已暂停，请核对任务后再继续。');
      const resolve = entry.resumeWaiter;
      entry.resumeWaiter = undefined;
      resolve?.(false);
      continue;
    }
    const lockRes = deps.locks.acquire(entry.task.id, entry.resourceKeys);
    if (!lockRes.acquired) {
      if (lockRes.blockedBy?.resourceKey) blockedKeys.add(lockRes.blockedBy.resourceKey);
      continue;
    }
    try {
      deps.lifecycle.resumeFromApproval(entry.task.id, entry.attemptId);
    } catch (err) {
      deps.locks.releaseAll(entry.task.id);
      if (err instanceof TaskTransitionError) {
        const liveTask = deps.taskRepo.getById(entry.task.id);
        if (liveTask && liveTask.activeAttemptId === entry.attemptId && (liveTask.status === 'waiting_approval' || liveTask.status === 'running')) {
          deps.pauseReviewAttempt(entry, 'approval_interrupted', '审批恢复状态校验失败，已暂停等待人工核对。');
        }
        const resolve = entry.resumeWaiter;
        entry.resumeWaiter = undefined;
        resolve?.(false);
        continue;
      }
      throw err;
    }
    entry.phase = 'running';
    entry.resumeRequestedAt = undefined;
    activeRunning.push(entry);
    counts[entry.task.queueProfile] += 1;
    hotPausedCount = Math.max(0, hotPausedCount - 1);
    const resolve = entry.resumeWaiter;
    entry.resumeWaiter = undefined;
    deps.eventBus.emit('task.updated', {
      taskId: entry.task.id, scopeId: entry.task.scopeId, status: 'running', summary: 'Approval resolved; resumed.',
    });
    resolve?.(true);
  }

  // Phase 2: Admit queued tasks using the same activeRunning capacity snapshot.
  const queued = deps.taskRepo.listActive().filter((t) => t.status === 'queued').reverse();
  workerWaiting.clear();
  for (const queuedTask of queued) {
    if (deps.isHalted()) break;
    if (hotPausedCount >= deps.maxPausedSessions) break;
    if (running.has(queuedTask.id) || counts[queuedTask.queueProfile] >= PROFILE_LIMITS[queuedTask.queueProfile]) continue;
    if ((queuedTask.stopGeneration ?? 0) !== deps.ctrlGen) continue;
    let task: TaskRecord | 'defer' | 'cancel';
    try { task = prepareTask(queuedTask, deps.prepareDeps); }
    catch (err) {
      console.warn('[kith] Task context unavailable:', queuedTask.id, errorMessage(err));
      retryMs = 15_000; continue;
    }
    if (task === 'defer') continue;
    if (task === 'cancel') { deps.cancelTask(queuedTask.id); continue; }
    if (!deps.gate.isTaskPlanActive(task)) { deps.cancelTask(task.id); continue; }
    const decision = deps.admission?.(task, running.values());
    if (decision === 'wait') continue;
    if (decision === 'review') { deps.pauseReview(task, '原模型或凭据版本不可用，请核对任务后再继续'); continue; }
    let resources;
    try { resources = taskResources(task, deps.externalMcps); }
    catch (error) {
      if (error instanceof McpNamespaceError) deps.pauseReview(task, 'MCP 配置冲突，请修正后手动重跑：' + error.message);
      else { console.warn('[kith] MCP configuration unavailable', task.id); retryMs = 15_000; }
      continue;
    }
    // Pass full `running.values()` to claimExecution so hot-paused sessions' worker slots stay accounted for.
    const claim = claimExecution(task, resources.keys, running.values(), {
      taskRepo: deps.taskRepo, lifecycle: deps.lifecycle, locks: deps.locks, workerProfiles: deps.workerProfiles,
    });
    if (!('task' in claim)) {
      if (claim.blockedKey) blockedKeys.add(claim.blockedKey);
      if (claim.reason) workerWaiting.set(task.id, claim.reason);
      if (claim.retry) retryMs = Math.min(retryMs, 250);
      continue;
    }
    const entry = deps.startClaimed(claim.task, claim.attempt, claim.keys, resources) as T;
    activeRunning.push(entry);
    counts[claim.task.queueProfile] += 1;
  }

  return { blockedKeys, retryMs };
}

export function handleColdApprovalResolution(
  approval: ApprovalRecord,
  decision: 'approved' | 'denied',
  deps: {
    taskRepo: TaskRepo;
    lifecycle: TaskLifecycleService;
    approvalRepo: ApprovalRepo;
    actionRepo?: Pick<ExternalActionRepo, 'listByTask' | 'listRecent'>;
    gate: TaskApprovalGate;
    eventBus: EventBusPort;
    ctrlGen: number;
    isHalted: () => boolean;
    kick: () => void;
  },
): void {
  const task = deps.taskRepo.getById(approval.taskId);
  if (!task || task.status !== 'waiting_approval' || task.activeAttemptId) return;
  const nowIso = new Date().toISOString();
  const hasActions = hasTaskActions(deps.actionRepo, task.id);
  if (decision === 'denied') {
    if (task.effectStarted || hasActions) {
      try {
        deps.lifecycle.pauseForReview(task.id, 'approval_interrupted', { recovery: true });
        deps.eventBus.emit('task.updated', {
          taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check',
          summary: '审批已拒绝，但任务已有副作用/外发记录，需人工核对。',
        });
      } catch (err) { if (!(err instanceof TaskTransitionError)) throw err; }
      return;
    }
    const summary = `审批已拒绝（${approval.title}），任务已取消。`;
    try {
      const receipt = { taskId: task.id, scopeId: task.scopeId, status: 'cancelled' as const, summary, finishedAt: nowIso };
      deps.lifecycle.cancel(task.id, { reason: summary, receipt, fromStatuses: ['waiting_approval'], ignoreTerminal: true });
      deps.approvalRepo.markConsumed?.(approval.id, undefined, nowIso);
      deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'cancelled', summary });
      deps.eventBus.emit('task.cancelled', { taskId: task.id });
    } catch (err) { if (!(err instanceof TaskTransitionError)) throw err; }
    return;
  }

  const stopGenOk = (task.stopGeneration ?? 0) === deps.ctrlGen;
  const notExpired = !approval.expiresAt || Date.parse(approval.expiresAt) > Date.now();
  if (deps.isHalted() || !stopGenOk || task.effectStarted || hasActions || !notExpired || !approval.actionDigest || !deps.gate.isTaskPlanActive(task)) {
    try {
      deps.lifecycle.pauseForReview(task.id, 'approval_interrupted', { recovery: true });
      deps.eventBus.emit('task.updated', {
        taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check',
        summary: '审批虽已同意，但任务状态、计划或副作用边界已变化，需人工核对。',
      });
    } catch (err) { if (!(err instanceof TaskTransitionError)) throw err; }
    return;
  }

  try {
    deps.lifecycle.requeueFromApproval(task.id, approval.id);
    deps.eventBus.emit('task.updated', {
      taskId: task.id, scopeId: task.scopeId, status: 'queued',
      summary: '已收到审批确认，重新进入调度队列执行。',
    });
    deps.kick();
  } catch (err) { if (!(err instanceof TaskTransitionError)) throw err; }
}
