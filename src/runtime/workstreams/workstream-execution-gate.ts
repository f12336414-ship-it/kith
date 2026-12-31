import type { ExternalActionRepo, SchedulerControlState } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import type { ReconcileAuthContext, WorkstreamAutonomy } from '../../contracts/workstream-types.js';
import { assessWorkstreamSafety } from './workstream-human-check.js';
import { parseWorkstreamBlocker } from './workstream-state-projection.js';

export type { ReconcileAuthContext };

function clampAutonomy(queued: unknown, current: unknown): WorkstreamAutonomy {
  if (queued === 'full' && current === 'full') return 'full';
  const permitsDraft = (mode: unknown) => mode === 'full' || mode === 'draft';
  return permitsDraft(queued) && permitsDraft(current) ? 'draft' : 'manual';
}

export interface ExecutionGateInput {
  stage: 'dispatch' | 'claim';
  ws: {
    slug: string;
    status: string;
    autonomy: unknown;
    currentWaitFor?: string;
    controlRevision?: number;
    activeRunCount?: number;
  };
  source: string;
  actor?: string;
  recoveryMode?: string;
  autonomyLimit?: unknown;
  supersedesTaskId?: string;
  reconcileAuth?: ReconcileAuthContext;
  circuit?: { taskId?: string; reason?: string } | null;
  stopState?: Pick<SchedulerControlState, 'state' | 'stopGeneration'>;
  activeTasks?: readonly TaskRecord[];
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listUnverifiedByScope'>;
  excludeTaskId?: string;
}

export type ExecutionGateDecision =
  | {
      status: 'allow';
      effectiveAutonomy: WorkstreamAutonomy;
      readOnly: boolean;
      reconcileRecovery: boolean;
      requiresReadOnly: boolean;
      hasHumanCheck: boolean;
    }
  | { status: 'wait'; reason: string; wakeCondition?: string }
  | { status: 'obsolete'; reason: string };

/**
 * Single pure execution gate shared by both WorkstreamRuntime.triggerStep
 * (`stage: 'dispatch'`) and prepareTask (`stage: 'claim'`).
 */
export function evaluateWorkstreamExecutionGate(input: ExecutionGateInput): ExecutionGateDecision {
  const { ws, source, actor, recoveryMode, supersedesTaskId, reconcileAuth, circuit, stopState, stage } = input;
  const humanInitiated = source === 'user' && actor === 'user';
  const reconcileRecovery = recoveryMode === 'reconcile_readonly';
  const isReconcileFollowup = reconcileRecovery && (source === 'retry' || source === 'continue');

  if (stopState?.state === 'stopped') {
    return { status: 'wait', reason: 'scheduler_stopped', wakeCondition: 'resume_scheduler' };
  }
  if (stopState && reconcileAuth && reconcileAuth.initiatedStopGeneration !== stopState.stopGeneration) {
    return { status: 'obsolete', reason: 'stop_generation_changed' };
  }
  if (ws.status === 'done' || ws.status === 'archived') {
    return { status: 'obsolete', reason: 'closed' };
  }
  if (ws.status !== 'active') {
    if (isReconcileFollowup) return { status: 'obsolete', reason: 'superseded_by_user_control' };
    return { status: 'wait', reason: 'not_active', wakeCondition: 'workstream_resumed' };
  }

  const safety = (input.activeTasks || input.actionRepo)
    ? assessWorkstreamSafety(ws.slug, {
        activeTasks: input.activeTasks ?? [],
        actionRepo: input.actionRepo,
        circuit,
        excludeTaskId: input.excludeTaskId,
      })
    : null;
  const requiresReadOnly = safety ? safety.requiresReadOnly : circuit?.reason === 'effect_started';
  const hasHumanCheck = safety ? safety.allHumanChecks.length > 0 : false;
  const effectiveReconcile = reconcileRecovery || (stage === 'dispatch' && humanInitiated && requiresReadOnly);
  const effectiveAutonomy: WorkstreamAutonomy = effectiveReconcile
    ? 'manual'
    : clampAutonomy(input.autonomyLimit ?? ws.autonomy, ws.autonomy);

  if (reconcileRecovery && !humanInitiated && safety && supersedesTaskId) {
    const rootStillOpen = safety.allHumanChecks.some((t) => t.id === supersedesTaskId);
    if (!rootStillOpen && !safety.requiresReadOnly) {
      return { status: 'obsolete', reason: 'root_already_settled' };
    }
  }
  if (!humanInitiated && ws.autonomy === 'manual' && !effectiveReconcile) {
    return { status: 'wait', reason: 'manual_mode', wakeCondition: 'user_trigger' };
  }

  const blocker = parseWorkstreamBlocker(ws.currentWaitFor, undefined, true);
  const curCtrlRev = ws.controlRevision ?? 1;
  const isAuthorizedUserWaitContinuation = Boolean(
    isReconcileFollowup
    && reconcileAuth
    && reconcileAuth.initiatedWaitFor === 'user'
    && curCtrlRev === reconcileAuth.initiatedControlRevision
  );
  const isAuthorizedLoginContinuation = Boolean(
    source === 'login'
    || (isReconcileFollowup && reconcileAuth?.initiatedBy === 'login' && curCtrlRev === reconcileAuth.initiatedControlRevision)
  );
  const webhookRecovery = source === 'webhook' && circuit?.reason === 'transient';
  const halfOpenRecovery = source === 'half_open' && circuit?.reason === 'transient';

  if (!humanInitiated) {
    if (blocker?.kind === 'user') {
      if (!isAuthorizedUserWaitContinuation) {
        if (stage === 'claim' && isReconcileFollowup && reconcileAuth && curCtrlRev !== reconcileAuth.initiatedControlRevision) {
          return { status: 'obsolete', reason: 'superseded_by_user_control' };
        }
        return { status: 'wait', reason: 'waiting_user', wakeCondition: 'user_decision' };
      }
    } else if (blocker?.kind === 'login') {
      if (!isAuthorizedLoginContinuation) {
        return { status: 'wait', reason: 'waiting_login', wakeCondition: blocker.code };
      }
    } else if (blocker?.kind === 'capability') {
      if (source !== 'capability') {
        return { status: 'wait', reason: 'waiting_capability', wakeCondition: 'capability' };
      }
    } else if (blocker?.kind === 'signal') {
      if (source !== 'signal') {
        return { status: 'wait', reason: 'waiting_signal', wakeCondition: 'signal' };
      }
    } else if (circuit && !webhookRecovery && !halfOpenRecovery && !effectiveReconcile) {
      return { status: 'wait', reason: 'waiting_user', wakeCondition: 'circuit_recovery' };
    } else if (stage === 'claim' && isReconcileFollowup && reconcileAuth && reconcileAuth.initiatedWaitFor === 'user' && curCtrlRev !== reconcileAuth.initiatedControlRevision) {
      return { status: 'obsolete', reason: 'superseded_by_user_control' };
    }
  }

  if (safety) {
    if (safety.liveTasks.length > 0) {
      return { status: 'wait', reason: 'already_running', wakeCondition: 'active_task_finished' };
    }
    if (hasHumanCheck) {
      const targetExists = Boolean(supersedesTaskId && safety.allHumanChecks.some((t) => t.id === supersedesTaskId));
      const allowedOver = (humanInitiated && hasHumanCheck)
        || effectiveReconcile
        || (targetExists && !safety.requiresReadOnly);
      if (!allowedOver) {
        return { status: 'wait', reason: 'already_running', wakeCondition: 'human_check_resolved' };
      }
    }
  }
  if (!input.activeTasks && stage === 'dispatch' && (ws.activeRunCount ?? 0) > 0 && !effectiveReconcile && !humanInitiated) {
    return { status: 'wait', reason: 'already_running', wakeCondition: 'active_task_finished' };
  }
  if (requiresReadOnly && !effectiveReconcile) {
    return { status: 'wait', reason: 'waiting_verification', wakeCondition: 'verification_settled' };
  }

  return {
    status: 'allow',
    effectiveAutonomy,
    readOnly: effectiveReconcile,
    reconcileRecovery: effectiveReconcile,
    requiresReadOnly,
    hasHumanCheck,
  };
}
