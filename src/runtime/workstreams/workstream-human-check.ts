import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { ExternalActionRecord, ExternalActionRepo } from '../../contracts/external-action-types.js';
import type { TaskRepo } from '../../contracts/ports.js';
import { TaskTransitionError } from '../../contracts/task-lifecycle.js';
import type { TaskRecord } from '../../contracts/types.js';
import type { ReconcileAuthContext } from '../../contracts/workstream-types.js';
import { TaskLifecycleService } from '../tasks/task-lifecycle-service.js';
import { readStep } from './workstream-protocol.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';
import { collectLiveTaskIds, listScopeUnverifiedActions, partitionPendingActions } from './workstream-state-machine.js';

export interface ParsedWorkstreamTaskMeta {
  slug: string;
  autonomy: unknown;
  burstTurn: number;
  retryCount: number;
  recoveryMode?: string;
  triggerSource?: string;
  supersedesTaskId?: string;
  parentTaskId?: string;
  reconcileAuth?: ReconcileAuthContext;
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
  const rawParent = typeof parsed.parentTaskId === 'string' ? parsed.parentTaskId.trim() : undefined;
  const rawAuth = parsed.reconcileAuth && typeof parsed.reconcileAuth === 'object' && !Array.isArray(parsed.reconcileAuth)
    ? parsed.reconcileAuth as ReconcileAuthContext : undefined;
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
    parentTaskId: rawParent || undefined,
    reconcileAuth: rawAuth,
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
    circuit?: { reason?: string } | null;
    excludeTaskId?: string;
  },
): WorkstreamSafetyAssessment {
  const allSlugTasks = opts.activeTasks.filter((t) =>
    t.kind !== 'system-sandbox'
    && (!opts.excludeTaskId || t.id !== opts.excludeTaskId)
    && (readStep(t.payloadJson).slug || parseWorkstreamScopeSlug(t.scopeId)) === slug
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
  const rawActions = listScopeUnverifiedActions(opts.actionRepo, scopeId);
  const unresolvedActions = partitionPendingActions(rawActions, collectLiveTaskIds(opts.activeTasks, scopeId, opts.excludeTaskId)).unresolvedActions;
  const requiresReadOnly = unresolvedActions.length > 0
    || allHumanChecks.some(needsReadOnlyReconcileForTask)
    || opts.circuit?.reason === 'effect_started';
  return { allSlugTasks, liveTasks, allHumanChecks, loopHumanChecks, unresolvedActions, requiresReadOnly };
}

export function resolveRootHumanCheckTarget(
  candidates: readonly TaskRecord[],
  allHumanChecks: readonly TaskRecord[],
): TaskRecord | undefined {
  let cur = candidates[0];
  if (!cur) return undefined;
  const byId = new Map(allHumanChecks.map((t) => [t.id, t]));
  const visited = new Set<string>();
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    const parentId = readSupersedesTaskId(cur);
    const parent = parentId ? byId.get(parentId) : undefined;
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

export function hasRemainingHumanCheck(taskRepo: Pick<TaskRepo, 'listActive'>, slug: string): boolean {
  return assessWorkstreamSafety(slug, { activeTasks: taskRepo.listActive() }).allHumanChecks.length > 0;
}

export function listWorkstreamHumanCheckTasks(taskRepo: Pick<TaskRepo, 'listActive'>, slug: string): TaskRecord[] {
  return assessWorkstreamSafety(slug, { activeTasks: taskRepo.listActive() }).loopHumanChecks;
}

export function clearSupersededHumanCheckTasks(
  taskRepo: Pick<TaskRepo, 'listActive'> & Partial<TaskRepo>,
  slug: string,
  taskIds: readonly string[],
  reason: string,
  onCancelledTask?: (taskId: string) => void,
  lifecycle?: TaskLifecycleService,
): number {
  const allow = new Set(taskIds.filter(Boolean));
  if (allow.size === 0) return 0;
  const svc = TaskLifecycleService.from(lifecycle, taskRepo);
  if (!svc) return 0;
  let count = 0;
  for (const task of taskRepo.listActive()) {
    if (task.status !== 'needs_human_check' || task.receipt) continue;
    const taskSlug = readStep(task.payloadJson).slug || parseWorkstreamScopeSlug(task.scopeId);
    if (taskSlug !== slug) continue;
    const meta = parseWorkstreamTaskMeta(task);
    const isIntermediateReconcile = meta.isReadOnlyReconcile && Boolean(meta.supersedesTaskId && allow.has(meta.supersedesTaskId));
    if (!allow.has(task.id) && !isIntermediateReconcile) continue;
    const latest = taskRepo.getById?.(task.id) ?? task;
    if (latest.status !== 'needs_human_check' || latest.receipt) continue;
    try {
      const res = svc.settleHumanCheck(task.id, reason);
      if (res.changed) {
        onCancelledTask?.(task.id);
        count += 1;
      }
    } catch (err) {
      if (err instanceof TaskTransitionError && (err.code === 'TERMINAL_STATE' || err.code === 'INVALID_TRANSITION' || err.code === 'RECEIPT_EXISTS')) continue;
      throw err;
    }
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
  circuit?: { reason?: string } | null,
): ManualHumanCheckPlan {
  const activeTasks = taskRepo.listActive();
  const safety = assessWorkstreamSafety(slug, { activeTasks, actionRepo, circuit });

  if (safety.allHumanChecks.length === 0) {
    if (!safety.requiresReadOnly) return { hasHumanCheck: false, needsReadOnly: false, opts };
    const clean = opts.summary.trim();
    const causeText = safety.unresolvedActions.length > 0
      ? `存在未决台账 ${safety.unresolvedActions.map((a) => a.id).join('、')}`
      : '工位处于 effect_started 安全熔断状态';
    const roSummary = clean
      ? `[只读核验] ${clean}（${causeText}，本轮严禁重复写入或发布）`
      : `手动触发只读核验：${causeText}。请先只读核对线上状态与本地产物并收口，严禁重复写入或发布。`;
    return {
      hasHumanCheck: false,
      needsReadOnly: true,
      opts: { ...opts, recoveryMode: 'reconcile_readonly', autonomyLimit: 'manual', summary: roSummary },
    };
  }

  const target = (opts.supersedesTaskId
    ? safety.allHumanChecks.find((t) => t.id === opts.supersedesTaskId)
    : undefined) ?? resolveRootHumanCheckTarget(safety.loopHumanChecks, safety.allHumanChecks);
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
      ...(target ? { supersedesTaskId: target.id } : {}),
      ...(needsReadOnly ? { recoveryMode: 'reconcile_readonly' as const, autonomyLimit: 'manual', summary: nextSummary } : {}),
    },
  };
}

export function canDispatchOverHumanCheck(
  taskRepo: Pick<TaskRepo, 'listActive'> | undefined,
  ws: { slug: string; recentRuns: readonly { id: string; status: string }[] },
  allowOverHumanCheck: boolean,
): boolean {
  const slugActive = taskRepo
    ? assessWorkstreamSafety(ws.slug, { activeTasks: taskRepo.listActive() }).allSlugTasks
    : ws.recentRuns.filter((r) => ['queued', 'running', 'waiting_approval', 'needs_human_check'].includes(r.status));
  if (slugActive.some((r) => r.status === 'queued' || r.status === 'running' || r.status === 'waiting_approval')) return false;
  return allowOverHumanCheck && slugActive.every((r) => r.status === 'needs_human_check');
}
