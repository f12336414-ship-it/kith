import { randomUUID } from 'node:crypto';
import type { ApprovalRepo, NotifierPort, ProjectMemoryPort, SandboxExecRequest, SandboxExecResult, SandboxPort, TaskRepo, TaskCancellation } from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { TaskQueueProfile, PlatformStep, TaskReceipt, TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';
import { ResourceLockManager } from './resource-lock.js';
import { TaskApprovalGate, type ActiveTaskContext } from './task-approval-gate.js';
import { executeSandboxTask, executeWorkerTask, type WorkerServices, type TaskOutcome } from './task-executors.js';
import { prepareTask } from './workstream-context.js';

interface TaskLaneDeps extends WorkerServices {
  admission?: (task: TaskRecord, active: Iterable<{ task: TaskRecord }>) => 'ready' | 'wait' | 'review';
  taskRepo: TaskRepo;
  approvalRepo: ApprovalRepo;
  locks: ResourceLockManager;
  sandbox: SandboxPort;
  memory: Pick<ProjectMemoryPort, 'listLessons' | 'upsertLesson' | 'readCore'>;
  notifier: NotifierPort;
  approvalGate?: TaskApprovalGate;
}
interface RunningTask extends ActiveTaskContext {
  controller: AbortController;
  completion?: Promise<void>;
  acceptingTools: boolean;
}
interface SystemSandboxRun {
  request: SandboxExecRequest;
  resolve: (result: SandboxExecResult) => void;
  reject: (error: Error) => void;
}
const PROFILE_LIMITS: Record<TaskQueueProfile, number> = { fast: 4, workspace: 2, heavy: 1 };
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);
const errorMessage = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));

export class TaskLaneManager {
  private readonly running = new Map<string, RunningTask>();
  private readonly systemRuns = new Map<string, SystemSandboxRun>();
  private readonly gate: TaskApprovalGate;
  private readonly unsubs: Array<() => void>;
  private readonly heartbeat: NodeJS.Timeout;
  private queueRetry?: NodeJS.Timeout;
  private pauseCount = 0;
  private kicking = false;
  private disposed = false;
  constructor(private readonly deps: TaskLaneDeps) {
    this.gate = deps.approvalGate ??
      new TaskApprovalGate(deps.taskRepo, deps.approvalRepo, deps.locks, deps.notifier, deps.eventBus, deps.workspaceDir, deps.canonicalizePath);
    this.gate.bindActiveTaskLookup((taskId) => this.running.get(taskId));
    this.unsubs = [
      deps.eventBus.on('task.created', (ev) => { if (!ev.deduplicated) this.kick(); }),
      deps.eventBus.on('memory.updated', ev => {
        if (ev.target === 'project' || ev.target === 'restore') queueMicrotask(this.resumeQueue);
      }),
      deps.eventBus.on('task.cancelled', ({ taskId }) => this.stopAttempt(taskId, 'Task cancelled')),
    ];
    this.heartbeat = setInterval(() => {
      try {
        deps.locks.renewHeld();
      } catch (err) {
        console.warn('[kith] Failed to renew task locks:', errorMessage(err));
      }
    }, deps.locks.renewalIntervalMs).unref();
  }
  reportPlatform(taskId: string, step: PlatformStep): void {
    const attempt = this.running.get(taskId);
    if (!attempt?.acceptingTools || !attempt.platforms) throw new Error('No active workstream task');
    attempt.platforms.report(step);
  }

  getApprovalGate(): TaskApprovalGate { return this.gate; }
  kick(): void {
    if (this.kicking || this.disposed || this.pauseCount) return;
    this.kicking = true;

    clearTimeout(this.queueRetry);
    this.queueRetry = undefined;
    const blockedKeys = new Set<string>();
    let retryMs = Infinity;
    try {
      const queued = this.deps.taskRepo.listActive().filter((t) => t.status === 'queued').reverse();
      const counts: Record<TaskQueueProfile, number> = { fast: 0, workspace: 0, heavy: 0 };
      for (const { task } of this.running.values()) counts[task.queueProfile] += 1;
      for (const queuedTask of queued) {
        if (this.pauseCount || this.disposed) break;
        if (this.running.has(queuedTask.id) || counts[queuedTask.queueProfile] >= PROFILE_LIMITS[queuedTask.queueProfile]) continue;
        let task;
        try {
          task = prepareTask(queuedTask, this.deps);
        } catch (err) {
          console.warn('[kith] Task context unavailable:', queuedTask.id, errorMessage(err));
          retryMs = 15_000;
          continue;
        }
        if (task === 'defer') continue;
        if (task === 'cancel') {
          void this.cancelTask(queuedTask.id);
          continue;
        }
        const decision = this.deps.admission?.(task, this.running.values());
        if (decision === 'wait') continue;
        if (decision === 'review') {
          this.deps.taskRepo.updateStatus(task.id, 'needs_human_check');
          this.deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check',
            summary: '原模型或凭据版本不可用，请核对任务后再继续' });
          continue;
        }
        const keys = task.resourceKeys?.length ? task.resourceKeys : task.queueProfile === 'heavy' ? ['gpu:default'] : [];
        const locked = this.deps.locks.acquire(task.id, keys);
        if (!locked.acquired) {
          if (locked.blockedBy) blockedKeys.add(locked.blockedBy.resourceKey);
          continue;
        }
        try {
          if (!this.deps.taskRepo.claim(task)) {
            this.deps.locks.releaseAll(task.id);
            continue;
          }
        } catch (err) {
          this.deps.locks.releaseAll(task.id);
          throw err;
        }
        const controller = new AbortController();
        const attempt: RunningTask = {
          task, resourceKeys: keys, controller, signal: controller.signal, acceptingTools: true,
          traceEvents: [{ step: 'start', at: new Date().toISOString(), resourceKeys: keys }],
          allowedWriteRoots: [this.deps.workspaceDir],
          onLocksReleased: () => this.kick(),
        };
        this.running.set(task.id, attempt);
        counts[task.queueProfile] += 1;
        attempt.completion = Promise.resolve().then(() => this.runTask(attempt)).catch((err) => {
          this.rejectSystemRun(task.id, errorMessage(err));
          console.error('[kith] Task execution could not be finalized:', task.id, errorMessage(err));
        });
        this.deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'running', summary: 'Started worker execution.' });
      }
      const wait = Math.min(retryMs, this.deps.locks.retryDelayMs(blockedKeys));
      if (Number.isFinite(wait)) this.queueRetry = setTimeout(this.resumeQueue, wait).unref();
    } finally {
      this.kicking = false;
    }
  }
  async runSystemSandbox(req: SandboxExecRequest, source: 'doctor' | 'monitor'): Promise<SandboxExecResult> {
    if (this.disposed || this.pauseCount) throw new Error('Task lane is stopping.');
    req.signal?.throwIfAborted();
    const id = 'system_' + randomUUID();
    const now = new Date().toISOString();
    const task: TaskRecord = {
      id, kind: 'system-sandbox', title: source === 'doctor' ? 'Sandbox health check' : 'Workstream monitor',
      status: 'queued', queueProfile: 'workspace', sideEffect: true, payloadJson: '{}',
      resourceKeys: ['system:sandbox'], idempotencyKey: id, createdAt: now, updatedAt: now,
    };
    const onAbort = () => { void this.cancelTask(id).catch(() => undefined); };
    try {
      return await new Promise<SandboxExecResult>((resolve, reject) => {
        this.deps.taskRepo.create(task);
        this.systemRuns.set(id, { request: req, resolve, reject });
        req.signal?.addEventListener('abort', onAbort, { once: true });
        this.kick();
      });
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
      this.systemRuns.delete(id);
    }
  }
  async resolveApproval(approvalId: string, decision: 'approved' | 'denied', reason?: string): Promise<ApprovalRecord | null> {
    return this.gate.resolve(approvalId, decision, reason);
  }
  async cancelTask(taskId: string, caller?: string): Promise<TaskCancellation> {
    const task = this.deps.taskRepo.getById(taskId);
    const attempt = this.running.get(taskId);
    const self = Boolean(attempt && caller === taskId);
    if (!task || TERMINAL_STATUSES.has(task.status)) {
      if (!self) await attempt?.completion;
      return { cancelled: false, task, cleanupPending: self };
    }
    this.deps.taskRepo.updateStatus(taskId, 'cancelled');
    this.deps.eventBus.emit('task.cancelled', { taskId });
    this.deps.eventBus.emit('task.updated', { taskId, scopeId: task.scopeId, status: 'cancelled', summary: 'Cancelled.' });
    if (!self) await attempt?.completion;
    this.kick();
    return { cancelled: true, task: this.deps.taskRepo.getById(taskId), cleanupPending: self };
  }
  async emergencyStopAll(): Promise<number> {
    this.pauseCount += 1;
    clearTimeout(this.queueRetry);
    this.queueRetry = undefined;
    try {
      this.deps.eventBus.emit('system.emergency_stop', { reason: 'User stopped all tasks.' });
      const ids = new Set([...this.running.keys(), ...this.deps.taskRepo.listActive().filter((t) => t.status !== 'needs_human_check').map((task) => task.id)]);
      const results = await Promise.allSettled([...ids].map((id) => this.cancelTask(id)));
      return results.filter((r) => r.status === 'fulfilled' && r.value.cancelled).length;
    } finally {
      this.pauseCount -= 1;
      this.kick();
    }
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.queueRetry);
    for (const unsub of this.unsubs) unsub();
    for (const taskId of new Set([...this.running.keys(), ...this.systemRuns.keys()])) this.stopAttempt(taskId, 'Service stopping');
    this.gate.dispose();
    await Promise.allSettled([...this.running.values()].map((attempt) => attempt.completion));
  }
  private stopAttempt(taskId: string, reason: string): void {
    const attempt = this.running.get(taskId);
    if (!attempt) {
      this.rejectSystemRun(taskId, reason);
      return;
    }
    attempt.acceptingTools = false;
    attempt.controller.abort(new Error(reason));
    this.deps.capabilityServer.releaseTaskToken?.(taskId);
    this.gate.cancelForTask(taskId);
  }
  private rejectSystemRun(taskId: string, reason: string): void {
    this.systemRuns.get(taskId)?.reject(new Error(reason));
  }
  private readonly resumeQueue = (): void => {
    try {
      this.kick();
    } catch (err) {
      console.error('[kith] Could not resume task queue:', errorMessage(err));
    }
  };
  private async runTask(attempt: RunningTask): Promise<void> {
    const { task, traceEvents } = attempt;
    const system = this.systemRuns.get(task.id);
    const startedAt = Date.now();
    try {
      let outcome: TaskOutcome;
      try {
        attempt.controller.signal.throwIfAborted();
        const payload = JSON.parse(task.payloadJson) as Record<string, unknown>;
        const deps = { ...this.deps, gate: this.gate };
        if (task.kind === 'system-sandbox' && !system) throw new Error('System sandbox request did not survive restart.');
        outcome = system || typeof payload.sandboxCommand === 'string'
          ? await executeSandboxTask(deps, attempt, payload, system?.request)
          : await executeWorkerTask(deps, attempt, payload);
      } catch (err) {
        outcome = { ok: false, summary: errorMessage(err) };
        traceEvents.push({ step: 'error', error: outcome.summary });
      }
      attempt.acceptingTools = false;
      this.deps.capabilityServer.releaseTaskToken?.(task.id);
      this.gate.cancelForTask(task.id);
      await this.gate.waitForTaskTools(task.id);
      if (this.disposed || this.deps.taskRepo.getById(task.id)?.status === 'cancelled') {
        this.rejectSystemRun(task.id, 'Task cancelled');
      } else if (outcome.cancelled) await this.cancelTask(task.id, task.id);
      else this.complete(task, outcome, system);
    } finally {
      try {
        this.gate.cancelForTask(task.id);
        this.deps.maintenance.offloadArtifact(
          task.id, 'trace.json', JSON.stringify({ taskId: task.id, durationMs: Date.now() - startedAt, traceEvents }, null, 2)
        );
      } catch (err) {
        console.warn('[kith] Failed to store task trace:', task.id, errorMessage(err));
      } finally {
        this.running.delete(task.id);
        try {
          this.deps.locks.releaseAll(task.id);
        } finally {
          this.kick();
        }
      }
    }
  }
  private complete(task: TaskRecord, outcome: TaskOutcome, system?: SystemSandboxRun): void {
    const receipt: TaskReceipt = {
      taskId: task.id, scopeId: task.scopeId, status: outcome.ok ? 'done' : 'failed',
      platformIssues: outcome.platformIssues, execution: outcome.execution,
      summary: redactSecrets(outcome.summary).slice(0, 600), artifactPath: outcome.artifactPath, finishedAt: new Date().toISOString(),
    };
    if (task.kind !== 'system-sandbox') this.deps.taskRepo.finish(receipt, outcome.rawOutput);
    else this.deps.taskRepo.updateStatus(task.id, receipt.status, JSON.stringify(receipt));
    this.deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: receipt.status, summary: receipt.summary });
    if (system) {
      if (outcome.sandboxResult) system.resolve(outcome.sandboxResult);
      else system.reject(new Error(receipt.summary));
      return;
    }
    if (task.kind === 'system-sandbox') return;
    this.deps.eventBus.emit('task.completed', { receipt, rawOutput: outcome.rawOutput });
    if (outcome.ok) return;
    try {
      this.deps.memory.upsertLesson({
        scope: 'task:' + task.kind, summary: 'Failure in ' + task.kind + ': ' + task.title.slice(0, 60),
        detail: receipt.summary, sourceTaskId: task.id,
      });
    } catch (err) {
      console.warn('[kith] Failed to store task lesson:', task.id, errorMessage(err));
    }
  }
}
