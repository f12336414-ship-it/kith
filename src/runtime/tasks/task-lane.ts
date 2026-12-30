import { McpNamespaceError } from '../../contracts/mcp-names.js';
import { SystemSandbox, type SystemSandboxRun } from './system-sandbox.js';
import type { ApprovalRepo, ExternalActionRepo, NotifierPort, ProjectMemoryPort, SandboxExecRequest, SandboxExecResult, SandboxPort, SchedulerControlRepo, SchedulerControlState, TaskRepo, TaskCancellation, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import type { TaskQueueProfile, PlatformStep, TaskReceipt, TaskRecord } from '../../contracts/types.js';
import { TaskTransitionError } from '../../contracts/task-lifecycle.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { ResourceLockManager } from './resource-lock.js';
import type { PermissionServices } from '../permissions/permission-session.js';
import { TaskApprovalGate, type ActiveTaskContext } from '../permissions/task-approval-gate.js';
import { executeSandboxTask } from './sandbox-executor.js';
import { executeWorkerTask, type WorkerServices, type TaskOutcome } from './task-executors.js';
import { persistOutcome, settleTrialLessons } from './task-finalization.js';
import { TaskLifecycleService } from './task-lifecycle-service.js';
import { taskResources } from './task-resources.js';
import { prepareTask } from '../workstreams/workstream-context.js';
import { resolveApprovedTaskCredentialEnv } from './task-site-credentials.js';
import { claimExecution, type WorkerQueueReason } from './worker-assignment.js';
import type { WorkerRepo } from '../../contracts/worker-types.js';
interface TaskLaneDeps extends WorkerServices {
  admission?: (task: TaskRecord, active: Iterable<{ task: TaskRecord }>) => 'ready' | 'wait' | 'review';
  taskRepo: TaskRepo; lifecycle?: TaskLifecycleService; workerProfiles?: Pick<WorkerRepo, 'list'>;
  approvalRepo: ApprovalRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
  scheduleRepo?: Pick<WorkstreamScheduleRepo, 'getCircuit'>;
  schedulerControl?: SchedulerControlRepo;
  locks: ResourceLockManager;
  sandbox: SandboxPort;
  memory: Pick<ProjectMemoryPort, 'listLessons' | 'upsertLesson' | 'readCore' | 'recordLessonFeedback' | 'getLessonById'>;
  notifier: NotifierPort;
  approvalGate?: TaskApprovalGate;
  permissionServices?: PermissionServices;
  resolveSiteCredentialEnv?: (sites: readonly import('../../contracts/site-credential-types.js').TaskCredentialSiteId[]) => Record<string, string>;
  onResume?: () => void;
}
interface RunningTask extends ActiveTaskContext {
  attemptId: string;
  controller: AbortController;
  servers: ReturnType<typeof taskResources>['servers'];
  desktopServers?: string[];
  managedBrowser?: ReturnType<typeof taskResources>['managedBrowser'];
  completion?: Promise<void>;
  acceptingTools: boolean;
}
const PROFILE_LIMITS: Record<TaskQueueProfile, number> = { fast: 4, workspace: 2, heavy: 1 };
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);
const errorMessage = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));
export class TaskLaneManager {
  private readonly running = new Map<string, RunningTask>();
  private readonly workerWaiting = new Map<string, WorkerQueueReason>();
  private readonly lifecycle: TaskLifecycleService;
  private readonly systemRuns: SystemSandbox;
  private readonly gate: TaskApprovalGate;
  private readonly unsubs: Array<() => void>;
  private readonly heartbeat: NodeJS.Timeout;
  private queueRetry?: NodeJS.Timeout;
  private stopping = false; private kicking = false; private disposed = false;
  constructor(private readonly deps: TaskLaneDeps) {
    this.lifecycle = deps.lifecycle ?? new TaskLifecycleService(deps.taskRepo);
    this.systemRuns = new SystemSandbox(deps.taskRepo, () => this.kick(), id => this.cancelTask(id), () => this.controlState().stopGeneration);
    this.gate = deps.approvalGate ??
      new TaskApprovalGate(deps.taskRepo, deps.approvalRepo, deps.locks, deps.notifier, deps.eventBus, deps.workspaceDir, deps.canonicalizePath, deps.permissionServices, this.lifecycle);
    this.gate.bindActiveTaskLookup((taskId) => this.running.get(taskId));
    this.gate.bindSchedulerControl?.(() => this.controlState(), () => this.stopping || this.disposed);
    this.stopping = this.isStopped();
    this.unsubs = [
      deps.eventBus.on('task.created', (ev) => { if (!ev.deduplicated) this.kick(); }),
      deps.eventBus.on('memory.updated', ev => { if (ev.target === 'project' || ev.target === 'restore') queueMicrotask(this.resumeQueue); }),
      deps.eventBus.on('task.cancelled', ({ taskId }) => this.stopAttempt(taskId, 'Task cancelled')),
    ];
    this.heartbeat = setInterval(() => {
      try { deps.locks.renewHeld(); } catch (err) { console.warn('[kith] Failed to renew task locks:', errorMessage(err)); }
    }, deps.locks.renewalIntervalMs).unref();
  }
  reportPlatform(taskId: string, step: PlatformStep, attemptId?: string): void {
    const attempt = this.running.get(taskId);
    if (!attempt?.acceptingTools || !attempt.platforms || this.isStopped()) throw new Error('No active workstream task');
    if (attemptId && attempt.attemptId !== attemptId) throw new Error('Stale task attempt');
    attempt.platforms.report(step);
  }
  controlState(): SchedulerControlState {
    if (this.deps.schedulerControl) return this.deps.schedulerControl.getControlState();
    return { state: this.stopping ? 'stopped' : 'running', stopGeneration: 0, updatedAt: new Date().toISOString() };
  }
  isStopped(): boolean { return this.stopping || this.deps.schedulerControl?.getControlState().state === 'stopped'; }
  getApprovalGate(): TaskApprovalGate { return this.gate; }
  kick(): void {
    if (this.kicking || this.disposed || this.isStopped()) return;
    this.kicking = true; const ctrlGen = this.controlState().stopGeneration;
    clearTimeout(this.queueRetry);
    this.queueRetry = undefined;
    const blockedKeys = new Set<string>();
    let retryMs = Infinity;
    try {
      const queued = this.deps.taskRepo.listActive().filter((t) => t.status === 'queued').reverse();
      this.workerWaiting.clear();
      const counts: Record<TaskQueueProfile, number> = { fast: 0, workspace: 0, heavy: 0 };
      for (const { task } of this.running.values()) counts[task.queueProfile] += 1;
      for (const queuedTask of queued) {
        if (this.isStopped() || this.disposed) break;
        if (this.running.has(queuedTask.id) || counts[queuedTask.queueProfile] >= PROFILE_LIMITS[queuedTask.queueProfile]) continue;
        if ((queuedTask.stopGeneration ?? 0) !== ctrlGen) continue;
        let task;
        try { task = prepareTask(queuedTask, this.deps); }
        catch (err) {
          console.warn('[kith] Task context unavailable:', queuedTask.id, errorMessage(err));
          retryMs = 15_000; continue;
        }
        if (task === 'defer') continue;
        if (task === 'cancel') { void this.cancelTask(queuedTask.id); continue; }
        if (!this.gate.isTaskPlanActive(task)) { void this.cancelTask(task.id); continue; }
        const decision = this.deps.admission?.(task, this.running.values());
        if (decision === 'wait') continue;
        if (decision === 'review') { this.pauseConnectionReview(task, '原模型或凭据版本不可用，请核对任务后再继续'); continue; }
        let resources;
        try { resources = taskResources(task, this.deps.externalMcps); }
        catch (error) {
          if (error instanceof McpNamespaceError) this.pauseConnectionReview(task, 'MCP 配置冲突，请修正后手动重跑：' + error.message);
          else { console.warn('[kith] MCP configuration unavailable', task.id); retryMs = 15_000; }
          continue;
        }
        const claim = claimExecution(task, resources.keys, this.running.values(), { ...this.deps, lifecycle: this.lifecycle });
        if (!('task' in claim)) {
          if (claim.blockedKey) blockedKeys.add(claim.blockedKey);
          if (claim.reason) this.workerWaiting.set(task.id, claim.reason);
          if (claim.retry) retryMs = Math.min(retryMs, 250);
          continue;
        }
        const { keys, attempt: claimed } = claim, { servers } = resources;
        task = claim.task;
        const controller = new AbortController();
        const attempt: RunningTask = {
          task, attemptId: claimed.id, servers, desktopServers: resources.desktopServers, managedBrowser: resources.managedBrowser, trustedBrowserServers: resources.trustedBrowserServers, resourceKeys: keys, controller, signal: controller.signal, acceptingTools: true,
          allowedWriteRoots: task.capabilityCeiling?.allowedWriteRoots ?? [this.deps.workspaceDir],
          traceEvents: [{ step: 'start', at: new Date().toISOString(), attemptId: claimed.id, resourceKeys: keys }],
          onLocksReleased: () => this.kick(),
        };
        this.running.set(task.id, attempt);
        counts[task.queueProfile] += 1;
        attempt.completion = Promise.resolve().then(() => this.runTask(attempt)).catch((err) => {
          this.systemRuns.reject(task.id, errorMessage(err));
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
    if (this.disposed || this.isStopped()) throw new Error('Task lane is stopped.');
    return this.systemRuns.run(req, source);
  }
  async resolveApproval(approvalId: string, decision: 'approved' | 'denied', reason?: string): Promise<ApprovalRecord | null> {
    if (decision === 'approved' && this.isStopped()) throw new Error('系统处于急停状态，旧审批不可放行；请先恢复自动运行。');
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
    const res = this.lifecycle.cancel(taskId, { reason: 'Task cancelled', ignoreTerminal: true });
    if (!res.changed) {
      if (!self) await attempt?.completion;
      return { cancelled: false, task: res.task, cleanupPending: self };
    }
    this.deps.eventBus.emit('task.cancelled', { taskId });
    this.deps.eventBus.emit('task.updated', { taskId, scopeId: task.scopeId, status: 'cancelled', summary: 'Cancelled.' });
    if (!self) await attempt?.completion;
    if (!this.isStopped()) this.kick();
    return { cancelled: true, task: res.task, cleanupPending: self };
  }
  async emergencyStopAll(actor = 'user', reason = 'User stopped all tasks.'): Promise<number> {
    this.stopping = true;
    clearTimeout(this.queueRetry);
    this.queueRetry = undefined;
    for (const attempt of this.running.values()) attempt.acceptingTools = false;
    const persisted = this.deps.schedulerControl?.stopAll(actor, reason);
    const stopGen = persisted?.stopGeneration ?? 0;
    this.deps.eventBus.emit('system.emergency_stop', { reason, stopGeneration: stopGen });
    const activeIds = new Set([...this.running.keys(), ...this.deps.taskRepo.listActive().filter((t) => t.status !== 'needs_human_check').map((task) => task.id)]);
    const results = await Promise.allSettled([...activeIds].map((id) => this.cancelTask(id)));
    return results.filter((r) => r.status === 'fulfilled' && r.value.cancelled).length;
  }
  resumeAll(actor = 'user'): SchedulerControlState {
    const state = this.deps.schedulerControl?.resumeAll(actor) ?? { state: 'running', stopGeneration: 0, actor, updatedAt: new Date().toISOString() };
    this.stopping = false;
    this.deps.onResume?.();
    this.kick();
    return state;
  }
  activeRunCount(): number { return this.running.size; }
  activeTaskIds(): ReadonlySet<string> { return new Set(this.running.keys()); }
  workerWaitReason(id: string): WorkerQueueReason | undefined { return this.workerWaiting.get(id); }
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
      this.systemRuns.reject(taskId, reason);
      this.deps.locks.releaseAll(taskId);
      return;
    }
    attempt.acceptingTools = false;
    attempt.controller.abort(new Error(reason));
    this.deps.capabilityServer.releaseTaskToken?.(taskId, attempt.attemptId);
    this.gate.cancelForTask(taskId);
  }
  private readonly resumeQueue = (): void => {
    try { this.kick(); } catch (err) { console.error('[kith] Could not resume task queue:', errorMessage(err)); }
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
        const deps = { ...this.deps, lifecycle: this.lifecycle, gate: this.gate };
        if (attempt.desktopServers?.length && !await this.gate.approveDesktop(attempt, attempt.desktopServers)) {
          throw new Error('桌面控制未获批准，未启动桌面 MCP。');
        }
        const taskExtraEnv = await resolveApprovedTaskCredentialEnv(task, payload, (sites) => this.gate.approveSiteCredentials(attempt, sites), this.deps.resolveSiteCredentialEnv);
        if (task.kind === 'system-sandbox' && !system) throw new Error('System sandbox request did not survive restart.');
        outcome = system || typeof payload.sandboxCommand === 'string'
          ? await executeSandboxTask(deps, attempt, payload, system?.request)
          : await executeWorkerTask(deps, attempt, payload, taskExtraEnv);
      } catch (err) {
        outcome = { ok: false, summary: errorMessage(err) };
        traceEvents.push({ step: 'error', error: outcome.summary });
      }
      attempt.acceptingTools = false;
      this.deps.capabilityServer.releaseTaskToken?.(task.id, attempt.attemptId);
      this.gate.cancelForTask(task.id);
      await this.gate.waitForTaskTools(task.id);
      if (this.disposed || (attempt.signal?.aborted && !outcome.cancelled)) {
        this.systemRuns.reject(task.id, 'Task cancelled');
      } else if (outcome.cancelled) await this.cancelTask(task.id, task.id);
      else {
        const receipt = await persistOutcome(this.lifecycle, task, attempt.attemptId, outcome, this.deps.notifier, attempt.controller.signal);
        if (receipt) this.complete(task, receipt, outcome, system);
        else {
          let paused = false;
          try { paused = this.deps.taskRepo.getById(task.id)?.status === 'needs_human_check'; } catch {}
          if (!attempt.signal?.aborted && paused) this.deps.eventBus.emit('task.updated', {
            taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check', summary: '无法保存任务结果，请核实后再继续',
          });
          this.systemRuns.reject(task.id, 'Task result unavailable');
        }
      }
    } finally {
      try {
        this.gate.cancelForTask(task.id);
        this.deps.maintenance.offloadArtifact(task.id, 'trace.json', JSON.stringify({ taskId: task.id, attemptId: attempt.attemptId, durationMs: Date.now() - startedAt, traceEvents }, null, 2));
      } catch (err) { console.warn('[kith] Failed to store task trace:', task.id, errorMessage(err)); }
      finally {
        if (this.running.get(task.id) === attempt) {
          this.running.delete(task.id);
          try { this.deps.locks.releaseAll(task.id); } finally { this.kick(); }
        }
      }
    }
  }
  private pauseConnectionReview(task: TaskRecord, summary: string): void {
    try {
      const res = this.lifecycle.pauseForReview(task.id, 'model_review');
      if (res.changed) this.deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check', summary });
    } catch (err) { if (!(err instanceof TaskTransitionError)) throw err; }
  }
  private complete(task: TaskRecord, receipt: TaskReceipt, outcome: TaskOutcome, system?: SystemSandboxRun): void {
    this.deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: receipt.status, summary: receipt.summary });
    if (system) {
      if (outcome.sandboxResult) system.resolve(outcome.sandboxResult);
      else system.reject(new Error(receipt.summary));
      return;
    }
    if (task.kind === 'system-sandbox') return;
    this.deps.eventBus.emit('task.completed', { receipt, rawOutput: outcome.rawOutput });
    settleTrialLessons(this.deps.memory, task, receipt, outcome, (msg) =>
      console.warn('[kith] Failed to settle trial lesson:', errorMessage(msg)));
  }
}
