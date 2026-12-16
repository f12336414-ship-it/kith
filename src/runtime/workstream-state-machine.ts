import type { BusinessHealthRow } from '../contracts/monitoring-types.js';
import type {
  UpdateWorkstreamInput,
  WorkstreamDiagnosis,
  WorkstreamMood,
  WorkstreamPlatformHealth,
  WorkstreamRecord,
} from '../contracts/workstream-types.js';

export type WorkstreamTransitionEvent =
  | { type: 'trigger_started'; hasWakeup: boolean }
  | { type: 'circuit_cleared'; ws: Pick<WorkstreamRecord, 'monitor' | 'nextWakeup'> }
  | { type: 'user_wait_resolved'; ws: Pick<WorkstreamRecord, 'monitor' | 'nextWakeup'> }
  | { type: 'stale_wake_cleaned' };

/** Compute the single authoritative UI mood for a workstream from backend state and health signals. */
export function classifyWorkstreamMood(
  ws: Pick<WorkstreamRecord, 'status' | 'phase' | 'waitFor' | 'recentRuns'>,
  platformHealth: readonly WorkstreamPlatformHealth[] = [],
  businessHealth: readonly BusinessHealthRow[] = [],
  diagnosis?: WorkstreamDiagnosis | null,
): WorkstreamMood {
  const latestStatus = ws.recentRuns?.[0]?.status;
  if (
    ws.phase === 'circuit_open'
    || ws.waitFor?.toLowerCase().startsWith('login:')
    || latestStatus === 'failed'
    || diagnosis?.severity === 'error'
    || diagnosis?.code === 'missing_timer'
    || platformHealth.some((p) => p.status === 'error')
    || businessHealth.some((b) => b.status === 'error')
  ) {
    return 'sick';
  }
  if (
    ws.phase === 'waiting_user'
    || latestStatus === 'waiting_approval'
    || latestStatus === 'needs_human_check'
    || diagnosis?.code === 'approval_pending'
    || diagnosis?.code === 'human_check'
    || diagnosis?.code === 'uncertain_action'
    || platformHealth.some((p) => p.status === 'warn')
  ) {
    return 'attention';
  }
  if (ws.status === 'active' && ws.phase === 'running') {
    return 'working';
  }
  return 'slacking';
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
