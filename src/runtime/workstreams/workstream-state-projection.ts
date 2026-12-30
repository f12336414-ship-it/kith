import type { TaskRecord } from '../../contracts/types.js';
import type {
  WorkstreamAutonomy,
  WorkstreamBlocker,
  WorkstreamCircuitView,
  WorkstreamPhase,
  WorkstreamRecoveryOwner,
  WorkstreamRuntimeState,
  WorkstreamStatus,
} from '../../contracts/workstream-types.js';

/** Strip deprecated `circuit_open` from persisted `workstreams.wait_for`; circuits live solely in `workstream_circuits`. */
export function normalizePersistedWaitFor(raw?: string | null): string | undefined {
  const clean = (raw ?? '').trim().replace(/[\r\n]+/g, ' ');
  if (!clean || clean === 'circuit_open') return undefined;
  return clean;
}

/** Parse a persisted `wait_for` value into a structured business blocker with a unique recovery owner. */
export function parseWorkstreamBlocker(
  rawWaitFor: string | undefined,
  waitReason: string | undefined,
  hasScheduledWakeup: boolean,
): WorkstreamBlocker | null {
  const clean = normalizePersistedWaitFor(rawWaitFor);
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (lower.startsWith('login:')) {
    return { kind: 'login', code: clean, reason: waitReason, recoveryOwner: 'login_manager' };
  }
  if (lower === 'user') {
    return { kind: 'user', code: 'user', reason: waitReason, recoveryOwner: 'user' };
  }
  if (lower === 'capability') {
    return { kind: 'capability', code: 'capability', reason: waitReason, recoveryOwner: 'evolution' };
  }
  if (lower === 'signal') {
    return { kind: 'signal', code: 'signal', reason: waitReason, recoveryOwner: 'signal_watcher' };
  }
  if (lower === 'time' && !hasScheduledWakeup) {
    return {
      kind: 'time_unregistered',
      code: 'time_unregistered',
      reason: [waitReason, '定时未登记，等待 Kith 自动排期。'].filter(Boolean).join(' · '),
      recoveryOwner: 'scheduler',
    };
  }
  return null;
}

export function deriveWorkstreamRuntimeState(input: {
  status: WorkstreamStatus;
  autonomy: WorkstreamAutonomy;
  rawWaitFor?: string;
  waitReason?: string;
  circuit: WorkstreamCircuitView | null;
  recentRuns: readonly Pick<TaskRecord, 'status'>[];
  activeRunCount: number;
  hasRunningTask: boolean;
  hasScheduledWakeup: boolean;
  hasRecurringMonitor: boolean;
  unverifiedActionCount?: number;
}): WorkstreamRuntimeState {
  const blocker = parseWorkstreamBlocker(input.rawWaitFor, input.waitReason, input.hasScheduledWakeup);
  let running = 0;
  let queued = 0;
  let waitingApproval = 0;
  let needsHumanCheck = 0;
  for (const r of input.recentRuns) {
    if (r.status === 'running') running++;
    else if (r.status === 'queued') queued++;
    else if (r.status === 'waiting_approval') waitingApproval++;
    else if (r.status === 'needs_human_check') needsHumanCheck++;
  }
  const unverifiedActionCount = input.unverifiedActionCount ?? 0;
  const isClosed = input.status === 'done' || input.status === 'archived';
  const cleanWait = normalizePersistedWaitFor(input.rawWaitFor);

  const phase: WorkstreamPhase = isClosed
    ? 'done'
    : input.hasRunningTask || running > 0 || queued > 0
      ? 'running'
      : input.circuit
        ? 'circuit_open'
        : blocker?.kind === 'user' || blocker?.kind === 'time_unregistered'
          ? 'waiting_user'
          : blocker || input.hasScheduledWakeup || cleanWait === 'monitor' || cleanWait === 'time'
            ? 'waiting_event'
            : 'ready';

  let recoveryOwner: WorkstreamRecoveryOwner = 'none';
  if (isClosed) {
    recoveryOwner = 'none';
  } else if (input.status === 'paused') {
    recoveryOwner = 'user';
  } else if (waitingApproval > 0) {
    recoveryOwner = 'approval_gate';
  } else if (input.hasRunningTask || running > 0 || queued > 0) {
    recoveryOwner = 'task_lane';
  } else if (unverifiedActionCount > 0 || needsHumanCheck > 0) {
    recoveryOwner = 'verification';
  } else if (input.circuit) {
    recoveryOwner = input.circuit.reason === 'effect_started' ? 'verification' : 'circuit_breaker';
  } else if (blocker) {
    recoveryOwner = blocker.recoveryOwner;
  } else if (input.hasScheduledWakeup || input.hasRecurringMonitor || cleanWait === 'monitor' || cleanWait === 'time') {
    recoveryOwner = 'scheduler';
  }

  return {
    control: { status: input.status, autonomy: input.autonomy },
    blocker,
    circuit: input.circuit,
    activeTasks: {
      total: input.activeRunCount,
      running,
      queued,
      waitingApproval,
      needsHumanCheck,
    },
    unverifiedActionCount,
    hasScheduledWakeup: input.hasScheduledWakeup,
    hasRecurringMonitor: input.hasRecurringMonitor,
    phase,
    recoveryOwner,
  };
}
