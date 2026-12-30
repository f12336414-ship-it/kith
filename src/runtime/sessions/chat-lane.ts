import { requiresVerifiedCoordinator } from '../permissions/worker-authority.js';
import { type ChatTurnOptions, type QueuedTurn, openChatSessionHandle, saveChatReply, buildChatPrompt, recoverEmptyReply, redactedStream, runChatSlashCommand } from './chat-turn.js';
import { isNormalStop } from '../model-turn.js';
import { recordUsage } from '../../domain/billing/billing-service.js';
import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../../contracts/events.js';
import { DEFAULT_CHAT_SCOPE, normalizeScopeId, parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { ModelChoice, ModelPin } from '../../contracts/model-types.js';
import type {
  AgentEnginePort, BillingRecorderPort, CapabilityServerPort, MaintenancePort, MemoryDelegationLineage,
  MessageRepo, ObservabilityPort, ProjectMemoryPort, PromptLoaderPort, TaskQueryPort,
} from '../../contracts/ports.js';
import type { PersonaSettings } from '../../contracts/settings-types.js';
import type { AcpMcpServerConfig, CapabilityDescriptor, ChatMessage, ContextSlotConfig, PermissionDecision, PermissionRequest } from '../../contracts/types.js';
import { DEFAULT_CONTEXT_SLOTS, shouldRotateSession } from '../../kernel/context-budget.js';
import { prioritizeActiveTasks, selectVisibleActiveTasks } from '../../kernel/context-priority.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { classifyChatEffort } from '../../kernel/effort-router.js';
import { persistChatAttachments, sanitizeChatAttachments } from './chat-attachments.js';
import { ChatContextManager } from './chat-context-manager.js';
import type { DelegatedMemoryLease, MemoryDelegationManager } from '../memory/memory-delegation-manager.js';
import type { MemoryRecallBridge } from '../memory/memory-recall-bridge.js';
import { shouldAutoRecallForChat } from '../memory/recall-entry-gate.js';
import {captureOwnerPolicy, type VerifiedUserPolicy} from './chat-policy-turn.js';
import { ChatSessionPool } from './chat-session-pool.js';
import { ChatTurnTracker } from './chat-trace.js';
import { DEFAULT_CHAT_INTERNAL_TOOLS, isL0ChatPermissionAllowed, internalToolName } from '../permissions/permission-policy.js';
export interface ChatLaneDeps {
  chatRoDir: string;
  canonicalizePath?: (target: string) => string;
  workspaceDir?: string;
  engine: AgentEnginePort;
  capabilityServer: CapabilityServerPort;
  memory: ProjectMemoryPort;
  tasks: Pick<TaskQueryPort, 'listActiveTasks'>;
  billing: BillingRecorderPort;
  messageRepo: MessageRepo;
  maintenance: MaintenancePort;
  eventBus: EventBusPort;
  baseCapabilities?: CapabilityDescriptor[];
  prompts?: PromptLoaderPort;
  slots?: ContextSlotConfig;
  observability?: ObservabilityPort;
  contextManager?: ChatContextManager;
  maxWarmSessions?: number;
  getDynamicCapabilities?: () => CapabilityDescriptor[];
  getPersona?: () => PersonaSettings | undefined;
  resolveDiscoveryHint?: (userText: string, scopeId: string) => string | undefined;
  memoryRecall?: Pick<MemoryRecallBridge, 'recallForChatTurn' | 'clearSession' | 'clearAll'>;
  memoryDelegation?: Pick<MemoryDelegationManager, 'openForChatSession'>;
  isMemoryServiceEnabled?: () => boolean;
  resolveWorkId?: (slug: string) => string | undefined;
  onVerifiedUserMessage?: VerifiedUserPolicy;
  onChatFailover?: (pin: ModelPin, reason: string, scopeId?: string) => ModelChoice | null;
}
export class ChatLane {
  private readonly slots: ContextSlotConfig;
  private readonly ctxMgr: ChatContextManager;
  private readonly pool: ChatSessionPool;
  private readonly unsubs: Array<() => void>;
  private cancelEpoch = 0;
  private turnCancelled = false;
  private deniedToolsInTurn: string[] = [];
  private readonly sessionLeases = new Map<string, DelegatedMemoryLease>();
  private activeTurnScopeId = DEFAULT_CHAT_SCOPE;
  private activeTurnMessageId: string | undefined;
  private verifiedCoordinator = false;
  private activeTurnMemoryLineage: MemoryDelegationLineage | undefined;
  private turnQueue: Promise<unknown> = Promise.resolve();
  constructor(private readonly deps: ChatLaneDeps) {
    this.slots = deps.slots ?? DEFAULT_CONTEXT_SLOTS;
    this.ctxMgr = deps.contextManager ?? new ChatContextManager({ messageRepo: deps.messageRepo, maintenance: deps.maintenance, slots: this.slots });
    this.pool = new ChatSessionPool({
      maxWarmSessions: deps.maxWarmSessions,
      getSessionKey: scopeId => deps.engine.sessionKey?.(scopeId),
      createHandle: (scopeId) => openChatSessionHandle(deps, scopeId, (req) => this.handleL0Permission(req), this.sessionLeases),
      onEvicted: (entry, reason) => {
        this.deps.memoryRecall?.clearSession(entry.handle.sessionId);
        deps.eventBus.emit('chat.rotated', { oldSessionId: entry.handle.sessionId, newSessionId: 'pending', scopeId: entry.scopeId, reason });
      },
    });
    this.unsubs = [
      deps.eventBus.on('memory.updated', ev => this.pool.invalidateMemory(ev)),
      deps.eventBus.on('chat.done', ev => { if (ev.sessionId === 'task-fallback' || ev.sessionId === 'workstream-bridge') this.pool.markScopeStale(normalizeScopeId(ev.scopeId), 'task lifecycle notice'); }),
    ];
  }
  getActiveWorkstreamSlug(): string | undefined { return parseWorkstreamScopeSlug(this.activeTurnScopeId); }
  isVerifiedCoordinatorTurn(): boolean { return this.verifiedCoordinator && !this.turnCancelled; }
  getActiveTurnMessageId(): string | undefined { return this.activeTurnMessageId; }
  getActiveTurnMemoryLineage(): MemoryDelegationLineage | undefined { return this.activeTurnMemoryLineage; }
  warmUp(scopeId = DEFAULT_CHAT_SCOPE): void { const c = normalizeScopeId(scopeId); if (!this.pool.getEntry(c)) void this.pool.acquire(c).catch(() => undefined); }
  getHistory(limit = 50, scopeId?: string): ChatMessage[] { return this.ctxMgr.getHistory(limit, scopeId); }
  listScopes() { return this.ctxMgr.listScopes(); }
  getScopeContext(scopeId?: string) { return this.ctxMgr.getScopeContext(scopeId); }
  clearScopeSummary(rawScopeId?: string) {
    const result = this.ctxMgr.clearScopeSummary(rawScopeId);
    void this.pool.resetScope(result.scopeId, 'summary cleared'); return result;
  }
  invalidateScope(scopeId: string): void { this.turnQueue = this.turnQueue.then(() => this.pool.resetScope(scopeId, 'new workstream information')); }
  setActiveScope(rawScopeId?: string): string { return this.ctxMgr.setActiveScope(rawScopeId); }
  async dispose(): Promise<void> { for (const u of this.unsubs.splice(0)) u(); await this.pool.dispose(); }
  getStatus(): { engine: string; activeSessionId: string | null; activeScopeId: string; busy: boolean } {
    const activeScopeId = this.pool.listEntries().find((e) => e.busy)?.scopeId ?? this.ctxMgr.getActiveScopeId();
    return {
      engine: this.pool.getEntry(activeScopeId)?.handle.engine ?? this.deps.engine.name,
      activeSessionId: this.pool.getPrimaryEntry(activeScopeId)?.handle.sessionId ?? null,
      activeScopeId,
      busy: this.pool.listEntries().some((e) => e.busy),
    };
  }
  async startNewTopic(rawScopeId = DEFAULT_CHAT_SCOPE) {
    const res = this.ctxMgr.startNewTopic(rawScopeId);
    await this.pool.resetScope(res.scopeId, 'new topic'); return res;
  }
  async compactScope(rawScopeId?: string, forceAllBeforeLast = true) {
    const res = this.ctxMgr.compactScope(rawScopeId, forceAllBeforeLast);
    if (res.compactedMessages > 0) await this.pool.resetScope(res.scopeId, 'compacted');
    return res;
  }
  async sendMessage(rawText: string, options: ChatTurnOptions = {}): Promise<{ messageId: string; scopeId: string; reply: string }> {
    const attachments = sanitizeChatAttachments(options.attachments);
    const cleanInput = redactSecrets(rawText.trim()) || (attachments.length > 0 ? '请查看并分析我发送的图片/附件。' : '');
    if (!cleanInput) throw new Error('Message cannot be empty.');
    const { taskId, requestId } = options;
    const userMsgId = taskId ? `task-receipt-${taskId}` : requestId ?? randomUUID();
    const assistantMsgId = taskId ? `task-result-${taskId}` : requestId ? `reply-${requestId}` : randomUUID();
    const scopeId = normalizeScopeId(options.scopeId ?? this.ctxMgr.getActiveScopeId());
    const policyReply = captureOwnerPolicy(this.deps, options, cleanInput, scopeId, userMsgId, assistantMsgId);
    if (policyReply !== undefined) return {messageId:userMsgId,scopeId,reply:policyReply};
    const epoch = this.cancelEpoch;
    const job = this.turnQueue.then(async () => {
      if (epoch !== this.cancelEpoch) throw new Error('Chat cancelled');
      const prior = requestId && this.deps.messageRepo.getById?.(assistantMsgId);
      if (prior && prior.scopeId === scopeId) return (prior.artifactPath && this.deps.maintenance.readArtifact(prior.artifactPath)) || prior.content;
      if (!options.systemTrigger && this.ctxMgr.resolveTurnScope(scopeId, cleanInput).resetWarm) await this.pool.resetScope(scopeId);
      return this.executeTurn({ ...options, userMsgId, assistantMsgId, scopeId, cleanInput, attachments, epoch });
    });
    this.turnQueue = job.catch(() => undefined);
    const reply = await job;
    return { messageId: userMsgId, scopeId, reply };
  }
  async stopActive(scopeId?: string): Promise<{ stopped: boolean }> {
    const busyEntry = this.pool.listEntries().find((e) => e.busy) ?? this.pool.getPrimaryEntry();
    if (scopeId && (!busyEntry?.busy || busyEntry.scopeId !== scopeId)) return { stopped: false };
    if (!scopeId) this.cancelEpoch += 1;
    if (busyEntry?.busy) this.turnCancelled = true;
    if (!busyEntry) return { stopped: false };
    await busyEntry.handle.cancel();
    return { stopped: true };
  }
  async resetSession(reason = 'settings updated', scopeId?: string): Promise<void> {
    if (scopeId) await this.pool.resetScope(normalizeScopeId(scopeId), reason);
    else { this.deps.memoryRecall?.clearAll(); await this.pool.resetAll(reason); }
  }
  private async executeTurn(turn: QueuedTurn): Promise<string> {
    const { userMsgId, assistantMsgId, scopeId, cleanInput, attachments, taskId, requestId, systemTrigger, historyContent, epoch } = turn;
    const cmdReply = await runChatSlashCommand(cleanInput, scopeId, userMsgId, DEFAULT_CHAT_SCOPE, {
      startNewTopic: (s) => this.startNewTopic(s),
      compactScope: (s, f) => this.compactScope(s, f),
      emitDone: (messageId, s, content) => this.deps.eventBus.emit('chat.done', { sessionId: 'command', scopeId: s, messageId, content, stopReason: 'end_turn' }),
    });
    if (cmdReply !== null) return cmdReply;
    this.turnCancelled = false;
    const sessStartMs = Date.now();
    const { entry, warmReused } = await this.pool.acquire(scopeId);
    const engine = entry.handle.engine ?? this.deps.engine.name;
    const ensureCurrent = () => {
      if (this.turnCancelled || epoch !== this.cancelEpoch || this.pool.getEntry(scopeId) !== entry) throw new Error('Chat cancelled');
    };
    const tracker = new ChatTurnTracker(entry.handle.sessionId, assistantMsgId, this.deps.eventBus, this.deps.observability, scopeId);
    entry.busy = true;
    const turnId = randomUUID();
    this.activeTurnScopeId = scopeId;
    this.activeTurnMessageId = userMsgId;
    this.activeTurnMemoryLineage = this.sessionLeases.get(entry.handle.sessionId)?.lineage;
    this.ctxMgr.beginTurn(scopeId);
    this.deniedToolsInTurn = [];
    try {
      ensureCurrent();
      tracker.recordStep('session', warmReused ? '复用温热会话' : '创建模型会话', sessStartMs, `${engine} · ${scopeId}`);
      const wsSlug = parseWorkstreamScopeSlug(scopeId);
      const isSmallTalk = !systemTrigger && shouldAutoRecallForChat(cleanInput, { isWarmSession: false }).reason === 'small_talk_or_ack';
      const activeTasks = prioritizeActiveTasks(this.deps.tasks.listActiveTasks().filter((t) => (t.scopeId ?? 'main') === scopeId));
      const shownTaskIds = selectVisibleActiveTasks(activeTasks, { seeded: entry.seeded, coreMemoryTokens: this.slots.coreMemoryTokens, coreMemory: (this.deps.isMemoryServiceEnabled ? this.deps.isMemoryServiceEnabled() : Boolean(this.deps.memoryRecall || this.deps.memoryDelegation)) ? undefined : this.deps.memory.readCore() }).map((t) => t.id);
      const recallPromise = !systemTrigger && this.deps.memoryRecall
        ? this.deps.memoryRecall.recallForChatTurn({ scopeId, sessionId: entry.handle.sessionId, query: cleanInput, isWarmSession: entry.hasSubstantiveContext, isAcpEngine: engine.startsWith('acp:'), excludeTaskIds: shownTaskIds, workId: wsSlug ? this.deps.resolveWorkId?.(wsSlug) : undefined }).catch(() => null)
        : Promise.resolve(null);
      const { persisted, historySuffix, promptSuffix } = persistChatAttachments(attachments, entry.handle.sessionId, userMsgId, this.deps.maintenance);
      const discoveryHint = !systemTrigger ? this.deps.resolveDiscoveryHint?.(cleanInput, scopeId) : undefined;
      const turnInput = discoveryHint ? `${cleanInput}${promptSuffix}\n\n${discoveryHint}` : `${cleanInput}${promptSuffix}`;
      const recordContent = systemTrigger ? (historyContent || cleanInput.slice(0, 200)) : `${cleanInput}${historySuffix}`;
      if (!this.deps.messageRepo.getById?.(userMsgId)) this.deps.messageRepo.append({ id: userMsgId, sessionId: entry.handle.sessionId, scopeId, role: systemTrigger ? 'system' : 'user', content: recordContent, turnId, ...(this.activeTurnMemoryLineage ? { memoryLineage: this.activeTurnMemoryLineage } : {}), createdAt: new Date().toISOString() });
      const ctxStartMs = Date.now();
      const dynCaps = this.deps.getDynamicCapabilities?.() ?? [];
      const recalledMemory = await recallPromise;
      const { payload, historyPayload, isBootstrap } = buildChatPrompt(this.deps, this.ctxMgr, this.slots, entry, userMsgId, turnInput, activeTasks, dynCaps, recalledMemory);
      tracker.recordStep('context', isBootstrap ? '首次装配记忆槽位' : '增量对话信封', ctxStartMs, `${payload.length} 字符 · ${scopeId} · 活跃任务 ${activeTasks.length}`);
      const assembledPrompt = payload;

      const text = redactedStream((delta) => this.deps.eventBus.emit('chat.delta', { sessionId: entry.handle.sessionId, scopeId, messageId: assistantMsgId, delta }));
      const thought = redactedStream((delta) => tracker.addThought(delta));
      const callbacks = { onTextDelta: text.push, onThoughtDelta: thought.push, onToolUpdate: (id: string, title: string, status: string) => tracker.addTool(id, title, status) };
      const effortStartMs = Date.now();
      const effort = classifyChatEffort(cleanInput, activeTasks.length);
      const switchedModel = await entry.handle.setEffort?.(effort.tier);
      tracker.recordStep('effort', `思考档位: ${effort.tier}`, effortStartMs, [switchedModel, effort.reason].filter(Boolean).join(' · '));
      const inferStartMs = tracker.emitRunning('inference', '引擎推理', engine);
      ensureCurrent();
      this.verifiedCoordinator = turn.ownerInput === true && !systemTrigger && !taskId;
      let result = await entry.handle.prompt(payload, callbacks, persisted, { historyText: historyPayload });
      this.verifiedCoordinator = false;
      ensureCurrent();
      if (!result.text.trim() && isNormalStop(result) && !systemTrigger) {
        result = await recoverEmptyReply(this.deniedToolsInTurn, this.deps.getPersona?.()?.userName?.trim(), entry, cleanInput, dynCaps, result, callbacks, tracker);
      }
      ensureCurrent();
      if (/cancel|abort/i.test(result.stopReason) || (systemTrigger && (!result.text.trim() || !isNormalStop(result)))) {
        throw new Error('Chat turn interrupted');
      }
      text.flush();
      thought.flush();

      const tokTotal = (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
      tracker.recordStep('inference', '引擎推理完成', inferStartMs, [result.model, result.ttftMs !== undefined ? `首字 ${result.ttftMs}ms` : undefined, tokTotal > 0 ? `${tokTotal} tok` : undefined].filter(Boolean).join(' · '));

      const incomplete = !isNormalStop(result);
      const safeReply = redactSecrets(incomplete ? '[输出未完成] ' + result.text.trim() : result.text.trim() || `我在 L0 只读对话轨无法执行被拦截的操作（${this.deniedToolsInTurn.join(', ') || '无权限工具'}）。如需操作外部系统或写文件，请让我派发到后台 Task Lane。`);
      const finalReply = saveChatReply(this.deps, entry.handle.sessionId, scopeId, assistantMsgId, safeReply, turnId, this.activeTurnMemoryLineage);
      recordUsage(this.deps.billing, {
        lane: 'chat', connectionId: entry.handle.pin?.connectionId, engine, model: result.model, billingMode: engine.startsWith('acp:') ? 'acp_subscription' : 'api_token',
        inputTokens: result.inputTokens, outputTokens: result.outputTokens, turns: 1, toolCalls: result.toolCalls, durationMs: result.durationMs,
      }, assistantMsgId);

      const traceUrl = tracker.finalize(engine, historyContent || cleanInput, finalReply, result, undefined, assembledPrompt);
      this.deps.eventBus.emit('chat.done', {
        sessionId: entry.handle.sessionId, scopeId, taskId, messageId: assistantMsgId, content: finalReply, stopReason: result.stopReason, traceId: tracker.traceId, traceUrl,
        durationMs: result.durationMs, ttftMs: result.ttftMs, inputTokens: result.inputTokens, outputTokens: result.outputTokens, thoughtTokens: result.thoughtTokens, model: result.model,
      });

      if (!isSmallTalk || result.toolCalls > 0 || Boolean(recalledMemory) || activeTasks.length > 0 || systemTrigger) entry.hasSubstantiveContext = true;
      entry.turnsInSession += 1;
      entry.charsInSession += cleanInput.length + finalReply.length + persisted.length * 600;
      if (incomplete) await this.pool.resetScope(scopeId, 'incomplete turn');
      else if (shouldRotateSession(entry.turnsInSession, entry.charsInSession, this.slots)) {
        this.ctxMgr.compactScope(scopeId, false);
        try {
          const rot = await this.pool.rotateScope(scopeId);
          if (rot.oldSessionId) this.deps.memoryRecall?.clearSession(rot.oldSessionId);
          this.deps.eventBus.emit('chat.rotated', {
            oldSessionId: rot.oldSessionId ?? entry.handle.sessionId, newSessionId: rot.newSessionId, scopeId, reason: 'Context budget reached',
          });
        } catch { await this.pool.resetScope(scopeId, 'Context budget reached; compacted'); }
      }
      return finalReply;
    } catch (err) {
      this.verifiedCoordinator = false;
      if (this.pool.getEntry(scopeId) === entry) await this.pool.resetScope(scopeId, 'chat failed');
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      const failoverHit = !turn.retriedFailover && !this.turnCancelled && epoch === this.cancelEpoch
        && entry.handle.pin && /429|rate.?limit|quota|limit|401|403|overloaded|unavailable/i.test(message)
        ? this.deps.onChatFailover?.(entry.handle.pin, message, scopeId)
        : null;
      if (failoverHit) {
        entry.busy = false;
        return this.executeTurn({ ...turn, retriedFailover: true });
      }
      tracker.recordStep('inference', '推理异常', sessStartMs, message, undefined, 'error');
      tracker.finalize(engine, cleanInput, '', undefined, message, cleanInput);
      this.deps.eventBus.emit('chat.error', { sessionId: entry.handle.sessionId, scopeId, error: redactSecrets(message) });
      throw err;
    } finally {
      entry.busy = false;
      entry.lastUsedAt = Date.now();
      this.verifiedCoordinator = false; this.activeTurnScopeId = DEFAULT_CHAT_SCOPE;
      this.activeTurnMessageId = undefined;
      this.activeTurnMemoryLineage = undefined;
      this.ctxMgr.endTurn();
    }
  }

  private async handleL0Permission(req: PermissionRequest): Promise<PermissionDecision> {
    const allowedChatTools = this.deps.baseCapabilities?.length
      ? new Set(this.deps.baseCapabilities.filter((c) => c.lane !== 'task').map((c) => c.id.toLowerCase()))
      : DEFAULT_CHAT_INTERNAL_TOOLS;
    const lease = this.sessionLeases.get(req.sessionId);
    const trustedMemory = new Set(lease?.active && lease.mcpServer ? (lease.allowedTools ?? [])
      .filter(t => ['memory_recall','memory_timeline','memory_source','memory_reflect'].includes(t))
      .map(t => lease.mcpServer!.name.toLowerCase() + ':' + t) : []);
    const readRoots = this.deps.workspaceDir ? [this.deps.chatRoDir, this.deps.workspaceDir] : [this.deps.chatRoDir];
    const internal = internalToolName(req.toolName);
    if ((!internal || !requiresVerifiedCoordinator(internal,req.rawInput) || this.isVerifiedCoordinatorTurn()) && isL0ChatPermissionAllowed(req, allowedChatTools, new Set(), readRoots, this.deps.workspaceDir, this.deps.canonicalizePath, trustedMemory)) {
      const allowOpt = req.options.find((o) => o.kind === 'allow_once');
      if (allowOpt) return { outcome: 'selected', optionId: allowOpt.optionId };
    }
    this.deniedToolsInTurn.push(req.title || req.toolName);
    const rejectOpt = req.options.find((o) => o.kind === 'reject_once');
    return rejectOpt ? { outcome: 'selected', optionId: rejectOpt.optionId } : { outcome: 'cancelled', reason: 'L0 Chat Lane denies write/shell operations; use kith_dispatch_task.' };
  }
}
