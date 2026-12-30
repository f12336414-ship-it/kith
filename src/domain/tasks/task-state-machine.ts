import {
  TaskTransitionError,
  type TaskAttemptRecord,
  type TaskTransitionErrorCode,
  type TaskTransitionEvent,
  type TaskTransitionPlan,
} from '../../contracts/task-lifecycle.js';
import type { TaskReceipt, TaskRecord, TaskStatus } from '../../contracts/types.js';

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'done',
  'failed',
  'cancelled',
]);

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

function fail(code: TaskTransitionErrorCode, message: string): never {
  throw new TaskTransitionError(code, message);
}

function assertAttemptMatches(
  current: TaskRecord,
  activeAttempt: TaskAttemptRecord | null,
  attemptId: string,
  action: string,
): void {
  if (!attemptId || current.activeAttemptId !== attemptId || activeAttempt?.id !== attemptId) {
    fail('STALE_ATTEMPT', `Attempt ${attemptId || '<empty>'} does not own active execution for ${action} on task ${current.id}`);
  }
}

function assertNotOtherActiveAttempt(current: TaskRecord, attemptId: string, action: string): void {
  if (current.activeAttemptId && current.activeAttemptId !== attemptId) {
    fail('STALE_ATTEMPT', `Attempt ${attemptId || '<empty>'} is stale for ${action} on task ${current.id}`);
  }
}

export function decideTaskTransition(
  current: TaskRecord,
  activeAttempt: TaskAttemptRecord | null,
  event: TaskTransitionEvent,
  now: string,
): TaskTransitionPlan {
  const currentVersion = current.stateVersion ?? 1;
  if (event.expectedVersion !== undefined && currentVersion !== event.expectedVersion) {
    fail('VERSION_CONFLICT', `Task ${current.id} expected stateVersion ${event.expectedVersion}, got ${currentVersion}`);
  }
  if (isTerminalTaskStatus(current.status)) {
    fail('TERMINAL_STATE', `Task ${current.id} is already terminal (${current.status}) and cannot accept ${event.type}`);
  }
  const currentActiveAttemptId = current.activeAttemptId ?? null;

  switch (event.type) {
    case 'CLAIM': {
      if (current.status !== 'queued' || activeAttempt !== null || current.activeAttemptId) {
        fail('INVALID_TRANSITION', `Cannot CLAIM task ${current.id} from status=${current.status}`);
      }
      if (!event.attemptId.trim()) {
        fail('INVALID_TRANSITION', `CLAIM requires a non-empty attemptId for task ${current.id}`);
      }
      const nextAttemptSeq = (current.attemptSeq ?? 0) + 1;
      return {
        expectedStatus: 'queued',
        expectedVersion: currentVersion,
        expectedActiveAttemptId: null,
        nextStatus: 'running',
        nextActiveAttemptId: event.attemptId,
        nextAttemptSeq,
        humanCheckReason: null,
        ...(event.preparedPayloadJson !== undefined ? { payloadJson: event.preparedPayloadJson } : {}),
        ...(event.sideEffect !== undefined ? { sideEffect: event.sideEffect } : {}),
        workerAssignment: event.assignment ?? null,
        clearWorkerAssignment: !event.assignment,
        outboxKind: 'status',
        attemptMutation: {
          kind: 'open',
          attemptId: event.attemptId,
          attemptNo: nextAttemptSeq,
          mode: event.mode,
          ...(event.assignment ? { assignment: event.assignment } : {}),
        },
      };
    }

    case 'REQUEST_APPROVAL': {
      assertNotOtherActiveAttempt(current, event.attemptId, event.type);
      if (current.status !== 'running') fail('INVALID_TRANSITION', `Cannot REQUEST_APPROVAL for task ${current.id} from status=${current.status}`);
      assertAttemptMatches(current, activeAttempt, event.attemptId, event.type);
      return {
        expectedStatus: 'running', expectedVersion: currentVersion, expectedActiveAttemptId: event.attemptId,
        nextStatus: 'waiting_approval', nextActiveAttemptId: event.attemptId, humanCheckReason: null, outboxKind: 'status',
        attemptMutation: { kind: 'update', attemptId: event.attemptId, status: 'waiting_approval' },
      };
    }

    case 'RESUME_FROM_APPROVAL': {
      assertNotOtherActiveAttempt(current, event.attemptId, event.type);
      if (current.status !== 'waiting_approval') fail('INVALID_TRANSITION', `Cannot RESUME_FROM_APPROVAL for task ${current.id} from status=${current.status}`);
      assertAttemptMatches(current, activeAttempt, event.attemptId, event.type);
      return {
        expectedStatus: 'waiting_approval', expectedVersion: currentVersion, expectedActiveAttemptId: event.attemptId,
        nextStatus: 'running', nextActiveAttemptId: event.attemptId, humanCheckReason: null, outboxKind: 'status',
        attemptMutation: { kind: 'update', attemptId: event.attemptId, status: 'running' },
      };
    }

    case 'SUSPEND_APPROVAL_ON_RESTART': {
      if (event.recovery !== true || current.status !== 'waiting_approval' || current.effectStarted) {
        fail('INVALID_TRANSITION', `Cannot SUSPEND_APPROVAL_ON_RESTART for task ${current.id} from status=${current.status}`);
      }
      return {
        expectedStatus: 'waiting_approval', expectedVersion: currentVersion, expectedActiveAttemptId: currentActiveAttemptId,
        nextStatus: 'waiting_approval', nextActiveAttemptId: null, humanCheckReason: null,
        clearWorkerAssignment: true, outboxKind: 'none',
        attemptMutation: activeAttempt ? { kind: 'close', attemptId: activeAttempt.id, status: 'interrupted' } : { kind: 'none' },
      };
    }

    case 'REQUEUE_FROM_APPROVAL': {
      if (current.status !== 'waiting_approval' || current.effectStarted) {
        fail('INVALID_TRANSITION', `Cannot REQUEUE_FROM_APPROVAL for task ${current.id} from status=${current.status}`);
      }
      if (!event.approvalId.trim()) fail('INVALID_TRANSITION', `REQUEUE_FROM_APPROVAL requires approvalId for task ${current.id}`);
      if (!event.recovery && (current.activeAttemptId || activeAttempt)) {
        fail('INVALID_TRANSITION', `Cannot cold-requeue task ${current.id} while attempt ${current.activeAttemptId ?? activeAttempt?.id} is active`);
      }
      return {
        expectedStatus: 'waiting_approval', expectedVersion: currentVersion, expectedActiveAttemptId: currentActiveAttemptId,
        nextStatus: 'queued', nextActiveAttemptId: null, humanCheckReason: null,
        clearWorkerAssignment: true, outboxKind: 'status',
        attemptMutation: activeAttempt ? { kind: 'close', attemptId: activeAttempt.id, status: 'interrupted' } : { kind: 'none' },
      };
    }

    case 'COMPLETE': {
      assertNotOtherActiveAttempt(current, event.attemptId, event.type);
      if (current.status !== 'running') {
        fail('INVALID_TRANSITION', `Cannot COMPLETE task ${current.id} from status=${current.status}`);
      }
      if (event.receipt.status !== 'done' && event.receipt.status !== 'failed') {
        fail('INVALID_TRANSITION', `COMPLETE requires receipt status done|failed, got ${event.receipt.status}`);
      }
      if (event.receipt.taskId && event.receipt.taskId !== current.id) {
        fail('INVALID_TRANSITION', `Receipt taskId ${event.receipt.taskId} does not match task ${current.id}`);
      }
      if (current.receipt) {
        fail('RECEIPT_EXISTS', `Task ${current.id} already has a receipt`);
      }
      assertAttemptMatches(current, activeAttempt, event.attemptId, event.type);
      const receipt: TaskReceipt = {
        ...event.receipt,
        taskId: current.id,
        scopeId: current.scopeId,
        attemptId: event.attemptId,
        finishedAt: event.receipt.finishedAt || now,
      };
      return {
        expectedStatus: 'running',
        expectedVersion: currentVersion,
        expectedActiveAttemptId: event.attemptId,
        nextStatus: event.receipt.status,
        nextActiveAttemptId: null,
        humanCheckReason: null,
        receipt,
        rawOutput: event.rawOutput,
        enqueueDelivery: current.kind !== 'system-sandbox',
        outboxKind: 'receipt',
        attemptMutation: {
          kind: 'close',
          attemptId: event.attemptId,
          status: event.receipt.status,
          receipt,
          ...(event.receipt.status === 'failed' ? { errorMessage: event.receipt.summary } : {}),
        },
      };
    }

    case 'PAUSE_FOR_REVIEW': {
      if (current.status !== 'queued' && current.status !== 'running' && current.status !== 'waiting_approval') {
        fail('INVALID_TRANSITION', `Cannot PAUSE_FOR_REVIEW task ${current.id} from status=${current.status}`);
      }
      if (!event.recovery) {
        if (current.status === 'running' || current.status === 'waiting_approval') {
          if (event.attemptId !== undefined || current.activeAttemptId) {
            assertAttemptMatches(current, activeAttempt, event.attemptId ?? '', event.type);
          }
        } else if (event.attemptId) {
          fail('STALE_ATTEMPT', `Attempt ${event.attemptId} cannot PAUSE_FOR_REVIEW queued task ${current.id}`);
        }
      }
      return {
        expectedStatus: current.status,
        expectedVersion: currentVersion,
        expectedActiveAttemptId: currentActiveAttemptId,
        nextStatus: 'needs_human_check',
        nextActiveAttemptId: null,
        humanCheckReason: event.reason,
        outboxKind: 'status',
        attemptMutation: activeAttempt
          ? { kind: 'close', attemptId: activeAttempt.id, status: 'needs_human_check' }
          : { kind: 'none' },
      };
    }

    case 'REQUEUE_AFTER_CRASH': {
      if (event.recovery !== true || current.status !== 'running' || current.sideEffect || current.effectStarted) {
        fail('INVALID_TRANSITION', `Cannot REQUEUE_AFTER_CRASH task ${current.id} from status=${current.status}`);
      }
      return {
        expectedStatus: 'running', expectedVersion: currentVersion, expectedActiveAttemptId: currentActiveAttemptId,
        nextStatus: 'queued', nextActiveAttemptId: null, humanCheckReason: null, clearWorkerAssignment: true, outboxKind: 'status',
        attemptMutation: activeAttempt ? { kind: 'close', attemptId: activeAttempt.id, status: 'interrupted' } : { kind: 'none' },
      };
    }

    case 'CANCEL': {
      if (event.fromStatuses && !event.fromStatuses.includes(current.status)) {
        fail('INVALID_TRANSITION', `Cannot CANCEL task ${current.id} from status=${current.status}`);
      }
      let receipt: TaskReceipt | undefined;
      if (event.receipt) {
        if (current.receipt) fail('RECEIPT_EXISTS', `Task ${current.id} already has a receipt`);
        if (event.receipt.status !== 'cancelled') {
          fail('INVALID_TRANSITION', `CANCEL receipt must have status=cancelled, got ${event.receipt.status}`);
        }
        if (event.receipt.taskId && event.receipt.taskId !== current.id) {
          fail('INVALID_TRANSITION', `Receipt taskId ${event.receipt.taskId} does not match task ${current.id}`);
        }
        const boundAttemptId = event.receipt.attemptId ?? activeAttempt?.id;
        receipt = {
          ...event.receipt,
          taskId: current.id,
          scopeId: current.scopeId,
          ...(boundAttemptId ? { attemptId: boundAttemptId } : {}),
          finishedAt: event.receipt.finishedAt || now,
        };
      }
      return {
        expectedStatus: current.status,
        expectedVersion: currentVersion,
        expectedActiveAttemptId: currentActiveAttemptId,
        nextStatus: 'cancelled',
        nextActiveAttemptId: null,
        humanCheckReason: null,
        ...(receipt ? { receipt } : {}),
        outboxKind: 'status',
        attemptMutation: activeAttempt
          ? {
              kind: 'close',
              attemptId: activeAttempt.id,
              status: 'cancelled',
              ...(receipt ? { receipt } : {}),
              ...(event.reason ? { errorMessage: event.reason } : {}),
            }
          : { kind: 'none' },
      };
    }

    case 'SETTLE_HUMAN_CHECK': {
      if (current.status !== 'needs_human_check') {
        fail('INVALID_TRANSITION', `Cannot SETTLE_HUMAN_CHECK task ${current.id} from status=${current.status}`);
      }
      if (current.receipt) fail('RECEIPT_EXISTS', `Task ${current.id} already has a receipt`);
      const receipt: TaskReceipt = {
        ...event.receipt,
        taskId: current.id,
        scopeId: current.scopeId,
        status: 'cancelled',
        finishedAt: event.receipt.finishedAt || now,
      };
      return {
        expectedStatus: 'needs_human_check',
        expectedVersion: currentVersion,
        expectedActiveAttemptId: currentActiveAttemptId,
        nextStatus: 'cancelled',
        nextActiveAttemptId: null,
        humanCheckReason: null,
        receipt,
        outboxKind: 'status',
        attemptMutation: activeAttempt
          ? { kind: 'close', attemptId: activeAttempt.id, status: 'cancelled', receipt, errorMessage: event.reason }
          : { kind: 'none' },
      };
    }
  }
}
