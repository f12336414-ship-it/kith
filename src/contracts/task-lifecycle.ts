import type { TaskHumanCheckReason, TaskReceipt, TaskRecord, TaskStatus } from './types.js';
import type { WorkerAssignment } from './worker-types.js';

export type TaskAttemptMode = 'normal' | 'reconcile_readonly' | 'system_sandbox';

export type TaskAttemptStatus =
  | 'running'
  | 'waiting_approval'
  | 'needs_human_check'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export interface TaskAttemptRecord {
  id: string;
  taskId: string;
  scopeId: string;
  title: string;
  attemptNo: number;
  mode: TaskAttemptMode;
  status: TaskAttemptStatus;
  workerId?: string;
  slot?: number;
  workerAssignment?: WorkerAssignment;
  assignedAt: string;
  finishedAt?: string;
  receipt?: TaskReceipt;
  errorMessage?: string;
}

export type TaskTransitionErrorCode =
  | 'TASK_NOT_FOUND'
  | 'TERMINAL_STATE'
  | 'INVALID_TRANSITION'
  | 'STALE_ATTEMPT'
  | 'VERSION_CONFLICT'
  | 'RECEIPT_EXISTS'
  | 'WORKER_CLAIM_REJECTED';

export class TaskTransitionError extends Error {
  readonly code: TaskTransitionErrorCode;

  constructor(code: TaskTransitionErrorCode, message: string) {
    super(message);
    this.name = 'TaskTransitionError';
    this.code = code;
  }
}

export type TaskTransitionEvent =
  | {
      type: 'CLAIM';
      attemptId: string;
      mode: TaskAttemptMode;
      preparedPayloadJson?: string;
      sideEffect?: boolean;
      assignment?: WorkerAssignment;
      expectedVersion?: number;
    }
  | {
      type: 'REQUEST_APPROVAL';
      attemptId: string;
      expectedVersion?: number;
    }
  | {
      type: 'RESUME_FROM_APPROVAL';
      attemptId: string;
      expectedVersion?: number;
    }
  | {
      type: 'SUSPEND_APPROVAL_ON_RESTART';
      recovery: true;
      expectedVersion?: number;
    }
  | {
      type: 'REQUEUE_FROM_APPROVAL';
      approvalId: string;
      recovery?: boolean;
      expectedVersion?: number;
    }
  | {
      type: 'PAUSE_FOR_REVIEW';
      reason: TaskHumanCheckReason;
      attemptId?: string;
      recovery?: boolean;
      expectedVersion?: number;
    }
  | {
      type: 'REQUEUE_AFTER_CRASH';
      recovery: true;
      expectedVersion?: number;
    }
  | {
      type: 'COMPLETE';
      attemptId: string;
      receipt: TaskReceipt;
      rawOutput?: string;
      expectedVersion?: number;
    }
  | {
      type: 'CANCEL';
      reason?: string;
      receipt?: TaskReceipt;
      expectedVersion?: number;
      fromStatuses?: readonly TaskStatus[];
    }
  | {
      type: 'SETTLE_HUMAN_CHECK';
      reason: string;
      receipt: TaskReceipt;
      expectedVersion?: number;
    };

export type TaskAttemptMutation =
  | {
      kind: 'open';
      attemptId: string;
      attemptNo: number;
      mode: TaskAttemptMode;
      assignment?: WorkerAssignment;
    }
  | {
      kind: 'update';
      attemptId: string;
      status: 'running' | 'waiting_approval';
    }
  | {
      kind: 'close';
      attemptId?: string;
      status: 'needs_human_check' | 'done' | 'failed' | 'cancelled' | 'interrupted';
      receipt?: TaskReceipt;
      errorMessage?: string;
    }
  | { kind: 'none' };

export interface TaskTransitionPlan {
  expectedStatus: TaskStatus;
  expectedVersion: number;
  expectedActiveAttemptId?: string | null;
  nextStatus: TaskStatus;
  nextActiveAttemptId: string | null;
  nextAttemptSeq?: number;
  humanCheckReason: TaskHumanCheckReason | null;
  payloadJson?: string;
  sideEffect?: boolean;
  workerAssignment?: WorkerAssignment | null;
  clearWorkerAssignment?: boolean;
  receipt?: TaskReceipt;
  rawOutput?: string;
  enqueueDelivery?: boolean;
  outboxKind: 'status' | 'receipt' | 'none';
  attemptMutation: TaskAttemptMutation;
}

export interface TaskTransitionResult {
  task: TaskRecord;
  attempt: TaskAttemptRecord | null;
  changed: boolean;
}
