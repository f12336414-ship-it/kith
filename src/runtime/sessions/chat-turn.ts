import { buildPartnerBootstrapPrompt, buildTurnEnvelope, formatScopeConstraintsSection } from '../../kernel/context-budget.js';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { MemoryDelegationLineage } from '../../contracts/memory-delegation-types.js';
import type { AcpMcpServerConfig, ContextSlotConfig, PermissionDecision, PermissionRequest } from '../../contracts/types.js';
import type { ChatContextManager } from './chat-context-manager.js';
import type { AgentEnginePort, AgentSessionHandle, CapabilityServerPort, ProjectMemoryPort, PromptLoaderPort, TaskQueryPort } from '../../contracts/ports.js';
import type { PersonaSettings } from '../../contracts/settings-types.js';
import type { DelegatedMemoryLease, MemoryDelegationManager } from '../memory/memory-delegation-manager.js';
import { combineTurns } from '../model-turn.js';
import { createHash } from 'node:crypto';
import type { AgentPromptResult, MaintenancePort, MessageRepo } from '../../contracts/ports.js';
import type { CapabilityDescriptor, ChatAttachmentInput } from '../../contracts/types.js';
import { redactSecrets, shouldOffloadArtifact } from '../../kernel/dlp.js';
import type { WarmSessionEntry } from './chat-session-pool.js';
import type { ChatTurnTracker } from './chat-trace.js';

export interface ChatTurnOptions {
  /** Set by paired owner ingress only, never from the message body or a tool. */
  ownerInput?: boolean;
  taskId?: string;
  requestId?: string;
  scopeId?: string;
  attachments?: ChatAttachmentInput[];
  systemTrigger?: boolean;
  historyContent?: string;
}

export interface QueuedTurn extends ChatTurnOptions {
  userMsgId: string;
  assistantMsgId: string;
  scopeId: string;
  cleanInput: string;
  attachments: ChatAttachmentInput[];
  epoch: number;
  retriedFailover?: boolean;
}

const digestCapability = (summary: string) => createHash('sha256').update(summary).digest('hex').slice(0, 16);

function diffDynCapabilities(prev: Map<string, string>, nextCaps: CapabilityDescriptor[]): string | undefined {
  const changed: string[] = [];
  for (const c of nextCaps) {
    const h = digestCapability(c.summary);
    if (prev.get(c.id) !== h) {
      prev.set(c.id, h);
      changed.push(`${c.id}: ${c.summary}`);
    }
  }
  return changed.length > 0 ? changed.join('; ') : undefined;
}

export async function recoverEmptyReply(deniedTools: string[], userName: string | undefined,
  entry: WarmSessionEntry, cleanInput: string, dynCaps: CapabilityDescriptor[], prev: AgentPromptResult,
  callbacks: { onTextDelta: (d: string) => void; onThoughtDelta: (d: string) => void; onToolUpdate: (i: string, t: string, s: string) => void },
  tracker: ChatTurnTracker
): Promise<AgentPromptResult> {
  const recStart = tracker.emitRunning('recovery', 'L0 拦截后自动续答', deniedTools[0] || 'empty output');
  const capNote = dynCaps.map((c) => `${c.id}: ${c.summary}`).join(' | ') || 'none';
  const deniedNote = deniedTools.length ? `Blocked tool(s): ${deniedTools.join('; ')}. ` : '';
  const voiceNote = userName ? `Address user as "${userName}". ` : '';
  const next = await entry.handle.prompt(
    `${deniedNote}${voiceNote}Do NOT call any shell, terminal, filesystem, or external tools. Current live runtime capabilities: ${capNote}. Answer directly in Chinese: ${cleanInput}`,
    callbacks
  );
  tracker.recordStep('recovery', '续答完成', recStart, `${next.durationMs}ms`);
  return combineTurns(prev, next);
}

// Keep a possibly incomplete credential, including a multiline PEM block, out of SSE.
export function redactedStream(emit: (delta: string) => void) {
  let pending = '';
  function flush() {
    if (pending) emit(redactSecrets(pending));
    pending = '';
  }
  function push(chunk: string) {
    pending += chunk;
    if (pending.lastIndexOf('-----BEGIN') > pending.lastIndexOf('-----END')) return;
    let last = pending.length;
    const boundary = last - chunk.length;
    while (last > boundary && !/[\s\u3400-\u9fff，。？！、：]/.test(pending[last - 1])) last--;
    if (last === boundary) return;
    if (last <= 0) return;
    const complete = pending.slice(0, last);
    if (/-----BEGIN[ A-Z]*$/.test(complete)) return;
    if (/\b(?:api[_-]?key|auth[_-]?token|token|secret|password|passwd)\s*[:=]\s*['"]?[^\s'"]*$/i.test(complete)) return;
    if (/(?:bearer|api[_-]?key|auth[_-]?token|token|secret|password|passwd)\s*[:=]?\s*$/i.test(complete)) return;
    emit(redactSecrets(complete));
    pending = pending.slice(last);
  }
  return { push, flush };
}

export function saveChatReply(deps: { messageRepo: MessageRepo; maintenance: MaintenancePort },
  sessionId: string, scopeId: string, assistantMsgId: string, safeReply: string, turnId?: string, memoryLineage?: MemoryDelegationLineage): string {
  const finalReply = deps.maintenance.rewriteInlineImages ? deps.maintenance.rewriteInlineImages(safeReply, assistantMsgId) : safeReply;
  const artifactPath = shouldOffloadArtifact(finalReply) ? deps.maintenance.offloadArtifact(sessionId, `${assistantMsgId}.md`, finalReply) : undefined;
  deps.messageRepo.append({
    id: assistantMsgId, sessionId, scopeId, role: 'assistant', turnId, ...(memoryLineage ? { memoryLineage } : {}),
    content: artifactPath ? `${finalReply.slice(0, 1200)}\n\n[Full output offloaded to ${artifactPath}]` : finalReply, artifactPath, createdAt: new Date().toISOString(),
  }, finalReply);
  return finalReply;
}

export async function openChatSessionHandle(
  deps: {
    chatRoDir: string;
    engine: AgentEnginePort;
    capabilityServer: CapabilityServerPort;
    getChatExternalMcps?: () => AcpMcpServerConfig[];
    resolveWorkId?: (slug: string) => string | undefined;
    memoryDelegation?: Pick<MemoryDelegationManager, 'openForChatSession'>;
  },
  scopeId: string,
  onPermission: (req: PermissionRequest) => Promise<PermissionDecision>,
  sessionLeases: Map<string, DelegatedMemoryLease>,
): Promise<AgentSessionHandle> {
  const wsSlug = parseWorkstreamScopeSlug(scopeId);
  const lease = deps.memoryDelegation
    ? await deps.memoryDelegation.openForChatSession({
        scopeId,
        workId: wsSlug ? deps.resolveWorkId?.(wsSlug) : undefined,
        agentLabel: deps.engine.name,
      })
    : undefined;
  const mcpServers = [
    deps.capabilityServer.getMcpServerConfig('chat'),
    ...(deps.getChatExternalMcps?.() ?? []),
    ...(lease?.active && lease.mcpServer ? [lease.mcpServer] : []),
  ];
  try {
    const handle = await deps.engine.createSession({ lane: 'chat', scopeId, cwd: deps.chatRoDir, mcpServers, onPermission });
    if (lease) sessionLeases.set(handle.sessionId, lease);
    const origClose = handle.close.bind(handle);
    return {
      ...handle,
      close: async () => {
        sessionLeases.delete(handle.sessionId);
        try { await origClose(); } finally { await lease?.release(); }
      },
    };
  } catch (err) {
    await lease?.release();
    throw err;
  }
}

interface PromptSources {
  memory: Pick<ProjectMemoryPort, 'readCore' | 'listLessons'>;
  getPersona?: () => PersonaSettings | undefined;
  prompts?: PromptLoaderPort;
  baseCapabilities?: CapabilityDescriptor[];
  memoryRecall?: unknown;
  memoryDelegation?: unknown;
  isMemoryServiceEnabled?: () => boolean;
}

export function buildChatPrompt(deps: PromptSources, ctxMgr: ChatContextManager, slots: ContextSlotConfig,
  entry: WarmSessionEntry, userMsgId: string, cleanInput: string, activeTasks: ReturnType<TaskQueryPort['listActiveTasks']>, dynCaps: CapabilityDescriptor[],
  recalledMemory?: string | null) {
  const persona = deps.getPersona?.();
  if (!entry.seeded) {
    for (const c of dynCaps) entry.lastCapSummaries.set(c.id, digestCapability(c.summary));
    const promptBundle = deps.prompts?.load();
    const { scopeConstraints, ...staticScopeData } = ctxMgr.buildScopeBootstrapData(entry.scopeId, userMsgId, cleanInput);
    const memoryServiceEnabled = deps.isMemoryServiceEnabled
      ? deps.isMemoryServiceEnabled()
      : Boolean(deps.memoryRecall || deps.memoryDelegation);
    const bootstrap = buildPartnerBootstrapPrompt({
      identity: promptBundle?.identity, workflows: promptBundle?.workflows,
      ...(memoryServiceEnabled ? {} : { coreMemory: deps.memory.readCore() }),
      activeTasks, capabilities: [...(deps.baseCapabilities ?? []), ...dynCaps], lessons: deps.memory.listLessons()
        .filter((l) => !l.supersededBy && l.status !== 'retired' && ['general', entry.scopeId, parseWorkstreamScopeSlug(entry.scopeId)].includes(l.scope)),
      ...staticScopeData, slots, persona,
    });
    entry.seeded = true;
    entry.hadActiveTasks = activeTasks.length > 0;
    const coldConstraintBlock = formatScopeConstraintsSection(scopeConstraints, cleanInput, 500);
    const ephemeralPrefix = [coldConstraintBlock, recalledMemory?.trim()].filter(Boolean).join('\n\n');
    const prefixBlock = ephemeralPrefix ? `${ephemeralPrefix}\n\n` : '';
    const turnEnv = buildTurnEnvelope(cleanInput, [], persona);
    return { payload: `${bootstrap}\n\n---\n\n${prefixBlock}User: ${turnEnv}`, historyPayload: `${bootstrap}\n\n---\n\nUser: ${turnEnv}`, isBootstrap: true };
  }
  const warmConstraints = ctxMgr.getActiveScopeConstraints(entry.scopeId);
  const warmConstraintBlock = formatScopeConstraintsSection(warmConstraints, cleanInput, 500);
  const ephemeralPrefix = [warmConstraintBlock, recalledMemory?.trim()].filter(Boolean).join('\n\n');
  const prefixBlock = ephemeralPrefix ? `${ephemeralPrefix}\n\n` : '';
  const deltaNote = diffDynCapabilities(entry.lastCapSummaries, dynCaps);
  const notifyNoActiveTasks = activeTasks.length === 0 && Boolean(entry.hadActiveTasks);
  entry.hadActiveTasks = activeTasks.length > 0;
  const turnEnv = buildTurnEnvelope(cleanInput, activeTasks, persona, deltaNote, notifyNoActiveTasks);
  return { payload: `${prefixBlock}${turnEnv}`, historyPayload: turnEnv, isBootstrap: false };
}

export async function runChatSlashCommand(
  cleanInput: string, scopeId: string, userMsgId: string, defaultScope: string,
  actions: { startNewTopic: (s: string) => Promise<unknown>; compactScope: (s: string, f: boolean) => Promise<{ compactedMessages: number; keptMessages: number }>; emitDone: (msgId: string, scopeId: string, content: string) => void },
): Promise<string | null> {
  let reply: string | null = null;
  if (cleanInput === '/new') {
    await actions.startNewTopic(scopeId);
    reply = `已开启新话题（${scopeId === defaultScope ? '总对话' : scopeId}），后续对话不再携带上一话题历史。`;
  } else if (cleanInput === '/compact') {
    const res = await actions.compactScope(scopeId, true);
    reply = res.compactedMessages > 0
      ? `已完成上下文压缩：归档整理了 ${res.compactedMessages} 条较早消息，保留最近 ${res.keptMessages} 条原文。`
      : `当前会话仅 ${res.keptMessages} 条近期消息，无需压缩。`;
  }
  if (reply !== null) actions.emitDone(userMsgId, scopeId, reply);
  return reply;
}
