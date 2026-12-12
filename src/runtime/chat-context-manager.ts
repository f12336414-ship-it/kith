import {
  DEFAULT_CHAT_SCOPE,
  normalizeScopeId,
  parseWorkstreamScopeSlug,
  workstreamScopeId,
  type ChatScopeSummary,
  type CompactScopeResult,
  type ContextExpandInput,
  type ContextExpandResult,
  type ContextLookupPort,
  type ContextSearchInput,
} from '../contracts/context-types.js';
import type { MaintenancePort, MessageRepo } from '../contracts/ports.js';
import type { WorkstreamService } from './workstream-service.js';
import { formatWorkstreamHeader } from './workstream-context.js';
import type { ChatMessage, ContextSlotConfig, TaskReceipt } from '../contracts/types.js';
import {
  DEFAULT_CONTEXT_SLOTS,
  buildDeterministicScopeSummary,
  selectRecentTailByBudget,
} from '../kernel/context-budget.js';
import { redactSecrets, shouldOffloadArtifact } from '../kernel/dlp.js';
import { stripWorkstreamNextBlock } from './workstream-protocol.js';
import { runContextExpand, runContextSearch } from './chat-context-lookup.js';

const IDLE_SOFT_SPLIT_MS = 2 * 60 * 60 * 1000;
const SHORT_CONTINUATION_RE = /^(?:再试试|再试一次|重试|继续|好(?:的|呀|耶)?|按第|可以|行|为什么|怎么了|展开|看看|接着|然后呢|没问题|ok|continue|retry)/i;

export interface ChatContextManagerDeps {
  messageRepo: MessageRepo;
  maintenance: MaintenancePort;
  slots?: ContextSlotConfig;
  workstreams?: Pick<WorkstreamService, 'getWorkContext' | 'formatActiveSummary' | 'listScopeHeaders'>;
  findWorkstreamByTaskId?: (taskId: string) => string | null;
}

function isShortContinuationCue(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length <= 48 && SHORT_CONTINUATION_RE.test(trimmed);
}

export class ChatContextManager implements ContextLookupPort {
  private readonly slots: ContextSlotConfig;
  private activeScopeId = DEFAULT_CHAT_SCOPE;
  private activeTurnScopeId: string | null = null;

  constructor(private readonly deps: ChatContextManagerDeps) {
    this.slots = deps.slots ?? DEFAULT_CONTEXT_SLOTS;
  }

  beginTurn(scopeId: string): void {
    this.activeTurnScopeId = normalizeScopeId(scopeId);
  }

  endTurn(): void {
    this.activeTurnScopeId = null;
  }

  getActiveWorkstreamSlug(): string | undefined {
    return parseWorkstreamScopeSlug(this.activeTurnScopeId ?? undefined);
  }

  getActiveScopeId(): string {
    return this.activeScopeId;
  }

  setActiveScope(rawScopeId?: string): string {
    this.activeScopeId = normalizeScopeId(rawScopeId);
    return this.activeScopeId;
  }

  getScopeContext(rawScopeId?: string) {
    return this.deps.messageRepo.getScopeContext?.(normalizeScopeId(rawScopeId ?? this.activeScopeId)) ?? null;
  }

  resolveTurnScope(requestedScopeId: string | undefined, userText: string): { scopeId: string; softSplit: boolean } {
    const scopeId = normalizeScopeId(requestedScopeId ?? this.activeScopeId);
    if (scopeId !== DEFAULT_CHAT_SCOPE) return { scopeId, softSplit: false };

    const latest = this.deps.messageRepo.listRecent(1, DEFAULT_CHAT_SCOPE)[0];
    if (!latest) return { scopeId, softSplit: false };

    const lastMs = Date.parse(latest.createdAt);
    if (Number.isFinite(lastMs) && Date.now() - lastMs >= IDLE_SOFT_SPLIT_MS && !isShortContinuationCue(userText)) {
      this.startNewTopic(DEFAULT_CHAT_SCOPE);
      return { scopeId, softSplit: true };
    }
    return { scopeId, softSplit: false };
  }

  getHistory(limit = 50, rawScopeId?: string): ChatMessage[] {
    const scopeId = normalizeScopeId(rawScopeId ?? this.activeScopeId);
    return this.deps.messageRepo.listRecent(limit, scopeId);
  }

  private unsummarized(scopeId: string, limit: number, windowStartAt?: string, through?: string) {
    const rows = this.deps.messageRepo.listRecent(limit, scopeId, windowStartAt);
    return through ? rows.slice(rows.findIndex((m) => m.id === through) + 1) : rows;
  }

  buildScopeBootstrapData(scopeId: string, excludeMsgId?: string) {
    const cleanScope = normalizeScopeId(scopeId);
    const ctxState = this.deps.messageRepo.getScopeContext?.(cleanScope) ?? null;
    const rawHistory = this.unsummarized(cleanScope, 40, ctxState?.windowStartAt, ctxState?.summaryUpToMsgId).filter((m) => m.id !== excludeMsgId);
    const { selected } = selectRecentTailByBudget(rawHistory, this.slots.recentTailChars ?? 6000, 4, this.slots.singleMsgFoldChars ?? 1400);

    const slug = parseWorkstreamScopeSlug(cleanScope);
    const targetWs = slug ? this.deps.workstreams?.getWorkContext(slug) : undefined;
    const scopeHeader = targetWs
      ? `${formatWorkstreamHeader(targetWs)}\n- 在此工作会话中派发任务时关联 project="${targetWs.slug}"。`
      : slug
        ? `## Active Workstream Scope: ${slug}\n- 说明: 工作文档尚未创建或已归档，请围绕 ${slug} 推进。`
        : '## Active Scope: 总对话 (main)\n- 说明: 处理日常对话、一次性提问与全局调度。需要跨工作查旧对话请先指定目标工作。';

    const overview = slug ? '' : this.deps.workstreams?.formatActiveSummary();
    return {
      scopeHeader,
      scopeSummary: ctxState?.summaryText || undefined,
      recentConversation: selected,
      recentScopesIndex: overview && overview !== 'none' ? `活跃长期工作: ${overview}` : '',
    };
  }

  startNewTopic(rawScopeId = DEFAULT_CHAT_SCOPE): { scopeId: string; windowStartAt: string } {
    const scopeId = normalizeScopeId(rawScopeId);
    const now = new Date().toISOString();
    const through = this.deps.messageRepo.listRecent(1, scopeId)[0]?.id;
    this.deps.messageRepo.saveScopeContext?.({ scopeId, summaryText: '', summaryUpToMsgId: through, windowStartAt: now, updatedAt: now });
    return { scopeId, windowStartAt: now };
  }

  clearScopeSummary(rawScopeId?: string): { scopeId: string; cleared: boolean } {
    const scopeId = normalizeScopeId(rawScopeId ?? this.activeScopeId);
    const existing = this.deps.messageRepo.getScopeContext?.(scopeId);
    this.deps.messageRepo.saveScopeContext?.({
      scopeId, summaryText: '', windowStartAt: existing?.windowStartAt, updatedAt: new Date().toISOString(),
    });
    return { scopeId, cleared: true };
  }

  compactScope(rawScopeId?: string, forceAllBeforeLast = false): CompactScopeResult {
    const scopeId = normalizeScopeId(rawScopeId ?? this.activeScopeId);
    const existing = this.deps.messageRepo.getScopeContext?.(scopeId);
    const allMsgs = this.unsummarized(scopeId, 100, existing?.windowStartAt, existing?.summaryUpToMsgId);

    const minKeep = forceAllBeforeLast ? 2 : 4;
    const { selected, dropped } = selectRecentTailByBudget(allMsgs, this.slots.recentTailChars ?? 6000, minKeep, this.slots.singleMsgFoldChars ?? 1400);
    const toCompact = dropped.length > 0 ? dropped : (forceAllBeforeLast && allMsgs.length > 2 ? allMsgs.slice(0, -2) : []);
    const now = new Date().toISOString();
    if (toCompact.length === 0) {
      return { ok: true, scopeId, compactedMessages: 0, keptMessages: selected.length, summaryText: existing?.summaryText ?? '', updatedAt: existing?.updatedAt ?? now };
    }

    const summaryText = buildDeterministicScopeSummary(toCompact, existing?.summaryText ?? '');
    this.deps.messageRepo.saveScopeContext?.({
      scopeId, summaryText, summaryUpToMsgId: toCompact[toCompact.length - 1].id, windowStartAt: existing?.windowStartAt, updatedAt: now,
    });
    return {
      ok: true, scopeId, compactedMessages: toCompact.length,
      keptMessages: forceAllBeforeLast && dropped.length === 0 ? Math.min(2, allMsgs.length) : selected.length,
      summaryText, updatedAt: now,
    };
  }

  listScopes(): ChatScopeSummary[] {
    const statMap = new Map((this.deps.messageRepo.listScopeStats?.() ?? []).map((s) => [s.scopeId, s]));
    const mainCtx = this.deps.messageRepo.getScopeContext?.(DEFAULT_CHAT_SCOPE);
    const mainStat = statMap.get(DEFAULT_CHAT_SCOPE);
    const out: ChatScopeSummary[] = [{
      scopeId: DEFAULT_CHAT_SCOPE, kind: 'main', title: '总对话',
      messageCount: mainStat?.messageCount ?? 0, lastMessageAt: mainStat?.lastMessageAt,
      hasSummary: Boolean(mainCtx?.summaryText), summaryUpdatedAt: mainCtx?.updatedAt, active: this.activeScopeId === DEFAULT_CHAT_SCOPE,
    }];

    for (const ws of this.deps.workstreams?.listScopeHeaders() ?? []) {
      if (ws.status === 'archived') continue;
      const scopeId = workstreamScopeId(ws.slug);
      const st = statMap.get(scopeId);
      const ctx = this.deps.messageRepo.getScopeContext?.(scopeId);
      out.push({
        scopeId, kind: 'workstream', title: ws.title, status: ws.status, nextStep: ws.nextStep,
        messageCount: st?.messageCount ?? 0, lastMessageAt: st?.lastMessageAt ?? ws.updatedAt,
        hasSummary: Boolean(ctx?.summaryText), summaryUpdatedAt: ctx?.updatedAt, active: this.activeScopeId === scopeId,
      });
    }
    return out;
  }

  recordTaskReceiptToScope(receipt: TaskReceipt, rawOutput?: string): string | null {
    const slug = parseWorkstreamScopeSlug(receipt.scopeId) ?? this.deps.findWorkstreamByTaskId?.(receipt.taskId);
    if (!slug) return null;
    const scopeId = workstreamScopeId(slug);
    const id = `task-receipt-${receipt.taskId}`;
    if (this.deps.messageRepo.getById?.(id)) return scopeId;
    const header = `[后台任务回执 ${receipt.taskId} | ${receipt.status}]`;
    const answer = rawOutput && receipt.status === 'done' ? stripWorkstreamNextBlock(rawOutput) : '';
    const issues = receipt.platformIssues?.map(s => `【${s.platform}·${s.status === 'blocked' ? '受阻' : '失败'}】${s.detail}`).join('\n');
    const body = answer && issues ? issues + '\n\n' + answer : answer || receipt.summary;
    const full = redactSecrets(header + '\n\n' + body);
    const artifactPath = receipt.artifactPath ?? (shouldOffloadArtifact(full)
      ? this.deps.maintenance.offloadArtifact(receipt.taskId, 'receipt.md', redactSecrets(body)) : undefined);
    this.deps.messageRepo.append({
      id, sessionId: 'task-receipt', scopeId, role: 'system',
      content: artifactPath ? redactSecrets(header + '\n\n' + receipt.summary) : full,
      artifactPath, createdAt: receipt.finishedAt || new Date().toISOString(),
    }, full);
    return scopeId;
  }

  searchContext(input: ContextSearchInput) {
    return runContextSearch(this.deps.messageRepo, this.activeTurnScopeId ?? this.activeScopeId, input);
  }

  expandContext(input: ContextExpandInput): Promise<ContextExpandResult> {
    return runContextExpand(this.deps.messageRepo, this.deps.maintenance, { ...input, scopeId: input.scopeId ?? this.activeTurnScopeId ?? this.activeScopeId });
  }
}
