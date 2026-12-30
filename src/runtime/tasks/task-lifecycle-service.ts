import { randomUUID } from 'node:crypto';
import type { TaskRepo } from '../../contracts/ports.js';
import {
  TaskTransitionError,
  type TaskAttemptMode,
  type TaskAttemptRecord,
  type TaskTransitionErrorCode,
  type TaskTransitionResult,
} from '../../contracts/task-lifecycle.js';
import type { TaskHumanCheckReason, TaskReceipt, TaskRecord, TaskStatus } from '../../contracts/types.js';
import type { WorkerAssignment } from '../../contracts/worker-types.js';
import { decideTaskTransition, isTerminalTaskStatus } from '../../domain/tasks/task-state-machine.js';

export type TaskClaimResult =
  | { claimed: true; task: TaskRecord; attempt: TaskAttemptRecord }
  | { claimed: false; code?: TaskTransitionErrorCode };

export interface TaskClaimOptions {
  mode?: TaskAttemptMode;
  assignment?: WorkerAssignment;
  attemptId?: string;
  expectedVersion?: number;
}

export interface TaskPauseOptions {
  attemptId?: string;
  recovery?: boolean;
  expectedVersion?: number;
}

export interface TaskCancelOptions {
  reason?: string;
  receipt?: TaskReceipt;
  expectedVersion?: number;
  fromStatuses?: readonly TaskStatus[];
  ignoreTerminal?: boolean;
}

function inferAttemptMode(task: Pick<TaskRecord, 'kind' | 'payloadJson'>): TaskAttemptMode {
  if (task.kind === 'system-sandbox') return 'system_sandbox';
  if (task.kind === 'workstream-reconcile') return 'reconcile_readonly';
  try {
    const raw = JSON.parse(task.payloadJson) as { recoveryMode?: unknown; trigger?: { recoveryMode?: unknown } };
    if (raw?.recoveryMode === 'reconcile_readonly' || raw?.trigger?.recoveryMode === 'reconcile_readonly') {
      return 'reconcile_readonly';
    }
  } catch {
    // Malformed payloads fall back to normal mode.
  }
  return 'normal';
}

export class TaskLifecycleService {
  constructor(private readonly taskRepo: TaskRepo) {}

  static from(
    lifecycle?: TaskLifecycleService,
    taskRepo?: Partial<TaskRepo>,
  ): TaskLifecycleService | undefined {
    if (lifecycle) return lifecycle;
    if (taskRepo && typeof taskRepo.runTransitionTx === 'function') {
      return new TaskLifecycleService(taskRepo as TaskRepo);
    }
    return undefined;
  }

  claim(task: TaskRecord, opts?: TaskClaimOptions): TaskClaimResult {
    const attemptId = opts?.attemptId ?? `run_${randomUUID()}`;
    const mode = opts?.mode ?? inferAttemptMode(task);
    try {
      const res = this.taskRepo.runTransitionTx(task.id, (current, activeAttempt, now) =>
        decideTaskTransition(
          current,
          activeAttempt,
          {
            type: 'CLAIM',
            attemptId,
            mode,
            preparedPayloadJson: task.payloadJson,
            sideEffect: task.sideEffect,
            assignment: opts?.assignment,
            expectedVersion: opts?.expectedVersion,
          },
          now,
        ),
      );
      if (!res.changed || !res.attempt) return { claimed: false };
      return { claimed: true, task: res.task, attempt: res.attempt };
    } catch (err) {
      if (
        err instanceof TaskTransitionError &&
        (err.code === 'INVALID_TRANSITION' ||
          err.code === 'VERSION_CONFLICT' ||
          err.code === 'WORKER_CLAIM_REJECTED')
      ) {
        return { claimed: false, code: err.code };
      }
      throw err;
    }
  }

  requestApproval(taskId: string, attemptId: string, expectedVersion?: number): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) =>
      decideTaskTransition(
        current,
        activeAttempt,
        { type: 'REQUEST_APPROVAL', attemptId, expectedVersion },
        now,
      ),
    );
  }

  resumeFromApproval(taskId: string, attemptId: string, expectedVersion?: number): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) =>
      decideTaskTransition(
        current,
        activeAttempt,
        { type: 'RESUME_FROM_APPROVAL', attemptId, expectedVersion },
        now,
      ),
    );
  }

  suspendApprovalOnRestart(taskId: string, expectedVersion?: number): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) => {
      if (current.status === 'waiting_approval' && !current.activeAttemptId && !activeAttempt && !current.workerAssignment) {
        return null;
      }
      return decideTaskTransition(
        current,
        activeAttempt,
        { type: 'SUSPEND_APPROVAL_ON_RESTART', recovery: true, expectedVersion },
        now,
      );
    });
  }

  requeueFromApproval(
    taskId: string,
    approvalId: string,
    opts?: { recovery?: boolean; expectedVersion?: number },
  ): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) =>
      decideTaskTransition(
        current,
        activeAttempt,
        {
          type: 'REQUEUE_FROM_APPROVAL',
          approvalId,
          recovery: opts?.recovery,
          expectedVersion: opts?.expectedVersion,
        },
        now,
      ),
    );
  }

  pauseForReview(
    taskId: string,
    reason: TaskHumanCheckReason,
    opts?: TaskPauseOptions,
  ): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) =>
      decideTaskTransition(
        current,
        activeAttempt,
        {
          type: 'PAUSE_FOR_REVIEW',
          reason,
          attemptId: opts?.attemptId,
          recovery: opts?.recovery,
          expectedVersion: opts?.expectedVersion,
        },
        now,
      ),
    );
  }

  requeueAfterCrash(taskId: string, expectedVersion?: number): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) =>
      decideTaskTransition(
        current,
        activeAttempt,
        { type: 'REQUEUE_AFTER_CRASH', recovery: true, expectedVersion },
        now,
      ),
    );
  }

  complete(
    taskId: string,
    attemptId: string,
    receipt: TaskReceipt,
    rawOutput?: string,
    expectedVersion?: number,
  ): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) =>
      decideTaskTransition(
        current,
        activeAttempt,
        { type: 'COMPLETE', attemptId, receipt, rawOutput, expectedVersion },
        now,
      ),
    );
  }

  cancel(taskId: string, opts?: TaskCancelOptions): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) => {
      if (opts?.ignoreTerminal && isTerminalTaskStatus(current.status)) return null;
      return decideTaskTransition(
        current,
        activeAttempt,
        {
          type: 'CANCEL',
          reason: opts?.reason,
          receipt: opts?.receipt,
          expectedVersion: opts?.expectedVersion,
          fromStatuses: opts?.fromStatuses,
        },
        now,
      );
    });
  }

  settleHumanCheck(taskId: string, reason: string, expectedVersion?: number): TaskTransitionResult {
    return this.taskRepo.runTransitionTx(taskId, (current, activeAttempt, now) =>
      decideTaskTransition(
        current,
        activeAttempt,
        {
          type: 'SETTLE_HUMAN_CHECK',
          reason,
          receipt: {
            taskId: current.id,
            scopeId: current.scopeId,
            status: 'cancelled',
            summary: reason,
            finishedAt: now,
          },
          expectedVersion,
        },
        now,
      ),
    );
  }

  markSideEffect(taskId: string, attemptId?: string): boolean {
    return Boolean(this.taskRepo.markSideEffect(taskId, attemptId));
  }

  updateCheckpoint(taskId: string, checkpointJson: string, attemptId?: string): boolean {
    return Boolean(this.taskRepo.updateCheckpoint(taskId, checkpointJson, attemptId));
  }

  getTask(taskId: string): TaskRecord | null {
    return this.taskRepo.getById(taskId);
  }

  listAttempts(taskId: string): TaskAttemptRecord[] {
    return this.taskRepo.listAttempts?.(taskId) ?? [];
  }

  getActiveAttempt(taskId: string): TaskAttemptRecord | null {
    return this.taskRepo.getActiveAttempt?.(taskId) ?? null;
  }
}
