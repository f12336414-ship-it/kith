import type { EventBusPort } from '../contracts/events.js';
import type {
  AgentEnginePort,
  AgentSessionHandle,
  ApprovalRepo,
  BillingRecorderPort,
  CapabilityServerPort,
  ExternalMcpPort,
  MaintenancePort,
  NotifierPort,
  ObservabilityPort,
  ProjectMemoryPort,
  SandboxPort,
  SkillLoaderPort,
  TaskRepo,
} from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { TaskQueueProfile, TaskReceipt, TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';
import { ResourceLockManager } from './resource-lock.js';
import { TaskApprovalGate } from './task-approval-gate.js';
import {
  executeSandboxTask,
  executeWorkerTask,
  type TaskExecutionHooks,
  type TaskExecutorDeps,
} from './task-executors.js';

export type { TaskExecutionHooks };

export interface TaskLaneDeps {
  workspaceDir: string;
  taskRepo: TaskRepo;
  approvalRepo: ApprovalRepo;
  locks: ResourceLockManager;
  engine: AgentEnginePort;
  sandbox: SandboxPort;
  capabilityServer: CapabilityServerPort;
  externalMcps: ExternalMcpPort;
  skills: SkillLoaderPort;
  memory: ProjectMemoryPort;
  billing: BillingRecorderPort;
  maintenance: MaintenancePort;
  notifier: NotifierPort;
  eventBus: EventBusPort;
  observability?: ObservabilityPort;
  approvalGate?: TaskApprovalGate;
  taskToolNames?: string[];
  extraAllowedCwdRoots?: string[];
  getLocalToolsSummary?: () => string;
  hooks?: TaskExecutionHooks;
}

interface RunningTaskEntry {
  profile: TaskQueueProfile;
  task: TaskRecord;
  resourceKeys: string[];
  traceEvents: Array<Record<string, unknown>>;
  allowedWriteRoots: string[];
  workstreamSandboxDir?: string;
  session?: AgentSessionHandle;
}

const PROFILE_LIMITS: Record<TaskQueueProfile, number> = { fast: 4, workspace: 2, heavy: 1 };
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled']);

export class TaskLaneManager {
  private readonly running = new Map<string, RunningTaskEntry>();
  private readonly gate: TaskApprovalGate;
  private readonly executorDeps: TaskExecutorDeps;
  private readonly unsubCreate: () => void;
  private readonly unsubCancel: () => void;
  private kicking = false;

  constructor(private readonly deps: TaskLaneDeps) {
    this.gate =
      deps.approvalGate ??
      new TaskApprovalGate(deps.taskRepo, deps.approvalRepo, deps.locks, deps.notifier, deps.eventBus, deps.workspaceDir);
    this.gate.bindActiveTaskLookup((taskId) => {
      const entry = this.running.get(taskId);
      if (!entry) return undefined;
      return {
        task: entry.task,
        resourceKeys: entry.resourceKeys,
        traceEvents: entry.traceEvents,
        allowedWriteRoots: entry.allowedWriteRoots,
        workstreamSandboxDir: entry.workstreamSandboxDir,
        onLocksReleased: () => this.kick(),
      };
    });
    this.executorDeps = {
      workspaceDir: deps.workspaceDir,
      taskRepo: deps.taskRepo,
      engine: deps.engine,
      sandbox: deps.sandbox,
      capabilityServer: deps.capabilityServer,
      externalMcps: deps.externalMcps,
      skills: deps.skills,
      memory: deps.memory,
      billing: deps.billing,
      maintenance: deps.maintenance,
      eventBus: deps.eventBus,
      observability: deps.observability,
      gate: this.gate,
      taskToolNames: deps.taskToolNames,
      extraAllowedCwdRoots: deps.extraAllowedCwdRoots,
      getLocalToolsSummary: deps.getLocalToolsSummary,
      hooks: deps.hooks,
      onSessionReady: (taskId, session) => {
        const entry = this.running.get(taskId);
        if (entry) entry.session = session;
      },
      onWriteRootsReady: (taskId, roots) => {
        const entry = this.running.get(taskId);
        if (entry) entry.allowedWriteRoots = roots;
      },
      onSandboxDirReady: (taskId, sandboxDir) => {
        const entry = this.running.get(taskId);
        if (entry) entry.workstreamSandboxDir = sandboxDir;
      },
      onLocksReleased: () => this.kick(),
    };
    this.unsubCreate = deps.eventBus.on('task.created', (ev) => {
      if (!ev.deduplicated) this.kick();
    });
    this.unsubCancel = deps.eventBus.on('task.cancelled', ({ taskId }) => {
      const entry = this.running.get(taskId);
      if (!entry) return;
      this.running.delete(taskId);
      this.deps.capabilityServer.releaseTaskToken?.(taskId);
      if (entry.session) {
        void entry.session.cancel().catch(() => undefined).then(() => entry.session?.close().catch(() => undefined));
      }
      this.gate.cancelForTask(taskId);
      this.deps.locks.releaseAll(taskId);
      this.kick();
    });
  }

  getApprovalGate(): TaskApprovalGate {
    return this.gate;
  }

  kick(): void {
    if (this.kicking) return;
    this.kicking = true;
    try {
      const queued = this.deps.taskRepo.listActive().filter((t) => t.status === 'queued').reverse();
      const runningCounts: Record<TaskQueueProfile, number> = { fast: 0, workspace: 0, heavy: 0 };
      for (const r of this.running.values()) runningCounts[r.profile] += 1;

      for (const task of queued) {
        if (this.running.has(task.id)) continue;
        if (runningCounts[task.queueProfile] >= PROFILE_LIMITS[task.queueProfile]) continue;

        const keys = this.resolveResourceKeys(task);
        if (!this.deps.locks.acquire(task.id, keys).acquired) continue;

        runningCounts[task.queueProfile] += 1;
        const traceEvents: Array<Record<string, unknown>> = [{ step: 'start', at: new Date().toISOString(), resourceKeys: keys }];
        this.running.set(task.id, {
          profile: task.queueProfile,
          task,
          resourceKeys: keys,
          traceEvents,
          allowedWriteRoots: [this.deps.workspaceDir],
        });
        this.deps.taskRepo.updateStatus(task.id, 'running');
        this.deps.eventBus.emit('task.updated', { taskId: task.id, status: 'running', summary: 'Started worker execution.' });
        void this.runTask(task, keys, traceEvents);
      }
    } finally {
      this.kicking = false;
    }
  }

  async resolveApproval(approvalId: string, decision: 'approved' | 'denied', reason?: string): Promise<ApprovalRecord | null> {
    return this.gate.resolve(approvalId, decision, reason);
  }

  async cancelTask(taskId: string): Promise<boolean> {
    const existing = this.deps.taskRepo.getById(taskId);
    if (!existing || TERMINAL_STATUSES.has(existing.status)) return false;

    const entry = this.running.get(taskId);
    this.running.delete(taskId);
    this.deps.capabilityServer.releaseTaskToken?.(taskId);
    if (entry?.session) {
      try { await entry.session.cancel(); } catch {}
      try { await entry.session.close(); } catch {}
    }
    this.gate.cancelForTask(taskId);
    this.deps.locks.releaseAll(taskId);
    this.deps.taskRepo.updateStatus(taskId, 'cancelled');
    this.deps.eventBus.emit('task.cancelled', { taskId });
    this.deps.eventBus.emit('task.updated', { taskId, status: 'cancelled', summary: 'Cancelled.' });
    this.kick();
    return true;
  }

  async emergencyStopAll(): Promise<number> {
    const ids = [...new Set([...this.running.keys(), ...this.deps.taskRepo.listActive().map((t) => t.id)])];
    let stopped = 0;
    for (const id of ids) {
      try {
        if (await this.cancelTask(id)) stopped += 1;
      } catch {
        // Keep cancelling remaining tasks even if one task throws during teardown.
      }
    }
    return stopped;
  }

  async dispose(): Promise<void> {
    this.unsubCreate();
    this.unsubCancel();
    this.gate.dispose();
    for (const [taskId, entry] of this.running.entries()) {
      this.deps.capabilityServer.releaseTaskToken?.(taskId);
      if (entry.session) {
        try { await entry.session.close(); } catch {}
      }
      this.deps.locks.releaseAll(taskId);
    }
    this.running.clear();
  }

  private resolveResourceKeys(task: TaskRecord): string[] {
    if (task.resourceKeys && task.resourceKeys.length > 0) return task.resourceKeys;
    if (task.queueProfile === 'heavy') return ['gpu:default'];
    return [];
  }

  private async runTask(task: TaskRecord, resourceKeys: string[], traceEvents: Array<Record<string, unknown>>): Promise<void> {
    const startedAt = Date.now();
    try {
      const payload = JSON.parse(task.payloadJson) as Record<string, unknown>;
      const sandboxCmd = typeof payload.sandboxCommand === 'string' ? payload.sandboxCommand : undefined;
      const outcome = sandboxCmd
        ? await executeSandboxTask(this.executorDeps, task, payload, sandboxCmd, resourceKeys, traceEvents)
        : await executeWorkerTask(this.executorDeps, task, payload, resourceKeys, traceEvents);

      if (this.deps.taskRepo.getById(task.id)?.status === 'cancelled') return;

      const receipt: TaskReceipt = {
        taskId: task.id,
        status: outcome.ok ? 'done' : 'failed',
        summary: redactSecrets(outcome.summary).slice(0, 600),
        artifactPath: outcome.artifactPath,
        finishedAt: new Date().toISOString(),
      };
      this.deps.taskRepo.updateStatus(task.id, receipt.status, JSON.stringify(receipt));
      this.deps.eventBus.emit('task.updated', { taskId: task.id, status: receipt.status, summary: receipt.summary });
      this.deps.eventBus.emit('task.completed', { receipt, rawOutput: outcome.rawOutput });
      if (!outcome.ok) {
        this.deps.memory.upsertLesson({
          scope: `task:${task.kind}`,
          summary: `Failure in ${task.kind}: ${task.title.slice(0, 60)}`,
          detail: receipt.summary,
          sourceTaskId: task.id,
        });
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      if (this.deps.taskRepo.getById(task.id)?.status !== 'cancelled') {
        const receipt: TaskReceipt = { taskId: task.id, status: 'failed', summary: msg, finishedAt: new Date().toISOString() };
        this.deps.taskRepo.updateStatus(task.id, 'failed', JSON.stringify(receipt));
        this.deps.eventBus.emit('task.updated', { taskId: task.id, status: 'failed', summary: msg });
        this.deps.eventBus.emit('task.completed', { receipt });
      }
      traceEvents.push({ step: 'error', error: msg });
    } finally {
      this.deps.maintenance.offloadArtifact(
        task.id,
        'trace.json',
        JSON.stringify({ taskId: task.id, durationMs: Date.now() - startedAt, traceEvents }, null, 2)
      );
      this.running.delete(task.id);
      this.deps.locks.releaseAll(task.id);
      this.kick();
    }
  }
}
