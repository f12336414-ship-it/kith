import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { ExternalActionRecord, ExternalActionRepo } from '../../contracts/external-action-types.js';
import type { TaskRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import { readStep } from './workstream-protocol.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';
import { collectLiveTaskIds, partitionPendingActions } from './workstream-state-machine.js';

export interface ParsedWorkstreamTaskMeta {
  slug: string;
  autonomy: unknown;
  burstTurn: number;
  retryCount: number;
  recoveryMode?: string;
  triggerSource?: string;
  supersedesTaskId?: string;
  runIndex?: number;
  originScopeId?: string;
  isReadOnlyReconcile: boolean;
  isHalfOpen: boolean;
}

export function parseWorkstreamTaskMeta(
  task: Pick<TaskRecord, 'kind' | 'scopeId' | 'payloadJson' | 'capabilityCeiling'>,
): ParsedWorkstreamTaskMeta {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(task.payloadJson) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw as Record<string, unknown>;
  } catch {}
  const trigger = (parsed.trigger && typeof parsed.trigger === 'object' && !Array.isArray(parsed.trigger))
    ? parsed.trigger as Record<string, unknown>
    : undefined;
  const rawSlug = typeof parsed.project === 'string' && parsed.project.trim()
    ? parsed.project.trim()
    : (parseWorkstreamScopeSlug(task.scopeId) ?? '');
  const recoveryMode = typeof parsed.recoveryMode === 'string' && parsed.recoveryMode.trim()
    ? parsed.recoveryMode.trim()
    : (typeof trigger?.recoveryMode === 'string' && trigger.recoveryMode.trim() ? trigger.recoveryMode.trim() : undefined);
  const triggerSource = typeof trigger?.source === 'string' && trigger.source.trim() ? trigger.source.trim() : undefined;
  const rawSup = typeof parsed.supersedesTaskId === 'string'
    ? parsed.supersedesTaskId
    : (typeof trigger?.supersedesTaskId === 'string' ? trigger.supersedesTaskId : undefined);
  const rawOrigin = typeof parsed._originScopeId === 'string' ? parsed._originScopeId.trim() : undefined;
  const isReadOnlyReconcile = task.kind === 'workstream-reconcile'
    || task.capabilityCeiling?.readOnly === true
    || recoveryMode === 'reconcile_readonly'
    || parsed.readOnly === true;
  return {
    slug: rawSlug,
    autonomy: parsed.autonomy,
    burstTurn: typeof parsed.burstTurn === 'number' ? parsed.burstTurn : 0,
    retryCount: typeof parsed.retryCount === 'number' ? parsed.retryCount : 0,
    recoveryMode,
    triggerSource,
    supersedesTaskId: rawSup?.trim() || undefined,
    runIndex: typeof parsed.runIndex === 'number' && Number.isFinite(parsed.runIndex) ? parsed.runIndex : undefined,
    originScopeId: rawOrigin || undefined,
    isReadOnlyReconcile,
    isHalfOpen: triggerSource === 'half_open',
  };
}

export function readSupersedesTaskId(task: TaskRecord): string | undefined {
  return parseWorkstreamTaskMeta(task).supersedesTaskId;
}

export const isWorkstreamLoopTask = (t: TaskRecord): boolean =>
  t.kind === 'workstream-step' || t.kind === 'workstream-reconcile';

export function needsReadOnlyReconcileForTask(t: TaskRecord): boolean {
  return Boolean(t.effectStarted)
    || t.humanCheckReason === 'receipt_unavailable'
    || t.humanCheckReason === 'model_review'
    || parseWorkstreamTaskMeta(t).isReadOnlyReconcile;
}

export interface WorkstreamSafetyAssessment {
  allSlugTasks: TaskRecord[];
  liveTasks: TaskRecord[];
  allHumanChecks: TaskRecord[];
  loopHumanChecks: TaskRecord[];
  unresolvedActions: ExternalActionRecord[];
  requiresReadOnly: boolean;
}

export function assessWorkstreamSafety(
  slug: string,
  opts: {
    activeTasks: readonly TaskRecord[];
    actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
    excludeTaskId?: string;
  },
): WorkstreamSafetyAssessment {
  const allSlugTasks = opts.activeTasks.filter((t) =>
    (readStep(t.payloadJson).slug || parseWorkstreamScopeSlug(t.scopeId)) === slug
  );
  const liveTasks = allSlugTasks.filter((t) =>
    t.status === 'queued' || t.status === 'running' || t.status === 'waiting_approval'
  );
  const allHumanChecks = allSlugTasks
    .filter((t) => t.status === 'needs_human_check')
    .sort((a, b) => {
      const aRisk = needsReadOnlyReconcileForTask(a) ? 0 : 1;
      const bRisk = needsReadOnlyReconcileForTask(b) ? 0 : 1;
      if (aRisk !== bRisk) return aRisk - bRisk;
      return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
    });
  const loopHumanChecks = allHumanChecks.filter(isWorkstreamLoopTask);
  const scopeId = `ws:${slug}`;
  const rawActions = (opts.actionRepo?.listRecent({ scopeId, statuses: ['reserved', 'uncertain'], limit: 100 }) ?? [])
    .filter((a) => a.scopeId === scopeId && (a.status === 'reserved' || a.status === 'uncertain'));
  const unresolvedActions = partitionPendingActions(rawActions, collectLiveTaskIds(opts.activeTasks, scopeId, opts.excludeTaskId)).unresolvedActions;
  const requiresReadOnly = unresolvedActions.length > 0 || allHumanChecks.some(needsReadOnlyReconcileForTask);
  return { allSlugTasks, liveTasks, allHumanChecks, loopHumanChecks, unresolvedActions, requiresReadOnly };
}

export function hasRemainingHumanCheck(taskRepo: Pick<TaskRepo, 'listActive'>, slug: string): boolean {
  return assessWorkstreamSafety(slug, { activeTasks: taskRepo.listActive() }).allHumanChecks.length > 0;
}

export function listWorkstreamHumanCheckTasks(taskRepo: Pick<TaskRepo, 'listActive'>, slug: string): TaskRecord[] {
  return assessWorkstreamSafety(slug, { activeTasks: taskRepo.listActive() }).loopHumanChecks;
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
 * Plans a manual trigger against existing `needs_human_check` workstream tasks
 * and unresolved external actions. Never cancels any `needs_human_check` task
 * on enqueue: cancellation is deferred until the 1:1 `supersedesTaskId`
 * replacement completes `done`.
 */
export function planManualHumanCheckTrigger(
  taskRepo: Pick<TaskRepo, 'listActive'>,
  actionRepo: Pick<ExternalActionRepo, 'listRecent'> | undefined,
  slug: string,
  opts: WorkstreamTriggerOptions,
): ManualHumanCheckPlan {
  const activeTasks = taskRepo.listActive();
  const safety = assessWorkstreamSafety(slug, { activeTasks, actionRepo });

  if (safety.allHumanChecks.length === 0) {
    if (safety.unresolvedActions.length === 0) return { hasHumanCheck: false, needsReadOnly: false, opts };
    const actionIds = safety.unresolvedActions.map((a) => a.id).join('、');
    const clean = opts.summary.trim();
    const roSummary = clean
      ? `[只读核验] ${clean}（存在未决台账 ${actionIds}，本轮严禁重复写入或发布）`
      : `手动触发只读核验：存在未决台账 ${actionIds}。请先只读核对线上状态与本地产物并收口，严禁重复写入或发布。`;
    return {
      hasHumanCheck: false,
      needsReadOnly: true,
      opts: { ...opts, recoveryMode: 'reconcile_readonly', autonomyLimit: 'manual', summary: roSummary },
    };
  }

  const target = (opts.supersedesTaskId
    ? safety.allHumanChecks.find((t) => t.id === opts.supersedesTaskId)
    : undefined) ?? safety.loopHumanChecks[0];
  const needsReadOnly = safety.requiresReadOnly;
  const cleanSummary = opts.summary.trim();
  const refLabel = target ? target.id : safety.allHumanChecks[0].id;
  const refReason = (target ?? safety.allHumanChecks[0]).humanCheckReason ?? 'effect_started';
  const nextSummary = needsReadOnly
    ? cleanSummary
      ? `[只读核验接替 ${refLabel}] ${cleanSummary}（原任务存在未核实副作用/回执缺失，本轮严禁重复写入或发布）`
      : `手动触发只读核验：接替待核对任务 ${refLabel}（原因：${refReason}）${safety.unresolvedActions.length ? `，存在未决台账 ${safety.unresolvedActions.map((a) => a.id).join('、')}` : ''}。请先只读核对线上状态与本地产物并收口，严禁重复写入或发布。`
    : opts.summary;

  return {
    hasHumanCheck: true,
    targetId: target?.id,
    needsReadOnly,
    opts: {
      ...opts,
      supersedeHumanCheckTaskIds: undefined,
      ...(target ? { supersedesTaskId: target.id } : {}),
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
    ? assessWorkstreamSafety(ws.slug, { activeTasks: taskRepo.listActive() }).allSlugTasks
    : ws.recentRuns.filter((r) => ['queued', 'running', 'waiting_approval', 'needs_human_check'].includes(r.status));
  if (slugActive.some((r) => r.status === 'queued' || r.status === 'running' || r.status === 'waiting_approval')) return false;
  if (manualHasHumanCheck) return true;
  if (!explicitSupersedeIds.length || !taskRepo) return false;
  const remaining = slugActive.filter((r) => !explicitSupersedeIds.includes(r.id));
  return remaining.every((r) => r.status === 'needs_human_check');
}
