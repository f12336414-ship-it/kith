import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { AgentEnginePort, AgentPromptResult, AgentSessionHandle, BillingRecorderPort, CapabilityServerPort, MaintenancePort, MessageRepo, ObservabilityPort, ProjectMemoryPort, PromptLoaderPort, TaskQueryPort } from '../contracts/ports.js';
import type { PersonaSettings } from '../contracts/settings-types.js';
import type { AcpMcpServerConfig, CapabilityDescriptor, ChatMessage, ContextSlotConfig, PermissionDecision, PermissionRequest } from '../contracts/types.js';
import { DEFAULT_CONTEXT_SLOTS, buildPartnerBootstrapPrompt, buildTurnEnvelope, shouldRotateSession } from '../kernel/context-budget.js';
import { redactSecrets, shouldOffloadArtifact } from '../kernel/dlp.js';
import { classifyChatEffort } from '../kernel/effort-router.js';
import { ChatTurnTracker } from './chat-trace.js';
import { DEFAULT_CHAT_INTERNAL_TOOLS, isL0ChatPermissionAllowed } from './permission-policy.js';

export interface ChatLaneDeps {
  chatRoDir: string;
  workspaceDir?: string;
  engine: AgentEnginePort;
  capabilityServer: CapabilityServerPort;
  memory: ProjectMemoryPort;
  tasks: TaskQueryPort;
  billing: BillingRecorderPort;
  messageRepo: MessageRepo;
  maintenance: MaintenancePort;
  eventBus: EventBusPort;
  baseCapabilities?: CapabilityDescriptor[];
  prompts?: PromptLoaderPort;
  slots?: ContextSlotConfig;
  observability?: ObservabilityPort;
  getDynamicCapabilities?: () => CapabilityDescriptor[];
  getChatExternalMcps?: () => AcpMcpServerConfig[];
  getPersona?: () => PersonaSettings | undefined;
}

export class ChatLane {
  private session: AgentSessionHandle | null = null;
  private ensurePromise: Promise<AgentSessionHandle> | null = null;
  private seeded = false;
  private turnsInSession = 0;
  private charsInSession = 0;
  private handoffSummary = '';
  private busy = false;
  private deniedToolsInTurn: string[] = [];
  private turnQueue: Promise<unknown> = Promise.resolve();
  private readonly slots: ContextSlotConfig;

  constructor(private readonly deps: ChatLaneDeps) {
    this.slots = deps.slots ?? DEFAULT_CONTEXT_SLOTS;
  }

  warmUp(): void {
    if (!this.session && !this.busy && !this.ensurePromise) void this.ensureSession().catch(() => {});
  }

  getStatus(): { engine: string; activeSessionId: string | null; busy: boolean } {
    return { engine: this.deps.engine.name, activeSessionId: this.session?.sessionId ?? null, busy: this.busy };
  }

  getHistory(limit = 50): ChatMessage[] {
    return this.deps.messageRepo.listRecent(limit);
  }

  async sendMessage(rawText: string): Promise<{ messageId: string; reply: string }> {
    const cleanInput = redactSecrets(rawText.trim());
    if (!cleanInput) throw new Error('Message cannot be empty.');
    const userMsgId = randomUUID();
    const job = this.turnQueue.then(() => this.executeTurn(userMsgId, cleanInput));
    this.turnQueue = job.catch(() => undefined);
    const reply = await job;
    return { messageId: userMsgId, reply };
  }

  async stopActive(): Promise<{ stopped: boolean }> {
    if (!this.session) return { stopped: false };
    await this.session.cancel();
    this.deps.eventBus.emit('system.emergency_stop', { reason: 'User stopped active Chat Lane turn.' });
    return { stopped: true };
  }

  async resetSession(reason = 'settings updated'): Promise<void> {
    const oldId = this.session?.sessionId ?? 'none';
    if (this.session) await this.session.close();
    this.session = null;
    this.ensurePromise = null;
    this.seeded = false;
    this.turnsInSession = 0;
    this.charsInSession = 0;
    this.deps.eventBus.emit('chat.rotated', { oldSessionId: oldId, newSessionId: 'pending', reason });
  }

  async dispose(): Promise<void> {
    if (this.session) await this.session.close();
    this.session = null;
  }

  private buildPrompt(cleanInput: string, activeTasks: ReturnType<TaskQueryPort['listActiveTasks']>, dynCaps: CapabilityDescriptor[]) {
    const persona = this.deps.getPersona?.();
    let payload = buildTurnEnvelope(cleanInput, activeTasks, persona);
    const isBootstrap = !this.seeded;
    if (isBootstrap) {
      const promptBundle = this.deps.prompts?.load();
      const bootstrap = buildPartnerBootstrapPrompt({
        identity: promptBundle?.identity,
        workflows: promptBundle?.workflows,
        coreMemory: this.deps.memory.readCore(),
        activeTasks,
        capabilities: [...(this.deps.baseCapabilities ?? []), ...dynCaps],
        lessons: this.deps.memory.listLessons(),
        handoffSummary: this.handoffSummary,
        slots: this.slots,
        persona,
      });
      payload = `${bootstrap}\n\n---\n\nUser: ${payload}`;
      this.seeded = true;
    } else if (dynCaps.length > 0) {
      payload = `[Runtime capability status: ${dynCaps.map((c) => `${c.id}: ${c.summary}`).join('; ')}]\n\n${payload}`;
    }
    return { payload, isBootstrap };
  }

  private async executeTurn(userMsgId: string, cleanInput: string): Promise<string> {
    this.busy = true;
    this.deniedToolsInTurn = [];
    const assistantMsgId = randomUUID();
    const hadWarmSession = Boolean(this.session);
    const sessStartMs = Date.now();
    let tracker: ChatTurnTracker | null = null;

    try {
      const session = await this.ensureSession();
      tracker = new ChatTurnTracker(session.sessionId, assistantMsgId, this.deps.eventBus, this.deps.observability);
      tracker.recordStep('session', hadWarmSession ? '复用温热会话' : '冷启动 ACP 会话', sessStartMs, this.deps.engine.name);

      this.deps.messageRepo.append({
        id: userMsgId, sessionId: session.sessionId, role: 'user', content: cleanInput, createdAt: new Date().toISOString(),
      });

      const ctxStartMs = Date.now();
      const activeTasks = this.deps.tasks.listActiveTasks();
      const dynCaps = this.deps.getDynamicCapabilities?.() ?? [];
      const { payload: promptPayload, isBootstrap } = this.buildPrompt(cleanInput, activeTasks, dynCaps);
      tracker.recordStep(
        'context', isBootstrap ? '首次装配记忆槽位' : '增量对话信封', ctxStartMs,
        `${promptPayload.length} 字符 · 活跃任务 ${activeTasks.length}`,
        { promptChars: promptPayload.length, bootstrap: isBootstrap, activeTasks: activeTasks.length }
      );

      const callbacks = {
        onTextDelta: (delta: string) =>
          this.deps.eventBus.emit('chat.delta', { sessionId: session.sessionId, messageId: assistantMsgId, delta: redactSecrets(delta) }),
        onThoughtDelta: (delta: string) => tracker!.addThought(delta),
        onToolUpdate: (id: string, title: string, status: string) => tracker!.addTool(id, title, status),
      };

      const effortStartMs = Date.now();
      const effort = classifyChatEffort(cleanInput, activeTasks.length);
      const switchedModel = await session.setEffort?.(effort.tier);
      tracker.recordStep('effort', `思考档位: ${effort.tier}`, effortStartMs, [switchedModel, effort.reason].filter(Boolean).join(' · '), { tier: effort.tier, model: switchedModel });

      const inferStartMs = tracker.emitRunning('inference', '引擎推理', this.deps.engine.name);
      let result = await session.prompt(promptPayload, callbacks);
      if (!result.text.trim()) result = await this.recoverEmptyReply(session, cleanInput, dynCaps, result, callbacks, tracker);

      const tokTotal = (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
      const inferDetail = [result.model, result.ttftMs !== undefined ? `首字 ${result.ttftMs}ms` : undefined, tokTotal > 0 ? `${tokTotal} tok` : undefined].filter(Boolean).join(' · ');
      tracker.recordStep('inference', '引擎推理完成', inferStartMs, inferDetail, {
        model: result.model, ttftMs: result.ttftMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, thoughtTokens: result.thoughtTokens,
      });

      const safeReply = redactSecrets(
        result.text.trim() ||
          `我在 L0 只读对话轨无法执行被拦截的操作（${this.deniedToolsInTurn.join(', ') || '无权限工具'}）。如需查看代码、操作浏览器或运行命令，请让我派发到后台 Task Lane 执行。`
      );
      let artifactPath: string | undefined;
      let storedContent = safeReply;
      if (shouldOffloadArtifact(safeReply)) {
        artifactPath = this.deps.maintenance.offloadArtifact(session.sessionId, `${assistantMsgId}.md`, safeReply);
        storedContent = `${safeReply.slice(0, 1200)}\n\n[Full output offloaded to ${artifactPath}]`;
      }

      this.deps.messageRepo.append({
        id: assistantMsgId, sessionId: session.sessionId, role: 'assistant', content: storedContent, artifactPath, createdAt: new Date().toISOString(),
      });
      this.deps.billing.record({
        lane: 'chat', engine: this.deps.engine.name, model: result.model,
        billingMode: this.deps.engine.name.startsWith('acp:') ? 'acp_subscription' : 'api_token',
        inputTokens: result.inputTokens, outputTokens: result.outputTokens, turns: 1, toolCalls: result.toolCalls, durationMs: result.durationMs,
      });

      const traceUrl = tracker.finalize(this.deps.engine.name, cleanInput, safeReply, result);
      this.deps.eventBus.emit('chat.done', {
        sessionId: session.sessionId, messageId: assistantMsgId, content: safeReply, stopReason: result.stopReason,
        traceId: tracker.traceId, traceUrl, durationMs: result.durationMs, ttftMs: result.ttftMs,
        inputTokens: result.inputTokens, outputTokens: result.outputTokens, thoughtTokens: result.thoughtTokens, model: result.model,
      });

      this.turnsInSession += 1;
      this.charsInSession += cleanInput.length + safeReply.length;
      this.handoffSummary = `Last user topic: ${cleanInput.slice(0, 200)}\nLast partner response: ${safeReply.slice(0, 300)}`;
      if (shouldRotateSession(this.turnsInSession, this.charsInSession, this.slots)) await this.rotateSession('Context watermark reached');
      return safeReply;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      tracker?.recordStep('inference', '推理异常', sessStartMs, message, undefined, 'error');
      tracker?.finalize(this.deps.engine.name, cleanInput, '', undefined, message);
      this.deps.eventBus.emit('chat.error', { sessionId: this.session?.sessionId, error: redactSecrets(message) });
      throw err;
    } finally {
      this.busy = false;
    }
  }

  private async recoverEmptyReply(
    session: AgentSessionHandle,
    cleanInput: string,
    dynCaps: CapabilityDescriptor[],
    prev: AgentPromptResult,
    callbacks: { onTextDelta: (d: string) => void; onThoughtDelta: (d: string) => void; onToolUpdate: (i: string, t: string, s: string) => void },
    tracker: ChatTurnTracker
  ): Promise<AgentPromptResult> {
    const recStart = tracker.emitRunning('recovery', 'L0 拦截后自动续答', this.deniedToolsInTurn[0] || 'empty output');
    const capNote = dynCaps.map((c) => `${c.id}: ${c.summary}`).join(' | ') || 'none';
    const deniedNote = this.deniedToolsInTurn.length ? `Blocked tool(s): ${this.deniedToolsInTurn.join('; ')}. ` : '';
    const persona = this.deps.getPersona?.();
    const voiceNote = persona?.userName?.trim() ? `Address user as "${persona.userName.trim()}". ` : '';
    const recPrompt = `${deniedNote}${voiceNote}Do NOT call any shell, terminal, filesystem, or external tools. Current live runtime capabilities: ${capNote}. Answer the user's question directly in Chinese based on this verified status: ${cleanInput}`;
    const next = await session.prompt(recPrompt, callbacks);
    tracker.recordStep('recovery', '续答完成', recStart, `${next.durationMs}ms`);
    return {
      text: next.text, stopReason: next.stopReason, toolCalls: prev.toolCalls + next.toolCalls,
      durationMs: prev.durationMs + next.durationMs, ttftMs: prev.ttftMs ?? next.ttftMs,
      inputTokens: (prev.inputTokens ?? 0) + (next.inputTokens ?? 0),
      outputTokens: (prev.outputTokens ?? 0) + (next.outputTokens ?? 0),
      thoughtTokens: (prev.thoughtTokens ?? 0) + (next.thoughtTokens ?? 0),
      model: next.model ?? prev.model,
    };
  }

  private async ensureSession(): Promise<AgentSessionHandle> {
    if (this.session) return this.session;
    if (this.ensurePromise) return this.ensurePromise;
    this.ensurePromise = this.deps.engine
      .createSession({
        lane: 'chat',
        cwd: this.deps.chatRoDir,
        mcpServers: [this.deps.capabilityServer.getMcpServerConfig('chat'), ...(this.deps.getChatExternalMcps?.() ?? [])],
        onPermission: (req) => this.handleL0Permission(req),
      })
      .then((handle) => {
        this.session = handle;
        this.seeded = false;
        this.turnsInSession = 0;
        this.charsInSession = 0;
        return handle;
      })
      .finally(() => {
        this.ensurePromise = null;
      });
    return this.ensurePromise;
  }

  private async rotateSession(reason: string): Promise<void> {
    const oldId = this.session?.sessionId ?? 'none';
    if (this.session) await this.session.close();
    this.session = null;
    const next = await this.ensureSession();
    this.deps.eventBus.emit('chat.rotated', { oldSessionId: oldId, newSessionId: next.sessionId, reason });
  }

  private async handleL0Permission(req: PermissionRequest): Promise<PermissionDecision> {
    const allowedChatTools = this.deps.baseCapabilities?.length
      ? new Set(this.deps.baseCapabilities.filter((c) => c.lane !== 'task').map((c) => c.id.toLowerCase()))
      : DEFAULT_CHAT_INTERNAL_TOOLS;
    const extNames = new Set((this.deps.getChatExternalMcps?.() ?? []).map((s) => s.name.toLowerCase()));
    const readRoots = this.deps.workspaceDir ? [this.deps.chatRoDir, this.deps.workspaceDir] : [this.deps.chatRoDir];
    if (isL0ChatPermissionAllowed(req, allowedChatTools, extNames, readRoots, this.deps.workspaceDir)) {
      const allowOpt = req.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? req.options[0];
      if (allowOpt) return { outcome: 'selected', optionId: allowOpt.optionId };
    }
    this.deniedToolsInTurn.push(req.title || req.toolName);
    const rejectOpt = req.options.find((o) => o.kind.startsWith('reject'));
    if (rejectOpt) return { outcome: 'selected', optionId: rejectOpt.optionId };
    return { outcome: 'cancelled', reason: 'L0 Chat Lane denies write/shell operations; use kith_dispatch_task.' };
  }
}
