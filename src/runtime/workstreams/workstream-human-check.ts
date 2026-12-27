import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { ExternalActionRepo, TaskRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import { readStep } from './workstream-protocol.js';
import { pendingScopeActions } from './workstream-recovery.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';

export function readSupersedesTaskId(task: TaskRecord): string | undefined {
  try {
    const parsed = JSON.parse(task.payloadJson) as { supersedesTaskId?: unknown; trigger?: { supersedesTaskId?: unknown } };
    const raw = typeof parsed.supersedesTaskId === 'string' ? parsed.supersedesTaskId : parsed.trigger?.supersedesTaskId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function hasRemainingHumanCheck(taskRepo: Pick<TaskRepo, 'listActive'>, slug: string): boolean {
  return taskRepo.listActive().some((t) =>
    t.status === 'needs_human_check' && (readStep(t.payloadJson).slug || parseWorkstreamScopeSlug(t.scopeId)) === slug
  );
}

export const isWorkstreamLoopTask = (t: TaskRecord): boolean =>
  t.kind === 'workstream-step' || t.kind === 'workstream-reconcile';

function needsReadOnlyReconcileForTask(t: TaskRecord): boolean {
  return Boolean(t.effectStarted)
    || t.humanCheckReason === 'receipt_unavailable'
    || t.humanCheckReason === 'model_review';
}

export function listWorkstreamHumanCheckTasks(taskRepo: Pick<TaskRepo, 'listActive'>, slug: string): TaskRecord[] {
  return taskRepo.listActive()
    .filter((t) => t.status === 'needs_human_check' && isWorkstreamLoopTask(t)
      && (readStep(t.payloadJson).slug || parseWorkstreamScopeSlug(t.scopeId)) === slug)
    .sort((a, b) => {
      const aRisk = needsReadOnlyReconcileForTask(a) ? 0 : 1;
      const bRisk = needsReadOnlyReconcileForTask(b) ? 0 : 1;
      if (aRisk !== bRisk) return aRisk - bRisk;
      return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
    });
}

export function clearSupersededHumanCheckTasks(
  taskRepo: Pick<TaskRepo, 'listActive' | 'updateStatus'>,
  slug: string,
  taskIds: readonly string[],
  reason: string,
  onCancelledTask?: (taskId: string) => void,
): number {
  const allow = new Set(taskIds);
  const now = new Date().toISOString();
  let count = 0;
  for (const task of taskRepo.listActive()) {
    if (task.status !== 'needs_human_check' || !allow.has(task.id)) continue;
    const taskSlug = readStep(task.payloadJson).slug || parseWorkstreamScopeSlug(task.scopeId);
    if (taskSlug !== slug) continue;
    taskRepo.updateStatus(task.id, 'cancelled', JSON.stringify({ taskId: task.id, status: 'cancelled', summary: reason, finishedAt: now }));
    onCancelledTask?.(task.id);
    count += 1;
  }
  return count;
}

export interface ManualHumanCheckPlan {
  hasHumanCheck: boolean;
  targetId?: string;
  needsReadOnly: boolean;
  opts: WorkstreamTriggerOptions;
}

/**
 * Plans a manual trigger against existing `needs_human_check` workstream tasks.
 * Never cancels any `needs_human_check` task on enqueue: cancellation is deferred
 * until the single 1:1 `supersedesTaskId` replacement completes `done`.
 */
export function planManualHumanCheckTrigger(
  taskRepo: Pick<TaskRepo, 'listActive'>,
  actionRepo: Pick<ExternalActionRepo, 'listRecent'> | undefined,
  slug: string,
  opts: WorkstreamTriggerOptions,
): ManualHumanCheckPlan {
  const humanCheckTasks = listWorkstreamHumanCheckTasks(taskRepo, slug);
  if (humanCheckTasks.length === 0) return { hasHumanCheck: false, needsReadOnly: false, opts };

  const target = (opts.supersedesTaskId
    ? humanCheckTasks.find((t) => t.id === opts.supersedesTaskId)
    : undefined) ?? humanCheckTasks[0];
  const activeTasks = taskRepo.listActive();
  const allSlugHumanChecks = activeTasks.filter((t) =>
    t.status === 'needs_human_check' && (readStep(t.payloadJson).slug || parseWorkstreamScopeSlug(t.scopeId)) === slug
  );
  const uncertain = pendingScopeActions(actionRepo, slug, activeTasks);
  const needsReadOnly = uncertain.length > 0 || allSlugHumanChecks.some(needsReadOnlyReconcileForTask);
  const cleanSummary = opts.summary.trim();
  const nextSummary = needsReadOnly
    ? cleanSummary
      ? `[只读核验接替 ${target.id}] ${cleanSummary}（原任务存在未核实副作用/回执缺失，本轮严禁重复写入或发布）`
      : `手动触发只读核验：接替待核对任务 ${target.id}（原因：${target.humanCheckReason ?? 'effect_started'}）${uncertain.length ? `，存在未决台账 ${uncertain.map((a) => a.id).join('、')}` : ''}。请先只读核对线上状态与本地产物并收口，严禁重复写入或发布。`
    : opts.summary;

  return {
    hasHumanCheck: true,
    targetId: target.id,
    needsReadOnly,
    opts: {
      ...opts,
      supersedeHumanCheckTaskIds: undefined,
      supersedesTaskId: target.id,
      ...(needsReadOnly ? { recoveryMode: 'reconcile_readonly' as const, autonomyLimit: 'manual', summary: nextSummary } : {}),
    },
  };
}

export function canDispatchOverHumanCheck(
  taskRepo: Pick<TaskRepo, 'listActive'> | undefined,
  ws: { slug: string; recentRuns: readonly { id: string; status: string }[] },
  manualHasHumanCheck: boolean,
  explicitSupersedeIds: readonly string[],
): boolean {
  const slugActive = taskRepo
    ? taskRepo.listActive().filter((t) => (readStep(t.payloadJson).slug || parseWorkstreamScopeSlug(t.scopeId)) === ws.slug)
    : ws.recentRuns.filter((r) => ['queued', 'running', 'waiting_approval', 'needs_human_check'].includes(r.status));
  if (slugActive.some((r) => r.status === 'queued' || r.status === 'running' || r.status === 'waiting_approval')) return false;
  if (manualHasHumanCheck) return true;
  return Boolean(explicitSupersedeIds.length && taskRepo && !slugActive.some((r) => !explicitSupersedeIds.includes(r.id)));
}
