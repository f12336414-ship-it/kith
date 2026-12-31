import { SystemSandbox } from './system-sandbox.js';
import type { ApprovalRepo, ExternalActionRepo, NotifierPort, ProjectMemoryPort, SandboxExecRequest, SandboxExecResult, SandboxPort, SchedulerControlRepo, SchedulerControlState, TaskRepo, TaskCancellation, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import type { PlatformStep, TaskHumanCheckReason, TaskRecord } from '../../contracts/types.js';
import { TaskTransitionError, type TaskAttemptRecord } from '../../contracts/task-lifecycle.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { ResourceLockManager } from './resource-lock.js';
import type { PermissionServices } from '../permissions/permission-session.js';
import { TaskApprovalGate } from '../permissions/task-approval-gate.js';
import type { WorkerServices } from './task-executors.js';
import { TaskLifecycleService } from './task-lifecycle-service.js';
import { taskResources } from './task-resources.js';
import type { WorkerQueueReason } from './worker-assignment.js';
import type { WorkerRepo } from '../../contracts/worker-types.js';
import {
  DEFAULT_MAX_PAUSED_SESSIONS,
  handleColdApprovalResolution,
  runUnifiedAdmissionTick,
  type AdmissionRunEntry,
} from './task-admission.js';
import { driveTaskAttempt, type RunDriverAttempt } from './task-run-driver.js';

interface TaskLaneDeps extends WorkerServices {
  admission?: (task: TaskRecord, active: Iterable<{ task: TaskRecord; phase?: 'running' | 'paused_approval' | 'resuming_approval' }>) => 'ready' | 'wait' | 'review';
  taskRepo: TaskRepo; lifecycle?: TaskLifecycleService; workerProfiles?: Pick<WorkerRepo, 'list'>;
  approvalRepo: ApprovalRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listByTask'>;
  scheduleRepo?: Pick<WorkstreamScheduleRepo, 'getCircuit'>;
  schedulerControl?: SchedulerControlRepo;
  locks: ResourceLockManager;
  sandbox: SandboxPort;
  memory: Pick<ProjectMemoryPort, 'listLessons' | 'upsertLesson' | 'readCore' | 'recordLessonFeedback' | 'getLessonById'>;
  notifier: NotifierPort;
  approvalGate?: TaskApprovalGate;
  permissionServices?: PermissionServices;
  maxPausedSessions?: number;
  resolveSiteCredentialEnv?: (sites: readonly import('../../contracts/site-credential-types.js').TaskCredentialSiteId[]) => Record<string, string>;
  onResume?: () => void;
}

interface RunningTask extends RunDriverAttempt, AdmissionRunEntry {
  completion?: Promise<void>;
}

const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);
const errorMessage = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));

export class TaskLaneManager {
  private readonly running = new Map<string, RunningTask>();
  private readonly workerWaiting = new Map<string, WorkerQueueReason>();
  private readonly lifecycle: TaskLifecycleService;
  private readonly systemRuns: SystemSandbox;
  private readonly gate: TaskApprovalGate;
  private readonly maxPausedSessions: number;
  private readonly unsubs: Array<() => void>;
  private readonly heartbeat: NodeJS.Timeout;
  private queueRetry?: NodeJS.Timeout;
  private stopping = false;
  private kicking = false;
  private disposed = false;

  constructor(private readonly deps: TaskLaneDeps) {
    this.lifecycle = deps.lifecycle ?? new TaskLifecycleService(deps.taskRepo);
    this.maxPausedSessions = Math.max(1, Math.trunc(deps.maxPausedSessions ?? DEFAULT_MAX_PAUSED_SESSIONS));
    this.systemRuns = new SystemSandbox(deps.taskRepo, () => this.kick(), id => this.cancelTask(id), () => this.controlState().stopGeneration);
    this.gate = deps.approvalGate ?? new TaskApprovalGate(deps.taskRepo, deps.approvalRepo, deps.locks, deps.notifier, deps.eventBus, deps.workspaceDir, deps.canonicalizePath, deps.permissionServices, this.lifecycle);
    this.gate.bindActiveTaskLookup((taskId) => this.running.get(taskId));
    this.gate.bindSchedulerControl?.(() => this.controlState(), () => this.stopping || this.disposed);
    this.gate.bindAdmissionHooks?.({
      onPause: (taskId) => { const e = this.running.get(taskId); if (e) e.phase = 'paused_approval'; },
      requestResume: (taskId, attemptId, signal) => this.requestApprovalResume(taskId, attemptId, signal),
      onColdResolved: (approval, decision) => handleColdApprovalResolution(approval, decision, {
        taskRepo: this.deps.taskRepo, lifecycle: this.lifecycle, approvalRepo: this.deps.approvalRepo, actionRepo: this.deps.actionRepo,
        gate: this.gate, eventBus: this.deps.eventBus, ctrlGen: this.controlState().stopGeneration,
        isHalted: () => this.isStopped() || this.disposed, kick: () => this.kick(),
      }),
    });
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
    this.kicking = true;
    clearTimeout(this.queueRetry);
    this.queueRetry = undefined;
    try {
      const { blockedKeys, retryMs } = runUnifiedAdmissionTick(this.running, this.workerWaiting, {
        taskRepo: this.deps.taskRepo, lifecycle: this.lifecycle, locks: this.deps.locks, gate: this.gate,
        eventBus: this.deps.eventBus, externalMcps: this.deps.externalMcps, workerProfiles: this.deps.workerProfiles,
        actionRepo: this.deps.actionRepo, approvalRepo: this.deps.approvalRepo, admission: this.deps.admission,
        prepareDeps: this.deps, maxPausedSessions: this.maxPausedSessions, ctrlGen: this.controlState().stopGeneration,
        isHalted: () => this.isStopped() || this.disposed,
        cancelTask: (id) => { void this.cancelTask(id); },
        pauseReview: (task, summary) => this.pauseConnectionReview(task, summary),
        pauseReviewAttempt: (entry, reason, summary) => this.pauseAttemptForReview(entry, reason, summary),
        startClaimed: (task, claimed, keys, resources) => this.launchClaimedAttempt(task, claimed, keys, resources),
      });
      const wait = Math.min(retryMs, this.deps.locks.retryDelayMs(blockedKeys));
      if (Number.isFinite(wait)) this.queueRetry = setTimeout(this.resumeQueue, wait).unref();
    } finally { this.kicking = false; }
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
    for (const attempt of this.running.values()) {
      attempt.acceptingTools = false;
      this.rejectResumeWaiter(attempt);
    }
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
  executingRunCount(): number { return [...this.running.values()].filter((r) => r.phase === 'running').length; }
  pausedSessionCount(): number { return [...this.running.values()].filter((r) => r.phase !== 'running').length; }
  activeTaskIds(): ReadonlySet<string> { return new Set(this.running.keys()); }
  workerWaitReason(id: string): WorkerQueueReason | undefined { return this.workerWaiting.get(id); }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.queueRetry);
    for (const unsub of this.unsubs) unsub();
    this.gate.detachForShutdown();
    for (const attempt of this.running.values()) this.rejectResumeWaiter(attempt);
    for (const taskId of new Set([...this.running.keys(), ...this.systemRuns.keys()])) this.stopAttempt(taskId, 'Service stopping', true);
    await Promise.allSettled([...this.running.values()].map((attempt) => attempt.completion));
  }

  private rejectResumeWaiter(attempt: RunningTask): void {
    const waiter = attempt.resumeWaiter;
    attempt.resumeWaiter = undefined;
    waiter?.(false);
  }

  private launchClaimedAttempt(task: TaskRecord, claimed: TaskAttemptRecord, keys: string[], resources: ReturnType<typeof taskResources>): RunningTask {
    const controller = new AbortController();
    const attempt: RunningTask = {
      task, attemptId: claimed.id, phase: 'running', servers: resources.servers,
      desktopServers: resources.desktopServers, managedBrowser: resources.managedBrowser,
      trustedBrowserServers: resources.trustedBrowserServers, resourceKeys: keys,
      controller, signal: controller.signal, acceptingTools: true,
      allowedWriteRoots: task.capabilityCeiling?.allowedWriteRoots ?? [this.deps.workspaceDir],
      traceEvents: [{ step: 'start', at: new Date().toISOString(), attemptId: claimed.id, resourceKeys: keys }],
      onLocksReleased: () => this.kick(),
    };
    this.running.set(task.id, attempt);
    attempt.completion = Promise.resolve()
      .then(() => driveTaskAttempt({
        ...this.deps, lifecycle: this.lifecycle, gate: this.gate, systemRuns: this.systemRuns,
        isDisposed: () => this.disposed, cancelTask: (id, caller) => this.cancelTask(id, caller),
        onCleanup: (finished) => {
          if (this.running.get(task.id) !== finished) return;
          this.running.delete(task.id);
          try { this.deps.locks.releaseAll(task.id); } finally { if (!this.disposed) this.kick(); }
        },
      }, attempt))
      .catch((err) => {
        this.systemRuns.reject(task.id, errorMessage(err));
        console.error('[kith] Task execution could not be finalized:', task.id, errorMessage(err));
      });
    this.deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'running', summary: 'Started worker execution.' });
    return attempt;
  }

  private requestApprovalResume(taskId: string, attemptId: string, signal?: AbortSignal): Promise<boolean> {
    const entry = this.running.get(taskId);
    if (!entry || entry.attemptId !== attemptId || this.disposed || this.isStopped() || !entry.acceptingTools || signal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (admitted: boolean) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        if (entry.resumeWaiter === finish) entry.resumeWaiter = undefined;
        resolve(admitted);
      };
      const onAbort = () => finish(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.phase = 'resuming_approval';
      entry.resumeRequestedAt = Date.now();
      entry.resumeWaiter = finish;
      queueMicrotask(this.resumeQueue);
    });
  }

  private stopAttempt(taskId: string, reason: string, isShutdown = false): void {
    const attempt = this.running.get(taskId);
    if (!attempt) {
      this.systemRuns.reject(taskId, reason);
      this.deps.locks.releaseAll(taskId);
      if (!isShutdown) this.gate.cancelForTask(taskId);
      return;
    }
    attempt.acceptingTools = false;
    this.rejectResumeWaiter(attempt);
    attempt.controller.abort(new Error(reason));
    this.deps.capabilityServer.releaseTaskToken?.(taskId, attempt.attemptId);
    if (!isShutdown) this.gate.cancelForTask(taskId);
  }

  private readonly resumeQueue = (): void => {
    try { this.kick(); } catch (err) { console.error('[kith] Could not resume task queue:', errorMessage(err)); }
  };

  private pauseConnectionReview(task: TaskRecord, summary: string): void {
    try {
      const res = this.lifecycle.pauseForReview(task.id, 'model_review');
      if (res.changed) this.deps.eventBus.emit('task.updated', { taskId: task.id, scopeId: task.scopeId, status: 'needs_human_check', summary });
    } catch (err) { if (!(err instanceof TaskTransitionError)) throw err; }
  }

  private pauseAttemptForReview(entry: AdmissionRunEntry, reason: TaskHumanCheckReason, summary: string): void {
    const running = this.running.get(entry.task.id);
    if (running) running.acceptingTools = false;
    try {
      const res = this.lifecycle.pauseForReview(entry.task.id, reason, { attemptId: entry.attemptId });
      if (res.changed) this.deps.eventBus.emit('task.updated', { taskId: entry.task.id, scopeId: entry.task.scopeId, status: 'needs_human_check', summary });
    } catch (err) { if (!(err instanceof TaskTransitionError)) throw err; }
    this.deps.locks.releaseAll(entry.task.id);
    this.deps.capabilityServer.releaseTaskToken?.(entry.task.id, entry.attemptId);
    this.gate.cancelForTask(entry.task.id);
    running?.controller.abort(new Error(summary));
  }
}
