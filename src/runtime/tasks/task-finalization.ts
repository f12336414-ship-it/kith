import { setTimeout as delay } from 'node:timers/promises';
import type { NotifierPort, ProjectMemoryPort } from '../../contracts/ports.js';
import { TaskTransitionError } from '../../contracts/task-lifecycle.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { isTransientFailureSummary } from '../memory/lesson-selector.js';
import type { TaskOutcome } from './task-executors.js';
import type { TaskLifecycleService } from './task-lifecycle-service.js';

export function settleTrialLessons(
  memory: Pick<ProjectMemoryPort, 'getLessonById' | 'recordLessonFeedback'>,
  task: TaskRecord,
  receipt: TaskReceipt,
  outcome: TaskOutcome,
  onWarn: (msg: string) => void,
): void {
  if (outcome.ok || outcome.cancelled || !outcome.appliedLessonIds?.length) return;
  if (isTransientFailureSummary(receipt.summary) || !memory.recordLessonFeedback) return;
  for (const lessonId of outcome.appliedLessonIds) {
    try {
      const existing = memory.getLessonById?.(lessonId);
      if (existing?.status === 'trial') {
        memory.recordLessonFeedback({
          lessonId, outcome: 'fail', sourceTaskId: task.id,
          note: `guardrail/execution failed during trial: ${receipt.summary.slice(0, 120)}`,
        });
      }
    } catch (err) {
      onWarn(err instanceof Error ? err.message : String(err));
    }
  }
}

const STOP_PERSIST_CODES = new Set([
  'STALE_ATTEMPT',
  'TERMINAL_STATE',
  'RECEIPT_EXISTS',
  'INVALID_TRANSITION',
  'TASK_NOT_FOUND',
]);

// Retry the local commit only. Keep the attempt owned until the database reflects a terminal state.
export async function persistOutcome(
  lifecycle: TaskLifecycleService,
  task: TaskRecord,
  attemptId: string,
  outcome: TaskOutcome,
  notifier: NotifierPort,
  signal: AbortSignal,
): Promise<TaskReceipt | null> {
  const receipt: TaskReceipt = {
    taskId: task.id, scopeId: task.scopeId, attemptId,
    status: outcome.ok ? 'done' : 'failed',
    platformIssues: outcome.platformIssues, execution: outcome.execution, reportedOutcome: outcome.reportedOutcome,
    summary: redactSecrets(outcome.summary).slice(0, 600), artifactPath: outcome.artifactPath,
    finishedAt: new Date().toISOString(),
  };
  for (let n = 0; !signal.aborted; n++) {
    if (n > 0) {
      try {
        const existing = lifecycle.getTask(task.id);
        if (existing?.receipt?.attemptId === attemptId) return existing.receipt;
      } catch {}
    }
    try {
      const res = lifecycle.complete(task.id, attemptId, receipt, outcome.rawOutput);
      return res.task.receipt ?? receipt;
    } catch (err) {
      if (err instanceof TaskTransitionError && STOP_PERSIST_CODES.has(err.code)) {
        try {
          const existing = lifecycle.getTask(task.id);
          if (existing?.receipt?.attemptId === attemptId) return existing.receipt;
        } catch {}
        return null;
      }
      if (n === 2) {
        console.warn('[kith] Task outcome awaiting storage', task.id);
        void notifier.notify('任务结果保存异常', task.id + ' 已结束，请核实结果，勿重复执行。', 'urgent').catch(() => undefined);
      }
      if (n >= 2) {
        try {
          const existing = lifecycle.getTask(task.id);
          if (existing?.receipt?.attemptId === attemptId) return existing.receipt;
          lifecycle.pauseForReview(task.id, 'receipt_unavailable', { attemptId });
          return null;
        } catch (pauseErr) {
          if (pauseErr instanceof TaskTransitionError && STOP_PERSIST_CODES.has(pauseErr.code)) return null;
          /* The database itself is unavailable. Retain ownership until it recovers. */
        }
      }
      await delay(Math.min(5000, 50 * 2 ** n), undefined, { signal }).catch(() => undefined);
    }
  }
  return null;
}
