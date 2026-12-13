import { setTimeout as delay } from 'node:timers/promises';
import type { TaskRepo, NotifierPort, ProjectMemoryPort } from '../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';
import type { TaskOutcome } from './task-executors.js';

// Retry the local commit only. Keep the attempt owned until the database reflects a terminal state.
export async function persistOutcome(
  repo: TaskRepo, task: TaskRecord, outcome: TaskOutcome, notifier: NotifierPort, signal: AbortSignal,
): Promise<TaskReceipt | null> {
  const receipt: TaskReceipt = {
    taskId: task.id, scopeId: task.scopeId, status: outcome.ok ? 'done' : 'failed',
    platformIssues: outcome.platformIssues, execution: outcome.execution,
    summary: redactSecrets(outcome.summary).slice(0, 600), artifactPath: outcome.artifactPath,
    finishedAt: new Date().toISOString(),
  };
  for (let n = 0; !signal.aborted; n++) {
    try {
      const current = repo.getById(task.id);
      if (!current || current.status === 'cancelled' || current.status === 'needs_human_check') return null;
      if (current.receipt) return current.receipt;
      if (task.kind === 'system-sandbox') repo.updateStatus(task.id, receipt.status, JSON.stringify(receipt));
      else repo.finish(receipt, outcome.rawOutput);
      return receipt;
    } catch {
      if (n === 2) {
        console.warn('[kith] Task outcome awaiting storage', task.id);
        void notifier.notify('任务结果保存异常', task.id + ' 已结束，请核实结果，勿重复执行。', 'urgent').catch(() => undefined);
      }
      if (n >= 2) {
        try {
          const current = repo.getById(task.id);
          if (current?.receipt) return current.receipt;
          if (current?.status === 'running') repo.updateStatus(task.id, 'needs_human_check');
          return null;
        } catch { /* The database itself is unavailable. Retain ownership until it recovers. */ }
      }
      await delay(Math.min(5000, 50 * 2 ** n), undefined, { signal }).catch(() => undefined);
    }
  }
  return null;
}

export function recordFailure(memory: Pick<ProjectMemoryPort, 'upsertLesson'>, task: TaskRecord, receipt: TaskReceipt) {
  try {
    memory.upsertLesson({
      scope: 'task:' + task.kind, summary: 'Failure in ' + task.kind + ': ' + task.title.slice(0, 60),
      detail: receipt.summary, sourceTaskId: task.id,
    });
  } catch { console.warn('[kith] Failed to store task lesson:', task.id); }
}
