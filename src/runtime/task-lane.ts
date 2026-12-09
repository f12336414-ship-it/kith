import type { EventBusPort } from '../contracts/events.js';
import type {
  AgentEnginePort,
  AgentSessionHandle,
  ApprovalRepo,
  CapabilityServerPort,
  ExternalMcpPort,
  MaintenancePort,
  NotifierPort,
  SandboxPort,
  SkillLoaderPort,
  TaskRepo,
} from '../contracts/ports.js';
import type { ApprovalRecord } from '../contracts/runtime-types.js';
import type { TaskQueueProfile, TaskReceipt, TaskRecord } from '../contracts/types.js';
import { BillingService } from '../domain/billing/billing-service.js';
import { MemoryService } from '../domain/memory/memory-service.js';
import { redactSecrets, shouldOffloadArtifact } from '../kernel/dlp.js';
import { classifyTaskEffort } from '../kernel/effort-router.js';
import { ResourceLockManager } from './resource-lock.js';
import { TaskApprovalGate } from './task-approval-gate.js';

export interface TaskExecutionHooks {
  enrichPrompt?: (task: TaskRecord, payload: Record<string, unknown>) => string[];
  formatSummary?: (task: TaskRecord, payload: Record<string, unknown>, rawOutput: string) => string;
}

const PROFILE_LIMITS: Record<TaskQueueProfile, number> = { fast: 4, workspace: 2, heavy: 1 };

export class TaskLaneManager {
  private readonly running = new Map<string, { profile: TaskQueueProfile; session?: AgentSessionHandle }>();
  private readonly gate: TaskApprovalGate;
  private readonly unsubCreate: () => void;
  private readonly unsubCancel: () => void;
  private kicking = false;

  constructor(
    private readonly workspaceDir: string,
    private readonly taskRepo: TaskRepo,
    approvalRepo: ApprovalRepo,
    private readonly locks: ResourceLockManager,
    private readonly engine: AgentEnginePort,
    private readonly sandbox: SandboxPort,
    private readonly capabilityServer: CapabilityServerPort,
    private readonly externalMcps: ExternalMcpPort,
    private readonly skills: SkillLoaderPort,
    private readonly memory: MemoryService,
    private readonly billing: BillingService,
    private readonly maintenance: MaintenancePort,
    notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly hooks?: TaskExecutionHooks
  ) {
    this.gate = new TaskApprovalGate(taskRepo, approvalRepo, locks, notifier, eventBus);
    this.unsubCreate = this.eventBus.on('task.created', (ev) => {
      if (!ev.deduplicated) this.kick();
    });
    this.unsubCancel = this.eventBus.on('task.cancelled', ({ taskId }) => {
      const entry = this.running.get(taskId);
      if (!entry) return;
      this.running.delete(taskId);
      if (entry.session) {
        void entry.session.cancel().then(() => entry.session?.close()).catch(() => undefined);
      }
      this.gate.cancelForTask(taskId);
      this.locks.releaseAll(taskId);
      this.kick();
    });
  }

  kick(): void {
    if (this.kicking) return;
    this.kicking = true;
    try {
      const queued = this.taskRepo.listActive().filter((t) => t.status === 'queued').reverse();
      const runningCounts: Record<TaskQueueProfile, number> = { fast: 0, workspace: 0, heavy: 0 };
      for (const r of this.running.values()) runningCounts[r.profile] += 1;

      for (const task of queued) {
        if (this.running.has(task.id)) continue;
        if (runningCounts[task.queueProfile] >= PROFILE_LIMITS[task.queueProfile]) continue;

        const keys = this.resolveResourceKeys(task);
        if (!this.locks.acquire(task.id, keys).acquired) continue;

        runningCounts[task.queueProfile] += 1;
        this.running.set(task.id, { profile: task.queueProfile });
        this.taskRepo.updateStatus(task.id, 'running');
        this.eventBus.emit('task.updated', { taskId: task.id, status: 'running', summary: 'Started worker execution.' });
        void this.runTask(task, keys);
      }
    } finally {
      this.kicking = false;
    }
  }

  async resolveApproval(approvalId: string, decision: 'approved' | 'denied', reason?: string): Promise<ApprovalRecord | null> {
    return this.gate.resolve(approvalId, decision, reason);
  }

  async cancelTask(taskId: string): Promise<boolean> {
    const entry = this.running.get(taskId);
    this.running.delete(taskId);
    if (entry?.session) {
      await entry.session.cancel();
      await entry.session.close();
    }
    this.gate.cancelForTask(taskId);
    this.locks.releaseAll(taskId);
    this.taskRepo.updateStatus(taskId, 'cancelled');
    this.eventBus.emit('task.cancelled', { taskId });
    this.eventBus.emit('task.updated', { taskId, status: 'cancelled', summary: 'Cancelled.' });
    this.kick();
    return true;
  }

  async emergencyStopAll(): Promise<number> {
    const ids = [...new Set([...this.running.keys(), ...this.taskRepo.listActive().map((t) => t.id)])];
    for (const id of ids) await this.cancelTask(id);
    return ids.length;
  }

  async dispose(): Promise<void> {
    this.unsubCreate();
    this.unsubCancel();
    for (const entry of this.running.values()) {
      if (entry.session) await entry.session.close();
    }
    this.running.clear();
  }

  private resolveResourceKeys(task: TaskRecord): string[] {
    if (task.resourceKeys && task.resourceKeys.length > 0) return task.resourceKeys;
    if (task.queueProfile === 'heavy') return ['gpu:default'];
    return [];
  }

  private async runTask(task: TaskRecord, resourceKeys: string[]): Promise<void> {
    const startedAt = Date.now();
    const traceEvents: Array<Record<string, unknown>> = [{ step: 'start', at: new Date().toISOString(), resourceKeys }];
    try {
      const payload = JSON.parse(task.payloadJson) as Record<string, unknown>;
      const sandboxCmd = typeof payload.sandboxCommand === 'string' ? payload.sandboxCommand : undefined;

      const outcome = sandboxCmd
        ? await this.executeSandbox(task, payload, sandboxCmd, traceEvents)
        : await this.executeAcpWorker(task, payload, resourceKeys, traceEvents);

      if (this.taskRepo.getById(task.id)?.status === 'cancelled') return;

      const receipt: TaskReceipt = {
        taskId: task.id,
        status: outcome.ok ? 'done' : 'failed',
        summary: redactSecrets(outcome.summary).slice(0, 600),
        artifactPath: outcome.artifactPath,
        finishedAt: new Date().toISOString(),
      };
      this.taskRepo.updateStatus(task.id, receipt.status, JSON.stringify(receipt));
      this.eventBus.emit('task.updated', { taskId: task.id, status: receipt.status, summary: receipt.summary });
      this.eventBus.emit('task.completed', { receipt, rawOutput: outcome.rawOutput });
      if (!outcome.ok) {
        this.memory.upsertLesson({
          scope: `task:${task.kind}`,
          summary: `Failure in ${task.kind}: ${task.title.slice(0, 60)}`,
          detail: receipt.summary,
          sourceTaskId: task.id,
        });
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      if (this.taskRepo.getById(task.id)?.status !== 'cancelled') {
        const receipt: TaskReceipt = { taskId: task.id, status: 'failed', summary: msg, finishedAt: new Date().toISOString() };
        this.taskRepo.updateStatus(task.id, 'failed', JSON.stringify(receipt));
        this.eventBus.emit('task.updated', { taskId: task.id, status: 'failed', summary: msg });
        this.eventBus.emit('task.completed', { receipt });
      }
      traceEvents.push({ step: 'error', error: msg });
    } finally {
      this.maintenance.offloadArtifact(task.id, 'trace.json', JSON.stringify({ taskId: task.id, durationMs: Date.now() - startedAt, traceEvents }, null, 2));
      this.running.delete(task.id);
      this.locks.releaseAll(task.id);
      this.kick();
    }
  }

  private async executeSandbox(
    task: TaskRecord,
    payload: Record<string, unknown>,
    command: string,
    traceEvents: Array<Record<string, unknown>>
  ): Promise<{ ok: boolean; summary: string; artifactPath?: string; rawOutput?: string }> {
    const workDir = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : this.workspaceDir;
    const timeoutMs = typeof payload.timeoutMs === 'number' ? payload.timeoutMs : 30_000;
    const allowNetwork = Boolean(payload.allowNetwork);

    this.taskRepo.updateCheckpoint(task.id, JSON.stringify({ stage: 'sandbox_exec', command }));
    this.eventBus.emit('task.progress', { taskId: task.id, stage: 'sandbox_exec', detail: `Running in ${this.sandbox.name}` });
    const startedAt = Date.now();
    const res = await this.sandbox.exec({ workDir, command, timeoutMs, allowNetwork });
    const safeCombined = redactSecrets(`exitCode=${res.exitCode} timedOut=${res.timedOut}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`);

    const artifactPath = shouldOffloadArtifact(safeCombined)
      ? this.maintenance.offloadArtifact(task.id, 'sandbox-output.log', safeCombined)
      : undefined;
    this.billing.record({
      lane: 'task',
      taskId: task.id,
      engine: `sandbox:${this.sandbox.name}`,
      billingMode: 'acp_subscription',
      turns: 1,
      toolCalls: 1,
      durationMs: Date.now() - startedAt,
    });
    traceEvents.push({ step: 'sandbox', exitCode: res.exitCode, timedOut: res.timedOut, artifactPath });
    return { ok: res.exitCode === 0 && !res.timedOut, summary: safeCombined.slice(0, 500), artifactPath };
  }

  private async executeAcpWorker(
    task: TaskRecord,
    payload: Record<string, unknown>,
    resourceKeys: string[],
    traceEvents: Array<Record<string, unknown>>
  ): Promise<{ ok: boolean; summary: string; artifactPath?: string; rawOutput?: string }> {
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : this.workspaceDir;
    const skillIds = Array.isArray(payload.skillIds) ? payload.skillIds.filter((s): s is string => typeof s === 'string') : [];
    const mcpTags = Array.isArray(payload.mcpTags) ? payload.mcpTags.filter((s): s is string => typeof s === 'string') : undefined;
    const loadedSkills = skillIds.map((id) => this.skills.readSkill(id)).filter((s) => s !== null);
    const mcpServers = [
      this.capabilityServer.getMcpServerConfig(),
      ...this.externalMcps.getServersForLane('task', mcpTags),
    ];

    const session = await this.engine.createSession({
      cwd,
      mcpServers,
      onPermission: (req) => this.gate.requestPermission(task, resourceKeys, req, traceEvents, () => this.kick()),
    });
    const entry = this.running.get(task.id);
    if (entry) entry.session = session;

    try {
      const effort = classifyTaskEffort(task.kind, task.title, task.queueProfile, task.payloadJson.length);
      const effortModel = await session.setEffort?.(effort.tier);
      traceEvents.push({ step: 'effort', tier: effort.tier, model: effortModel, reason: effort.reason });

      const promptParts = [
        `Execute Task [${task.id}] (${task.kind}): ${task.title}`,
        `Payload: ${JSON.stringify(payload)}`,
        'You have full Task Lane access to kith-core tools (kith_memory_search, kith_memory_save, kith_read_skill, kith_save_skill, kith_register_l2_tool, kith_schedule_wakeup, kith_request_login) and enabled external MCPs (such as browser-use).',
        'When a website requires login, QR scan, SMS verification, or CAPTCHA, call `kith_request_login` with `waitForCompletion: true` so Kith opens the login modal and dedicated browser directly—never tell the user to run Chrome CLI commands manually, and never fabricate results or bypass login/CAPTCHA.',
        ...(this.hooks?.enrichPrompt?.(task, payload) ?? []),
      ];
      if (loadedSkills.length > 0) {
        promptParts.push(`Loaded Skills:\n${loadedSkills.map((s) => `### ${s.name}\n${s.content}`).join('\n\n')}`);
      }
      const res = await session.prompt(promptParts.join('\n\n'), {
        onToolUpdate: (_tid, title, status) => {
          this.eventBus.emit('task.progress', { taskId: task.id, stage: 'tool', detail: `${title} (${status})` });
        },
      });
      this.billing.record({
        lane: 'task',
        taskId: task.id,
        engine: this.engine.name,
        model: res.model,
        billingMode: res.inputTokens !== undefined ? 'api_token' : 'acp_subscription',
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        turns: 1,
        toolCalls: res.toolCalls,
        durationMs: res.durationMs,
      });
      const safeText = redactSecrets(res.text);
      const cleanSummary = this.hooks?.formatSummary ? this.hooks.formatSummary(task, payload, safeText) : safeText;
      const artifactPath = shouldOffloadArtifact(safeText)
        ? this.maintenance.offloadArtifact(task.id, 'result.md', safeText)
        : undefined;
      traceEvents.push({ step: 'acp_done', stopReason: res.stopReason, toolCalls: res.toolCalls, artifactPath });
      return { ok: true, summary: cleanSummary || `Completed (${res.stopReason})`, artifactPath, rawOutput: safeText };
    } finally {
      await session.close();
    }
  }
}
