import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EventBusPort } from '../contracts/events.js';
import type {
  AgentEnginePort,
  AgentSessionHandle,
  CapabilityServerPort,
  MaintenancePort,
  MessageRepo,
  ObservabilityPort,
} from '../contracts/ports.js';
import type {
  CapabilityDescriptor,
  ChatMessage,
  ContextSlotConfig,
  PermissionDecision,
  PermissionRequest,
} from '../contracts/types.js';
import { BillingService } from '../domain/billing/billing-service.js';
import { MemoryService } from '../domain/memory/memory-service.js';
import {
  DEFAULT_CONTEXT_SLOTS,
  buildPartnerBootstrapPrompt,
  buildTurnEnvelope,
  shouldRotateSession,
} from '../kernel/context-budget.js';
import { redactSecrets, shouldOffloadArtifact } from '../kernel/dlp.js';
import { ChatTurnTracker } from './chat-trace.js';
import { TaskStoreService } from './task-store-service.js';

const CHAT_CAPABILITIES: CapabilityDescriptor[] = [
  { id: 'kith_memory_search', lane: 'chat', summary: 'Search consensus memory and scoped lessons.' },
  { id: 'kith_memory_save', lane: 'chat', summary: 'Save consensus updates, drafts, or lessons.' },
  { id: 'kith_dispatch_task', lane: 'chat', summary: 'Delegate heavy/external/write work to Task Lanes.' },
  { id: 'kith_inspect_task', lane: 'chat', summary: 'Inspect task status, receipt, and artifact paths.' },
  { id: 'kith_cancel_task', lane: 'chat', summary: 'Cancel an active background task immediately.' },
];

export class ChatLane {
  private session: AgentSessionHandle | null = null;
  private ensurePromise: Promise<AgentSessionHandle> | null = null;
  private seeded = false;
  private turnsInSession = 0;
  private charsInSession = 0;
  private handoffSummary = '';
  private busy = false;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private readonly chatRoDir: string;

  constructor(
    workspaceDir: string,
    private readonly engine: AgentEnginePort,
    private readonly capabilityServer: CapabilityServerPort,
    private readonly memory: MemoryService,
    private readonly tasks: TaskStoreService,
    private readonly billing: BillingService,
    private readonly messageRepo: MessageRepo,
    private readonly maintenance: MaintenancePort,
    private readonly eventBus: EventBusPort,
    private readonly slots: ContextSlotConfig = DEFAULT_CONTEXT_SLOTS,
    private readonly observability?: ObservabilityPort
  ) {
    this.chatRoDir = path.join(workspaceDir, 'sandbox', 'chat-ro');
    fs.mkdirSync(this.chatRoDir, { recursive: true });
  }

  warmUp(): void {
    if (!this.session && !this.busy && !this.ensurePromise) {
      void this.ensureSession().catch(() => {});
    }
  }

  getStatus(): { engine: string; activeSessionId: string | null; busy: boolean } {
    return {
      engine: this.engine.name,
      activeSessionId: this.session?.sessionId ?? null,
      busy: this.busy,
    };
  }

  getHistory(limit = 50): ChatMessage[] {
    return this.messageRepo.listRecent(limit);
  }

  async sendMessage(rawText: string): Promise<{ messageId: string }> {
    const cleanInput = redactSecrets(rawText.trim());
    if (!cleanInput) throw new Error('Message cannot be empty.');
    const userMsgId = randomUUID();

    const job = this.turnQueue.then(() => this.executeTurn(userMsgId, cleanInput));
    this.turnQueue = job.catch(() => undefined);
    await job;
    return { messageId: userMsgId };
  }

  async stopActive(): Promise<{ stopped: boolean }> {
    if (!this.session) return { stopped: false };
    await this.session.cancel();
    this.eventBus.emit('system.emergency_stop', { reason: 'User stopped active Chat Lane turn.' });
    return { stopped: true };
  }

  async resetSession(reason = 'settings updated'): Promise<void> {
    const oldId = this.session?.sessionId ?? 'none';
    if (this.session) {
      await this.session.close();
      this.session = null;
    }
    this.ensurePromise = null;
    this.seeded = false;
    this.turnsInSession = 0;
    this.charsInSession = 0;
    this.eventBus.emit('chat.rotated', { oldSessionId: oldId, newSessionId: 'pending', reason });
  }

  async dispose(): Promise<void> {
    if (this.session) {
      await this.session.close();
      this.session = null;
    }
  }

  private async executeTurn(userMsgId: string, cleanInput: string): Promise<void> {
    this.busy = true;
    const assistantMsgId = randomUUID();
    const hadWarmSession = Boolean(this.session);
    const sessStartMs = Date.now();
    let tracker: ChatTurnTracker | null = null;

    try {
      const session = await this.ensureSession();
      tracker = new ChatTurnTracker(session.sessionId, assistantMsgId, this.eventBus, this.observability);
      tracker.recordStep('session', hadWarmSession ? '复用温热会话' : '冷启动 ACP 会话', sessStartMs, this.engine.name);

      this.messageRepo.append({
        id: userMsgId,
        sessionId: session.sessionId,
        role: 'user',
        content: cleanInput,
        createdAt: new Date().toISOString(),
      });

      const ctxStartMs = Date.now();
      const activeTasks = this.tasks.listActiveTasks();
      let promptPayload = buildTurnEnvelope(cleanInput, activeTasks);
      const isBootstrap = !this.seeded;
      if (isBootstrap) {
        const lessons = this.memory.listLessons();
        const bootstrap = buildPartnerBootstrapPrompt({
          coreMemory: this.memory.readCore(),
          activeTasks,
          capabilities: CHAT_CAPABILITIES,
          lessons,
          handoffSummary: this.handoffSummary,
          slots: this.slots,
        });
        promptPayload = `${bootstrap}\n\n---\n\nUser: ${promptPayload}`;
        this.seeded = true;
      }
      tracker.recordStep(
        'context',
        isBootstrap ? '首次装配记忆槽位' : '增量对话信封',
        ctxStartMs,
        `${promptPayload.length} 字符 · 活跃任务 ${activeTasks.length}`,
        { promptChars: promptPayload.length, bootstrap: isBootstrap, activeTasks: activeTasks.length }
      );

      const inferStartMs = tracker.emitRunning('inference', '引擎推理', this.engine.name);
      const result = await session.prompt(promptPayload, {
        onTextDelta: (delta) => {
          this.eventBus.emit('chat.delta', { sessionId: session.sessionId, messageId: assistantMsgId, delta: redactSecrets(delta) });
        },
        onThoughtDelta: (delta) => tracker!.addThought(delta),
        onToolUpdate: (toolCallId, title, status) => tracker!.addTool(toolCallId, title, status),
      });

      const tokTotal = (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
      const inferDetail = [
        result.model,
        result.ttftMs !== undefined ? `首字 ${result.ttftMs}ms` : undefined,
        tokTotal > 0 ? `${tokTotal} tok` : undefined,
      ].filter(Boolean).join(' · ');
      tracker.recordStep('inference', '引擎推理完成', inferStartMs, inferDetail, {
        model: result.model, ttftMs: result.ttftMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, thoughtTokens: result.thoughtTokens,
      });

      const safeReply = redactSecrets(result.text);
      let artifactPath: string | undefined;
      let storedContent = safeReply;
      if (shouldOffloadArtifact(safeReply)) {
        artifactPath = this.maintenance.offloadArtifact(session.sessionId, `${assistantMsgId}.md`, safeReply);
        storedContent = `${safeReply.slice(0, 1200)}\n\n[Full output offloaded to ${artifactPath}]`;
      }

      this.messageRepo.append({
        id: assistantMsgId,
        sessionId: session.sessionId,
        role: 'assistant',
        content: storedContent,
        artifactPath,
        createdAt: new Date().toISOString(),
      });

      this.billing.record({
        lane: 'chat',
        engine: this.engine.name,
        model: result.model,
        billingMode: this.engine.name.startsWith('acp:') ? 'acp_subscription' : 'api_token',
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        turns: 1,
        toolCalls: result.toolCalls,
        durationMs: result.durationMs,
      });

      const traceUrl = tracker.finalize(this.engine.name, cleanInput, safeReply, result);
      this.eventBus.emit('chat.done', {
        sessionId: session.sessionId,
        messageId: assistantMsgId,
        content: safeReply,
        stopReason: result.stopReason,
        traceId: tracker.traceId,
        traceUrl,
        durationMs: result.durationMs,
        ttftMs: result.ttftMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        thoughtTokens: result.thoughtTokens,
        model: result.model,
      });

      this.turnsInSession += 1;
      this.charsInSession += cleanInput.length + safeReply.length;
      this.handoffSummary = `Last user topic: ${cleanInput.slice(0, 200)}\nLast partner response: ${safeReply.slice(0, 300)}`;
      if (shouldRotateSession(this.turnsInSession, this.charsInSession, this.slots)) {
        await this.rotateSession('Context watermark reached');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      tracker?.recordStep('inference', '推理异常', sessStartMs, message, undefined, 'error');
      tracker?.finalize(this.engine.name, cleanInput, '', undefined, message);
      this.eventBus.emit('chat.error', { sessionId: this.session?.sessionId, error: redactSecrets(message) });
      throw err;
    } finally {
      this.busy = false;
    }
  }

  private async ensureSession(): Promise<AgentSessionHandle> {
    if (this.session) return this.session;
    if (this.ensurePromise) return this.ensurePromise;
    this.ensurePromise = this.engine.createSession({
      cwd: this.chatRoDir,
      mcpServers: [this.capabilityServer.getMcpServerConfig()],
      onPermission: (req) => this.handleL0Permission(req),
    }).then((handle) => {
      this.session = handle;
      this.seeded = false;
      this.turnsInSession = 0;
      this.charsInSession = 0;
      return handle;
    }).finally(() => {
      this.ensurePromise = null;
    });
    return this.ensurePromise;
  }

  private async rotateSession(reason: string): Promise<void> {
    const oldId = this.session?.sessionId ?? 'none';
    if (this.session) {
      await this.session.close();
      this.session = null;
    }
    const next = await this.ensureSession();
    this.eventBus.emit('chat.rotated', { oldSessionId: oldId, newSessionId: next.sessionId, reason });
  }

  private async handleL0Permission(req: PermissionRequest): Promise<PermissionDecision> {
    const tool = `${req.toolName} ${req.title}`.toLowerCase();
    const isInternalKithTool = tool.includes('kith_') || tool.includes('kith-core');
    const isReadOnlyKind = req.kind === 'read' || req.kind === 'search';

    if (isInternalKithTool || isReadOnlyKind) {
      const allowOpt = req.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? req.options[0];
      if (allowOpt) return { outcome: 'selected', optionId: allowOpt.optionId };
    }
    const rejectOpt = req.options.find((o) => o.kind.startsWith('reject'));
    if (rejectOpt) return { outcome: 'selected', optionId: rejectOpt.optionId };
    return { outcome: 'cancelled', reason: 'L0 Chat Lane denies write/shell operations; use kith_dispatch_task.' };
  }
}
