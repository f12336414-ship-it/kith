import { isUnverifiedExternalAction, type ExternalActionRecord, type ExternalActionRepo } from '../../contracts/external-action-types.js';
import type { BusinessHealthRow } from '../../contracts/monitoring-types.js';
import type { TaskRecord } from '../../contracts/types.js';
import type {
  UpdateWorkstreamInput,
  WorkstreamDiagnosis,
  WorkstreamMood,
  WorkstreamPlatformHealth,
  WorkstreamRecord,
} from '../../contracts/workstream-types.js';

export type WorkstreamTransitionEvent =
  | { type: 'trigger_started'; hasWakeup: boolean }
  | { type: 'circuit_cleared'; ws: Pick<WorkstreamRecord, 'monitor' | 'nextWakeup'> }
  | { type: 'user_wait_resolved'; ws: Pick<WorkstreamRecord, 'monitor' | 'nextWakeup'> }
  | { type: 'stale_wake_cleaned' };

const LIVE_TASK_STATUSES = new Set<TaskRecord['status']>(['running', 'queued', 'waiting_approval']);

/** Collect IDs of tasks in scope that are currently live (running, queued, or waiting approval). */
export function collectLiveTaskIds(
  tasks?: readonly Pick<TaskRecord, 'id' | 'status' | 'scopeId'>[],
  scopeId?: string,
  excludeTaskId?: string,
): Set<string> {
  const ids = new Set<string>();
  for (const t of tasks ?? []) {
    if (excludeTaskId && t.id === excludeTaskId) continue;
    if (scopeId && t.scopeId && t.scopeId !== scopeId) continue;
    if (LIVE_TASK_STATUSES.has(t.status)) ids.add(t.id);
  }
  return ids;
}

/** Fetch all unverified actions in a scope without letting >100 settled rows hide old entries. */
export function listScopeUnverifiedActions(
  repo: Pick<ExternalActionRepo, 'listRecent' | 'listUnverifiedByScope'> | undefined,
  scopeId: string,
): ExternalActionRecord[] {
  if (!repo) return [];
  if (repo.listUnverifiedByScope) {
    return repo.listUnverifiedByScope(scopeId).filter((a) => a.scopeId === scopeId && isUnverifiedExternalAction(a));
  }
  const byId = new Map<string, ExternalActionRecord>();
  for (const a of repo.listRecent({ scopeId, statuses: ['reserved', 'uncertain'], limit: 100 })) {
    if (a.scopeId === scopeId && isUnverifiedExternalAction(a)) byId.set(a.id, a);
  }
  for (const a of repo.listRecent({ scopeId, limit: 100 })) {
    if (a.scopeId === scopeId && isUnverifiedExternalAction(a)) byId.set(a.id, a);
  }
  return [...byId.values()];
}

/** Partition pending external actions into live in-flight locks vs. truly unresolved actions. */
export function partitionPendingActions(
  actions: readonly ExternalActionRecord[],
  liveTaskIds: ReadonlySet<string>,
): { inFlightActions: ExternalActionRecord[]; unresolvedActions: ExternalActionRecord[] } {
  const inFlightActions: ExternalActionRecord[] = [];
  const unresolvedActions: ExternalActionRecord[] = [];
  for (const action of actions) {
    if (action.status === 'reserved' && action.taskId && liveTaskIds.has(action.taskId)) {
      inFlightActions.push(action);
    } else if (isUnverifiedExternalAction(action)) {
      unresolvedActions.push(action);
    }
  }
  return { inFlightActions, unresolvedActions };
}

/** Compute the single authoritative UI mood for a workstream from backend state and health signals. */
export function classifyWorkstreamMood(
  ws: Pick<WorkstreamRecord, 'status' | 'phase' | 'waitFor' | 'recentRuns'>,
  platformHealth: readonly WorkstreamPlatformHealth[] = [],
  businessHealth: readonly BusinessHealthRow[] = [],
  diagnosis?: WorkstreamDiagnosis | null,
): WorkstreamMood {
  const runs = ws.recentRuns ?? [];
  const hasWaitingApproval = runs.some((r) => r.status === 'waiting_approval') || diagnosis?.code === 'approval_pending';
  if (hasWaitingApproval) return 'attention';

  const hasRunningTask = ws.phase === 'running' || runs.some((r) => r.status === 'running');
  if (ws.status !== 'done' && ws.status !== 'archived' && hasRunningTask) return 'working';

  if (
    diagnosis?.severity === 'error'
    || businessHealth.some((b) => b.status === 'error')
    || ws.phase === 'circuit_open'
    || ws.waitFor?.toLowerCase().startsWith('login:')
    || runs[0]?.status === 'failed'
    || platformHealth.some((p) => p.status === 'error')
  ) {
    return 'sick';
  }
  if (
    diagnosis?.severity === 'warn'
    || ws.phase === 'waiting_user'
    || runs.some((r) => r.status === 'needs_human_check')
    || platformHealth.some((p) => p.status === 'warn')
  ) {
    return 'attention';
  }
  return 'slacking';
}

/** Resolve one canonical status label aligned across desk card, inspector header, and platform badges. */
export function resolveWorkstreamStatusLabel(
  mood: WorkstreamMood,
  diagnosis?: WorkstreamDiagnosis | null,
  platformHealth: readonly WorkstreamPlatformHealth[] = [],
): string {
  if (mood === 'working') return '干活中';
  if (mood === 'sick') return '生病';
  if (mood === 'slacking') return '摸鱼中';
  if (diagnosis?.code === 'approval_pending') return '待审批';
  if (diagnosis?.code === 'uncertain_action' || platformHealth.some((p) => p.status === 'warn')) return '待核实';
  if (diagnosis?.code === 'missing_timer') return '待排期';
  return '待确认';
}

/** Build the idle wait patch once an execution blocker (circuit or user wait) is resolved. */
export function nextIdleWaitPatch(ws: Pick<WorkstreamRecord, 'monitor' | 'nextWakeup'>): UpdateWorkstreamInput {
  if (ws.monitor) return { waitFor: 'monitor', waitReason: '等待内置监听检测到新变化' };
  if (ws.nextWakeup) return { waitFor: 'time', waitReason: ws.nextWakeup.note };
  return { waitFor: '', waitReason: '', wakeAt: null };
}

/** Resolve derived waitFor/waitReason transitions caused by manual settings/control edits. */
export function resolveUpdateWaitPatch(
  prev: { autonomy?: string; waitFor?: string },
  patch: UpdateWorkstreamInput,
  opts: { hasWakeAfter: boolean; wakeNote?: string },
): Partial<Pick<UpdateWorkstreamInput, 'waitFor' | 'waitReason'>> {
  if (patch.waitFor !== undefined) return {};
  if (patch.autonomy === 'full' && prev.autonomy !== 'full' && prev.waitFor === 'user') {
    return opts.hasWakeAfter ? { waitFor: 'time', waitReason: opts.wakeNote ?? '' } : { waitFor: '', waitReason: '' };
  }
  if (opts.hasWakeAfter === false && prev.waitFor === 'time') {
    return { waitFor: '', waitReason: '' };
  }
  return {};
}

/** Map a structured workstream lifecycle event to the canonical wait/control patch. */
export function buildTransitionPatch(event: WorkstreamTransitionEvent): UpdateWorkstreamInput {
  if (event.type === 'trigger_started') {
    return { waitFor: '', waitReason: '', ...(!event.hasWakeup ? { wakeAt: null } : {}) };
  }
  if (event.type === 'stale_wake_cleaned') {
    return { wakeAt: null };
  }
  return nextIdleWaitPatch(event.ws);
}

/** Apply a structured workstream wait transition via a single state-machine entry point. */
export function transitionWorkstreamWait<TResult>(
  workstreams: { updateWorkstream(slug: string, patch: UpdateWorkstreamInput): TResult },
  slug: string,
  event: WorkstreamTransitionEvent,
): TResult {
  return workstreams.updateWorkstream(slug, buildTransitionPatch(event));
}
