import type { NotifierPort, ProjectMemoryPort, SandboxPort, TaskRepo } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import type { TaskApprovalGate, ActiveTaskContext } from '../permissions/task-approval-gate.js';
import { executeSandboxTask } from './sandbox-executor.js';
import type { SystemSandbox, SystemSandboxRun } from './system-sandbox.js';
import { executeWorkerTask, type TaskOutcome, type WorkerServices } from './task-executors.js';
import { persistOutcome, settleTrialLessons } from './task-finalization.js';
import type { TaskLifecycleService } from './task-lifecycle-service.js';
import type { taskResources } from './task-resources.js';
import { resolveApprovedTaskCredentialEnv } from './task-site-credentials.js';

export interface RunDriverAttempt extends ActiveTaskContext {
  attemptId: string;
  controller: AbortController;
  signal: AbortSignal;
  servers: ReturnType<typeof taskResources>['servers'];
  desktopServers?: string[];
  managedBrowser?: ReturnType<typeof taskResources>['managedBrowser'];
  acceptingTools: boolean;
}

export interface RunDriverDeps extends WorkerServices {
  taskRepo: TaskRepo;
  lifecycle: TaskLifecycleService;
  gate: TaskApprovalGate;
  sandbox: SandboxPort;
  notifier: NotifierPort;
  memory: Pick<ProjectMemoryPort, 'listLessons' | 'upsertLesson' | 'readCore' | 'recordLessonFeedback' | 'getLessonById'>;
  systemRuns: SystemSandbox;
  resolveSiteCredentialEnv?: (sites: readonly import('../../contracts/site-credential-types.js').TaskCredentialSiteId[]) => Record<string, string>;
  isDisposed: () => boolean;
  cancelTask: (taskId: string, caller?: string) => Promise<unknown>;
  onCleanup: (attempt: RunDriverAttempt) => void;
}

const errorMessage = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));

export async function driveTaskAttempt(deps: RunDriverDeps, attempt: RunDriverAttempt): Promise<void> {
  const { task, traceEvents } = attempt;
  const system = deps.systemRuns.get(task.id);
  const startedAt = Date.now();
  try {
    let outcome: TaskOutcome;
    try {
      attempt.controller.signal.throwIfAborted();
      const payload = JSON.parse(task.payloadJson) as Record<string, unknown>;
      if (attempt.desktopServers?.length && !await deps.gate.approveDesktop(attempt, attempt.desktopServers)) {
        throw new Error('桌面控制未获批准，未启动桌面 MCP。');
      }
      const taskExtraEnv = await resolveApprovedTaskCredentialEnv(
        task, payload, (sites) => deps.gate.approveSiteCredentials(attempt, sites), deps.resolveSiteCredentialEnv,
      );
      if (task.kind === 'system-sandbox' && !system) throw new Error('System sandbox request did not survive restart.');
      outcome = system || typeof payload.sandboxCommand === 'string'
        ? await executeSandboxTask(deps, attempt, payload, system?.request)
        : await executeWorkerTask(deps, attempt, payload, taskExtraEnv);
    } catch (err) {
      outcome = { ok: false, summary: errorMessage(err) };
      traceEvents.push({ step: 'error', error: outcome.summary });
    }
    attempt.acceptingTools = false;
    deps.capabilityServer.releaseTaskToken?.(task.id, attempt.attemptId);
    if (!deps.isDisposed()) deps.gate.cancelForTask(task.id);
    await deps.gate.waitForTaskTools(task.id);
    if (deps.isDisposed() || (attempt.signal?.aborted && !outcome.cancelled)) {
      deps.systemRuns.reject(task.id, 'Task cancelled');
    } else if (outcome.cancelled) {
      await deps.cancelTask(task.id, task.id);
    } else {
      const receipt = await persistOutcome(deps.lifecycle, task, attempt.attemptId, outcome, deps.notifier, attempt.controller.signal);
      if (receipt) completeTaskAttempt(deps, task, receipt, outcome, system);
      else {
        let paused = false;
        try { paused = deps.taskRepo.getById(task.id)?.status === 'needs_human_check'; } catch {}
        if (!attempt.signal?.aborted && paused) {
          deps.eventBus.emit('task.updated', {
            taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check', summary: '无法保存任务结果，请核实后再继续',
          });
        }
        deps.systemRuns.reject(task.id, 'Task result unavailable');
      }
    }
  } finally {
    try {
      if (!deps.isDisposed()) deps.gate.cancelForTask(task.id);
      deps.maintenance.offloadArtifact(
        task.id,
        'trace.json',
        JSON.stringify({ taskId: task.id, attemptId: attempt.attemptId, durationMs: Date.now() - startedAt, traceEvents }, null, 2),
      );
    } catch (err) {
      console.warn('[kith] Failed to store task trace:', task.id, errorMessage(err));
    } finally {
      deps.onCleanup(attempt);
    }
  }
}

function completeTaskAttempt(
  deps: RunDriverDeps,
  task: TaskRecord,
  receipt: TaskReceipt,
  outcome: TaskOutcome,
  system?: SystemSandboxRun,
): void {
  deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: receipt.status, summary: receipt.summary });
  if (system) {
    if (outcome.sandboxResult) system.resolve(outcome.sandboxResult);
    else system.reject(new Error(receipt.summary));
    return;
  }
  if (task.kind === 'system-sandbox') return;
  deps.eventBus.emit('task.completed', { receipt, rawOutput: outcome.rawOutput });
  settleTrialLessons(deps.memory, task, receipt, outcome, (msg) =>
    console.warn('[kith] Failed to settle trial lesson:', errorMessage(msg)));
}
