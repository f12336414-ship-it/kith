import { buildPartnerBootstrapPrompt, buildTurnEnvelope } from '../kernel/context-budget.js';
import { parseWorkstreamScopeSlug } from '../contracts/context-types.js';
import type { ContextSlotConfig } from '../contracts/types.js';
import type { ChatContextManager } from './chat-context-manager.js';
import type { ProjectMemoryPort, PromptLoaderPort, TaskQueryPort } from '../contracts/ports.js';
import type { PersonaSettings } from '../contracts/settings-types.js';
import { combineTurns } from './model-turn.js';
import { createHash } from 'node:crypto';
import type { AgentPromptResult, MaintenancePort, MessageRepo } from '../contracts/ports.js';
import type { CapabilityDescriptor, ChatAttachmentInput } from '../contracts/types.js';
import { redactSecrets, shouldOffloadArtifact } from '../kernel/dlp.js';
import type { WarmSessionEntry } from './chat-session-pool.js';
import type { ChatTurnTracker } from './chat-trace.js';

export interface ChatTurnOptions {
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
  sessionId: string, scopeId: string, assistantMsgId: string, safeReply: string): string {
  const finalReply = deps.maintenance.rewriteInlineImages ? deps.maintenance.rewriteInlineImages(safeReply, assistantMsgId) : safeReply;
  const artifactPath = shouldOffloadArtifact(finalReply) ? deps.maintenance.offloadArtifact(sessionId, `${assistantMsgId}.md`, finalReply) : undefined;
  deps.messageRepo.append({
    id: assistantMsgId, sessionId, scopeId, role: 'assistant',
    content: artifactPath ? `${finalReply.slice(0, 1200)}\n\n[Full output offloaded to ${artifactPath}]` : finalReply, artifactPath, createdAt: new Date().toISOString(),
  }, finalReply);
  return finalReply;
}

interface PromptSources {
  memory: Pick<ProjectMemoryPort, 'readCore' | 'listLessons'>;
  getPersona?: () => PersonaSettings | undefined;
  prompts?: PromptLoaderPort;
  baseCapabilities?: CapabilityDescriptor[];
}

export function buildChatPrompt(deps: PromptSources, ctxMgr: ChatContextManager, slots: ContextSlotConfig,
  entry: WarmSessionEntry, userMsgId: string, cleanInput: string, activeTasks: ReturnType<TaskQueryPort['listActiveTasks']>, dynCaps: CapabilityDescriptor[]) {
  const persona = deps.getPersona?.();
  if (!entry.seeded) {
    for (const c of dynCaps) entry.lastCapSummaries.set(c.id, digestCapability(c.summary));
    const promptBundle = deps.prompts?.load();
    const scopeData = ctxMgr.buildScopeBootstrapData(entry.scopeId, userMsgId);
    const bootstrap = buildPartnerBootstrapPrompt({
      identity: promptBundle?.identity, workflows: promptBundle?.workflows, coreMemory: deps.memory.readCore(),
      activeTasks, capabilities: [...(deps.baseCapabilities ?? []), ...dynCaps], lessons: deps.memory.listLessons()
        .filter((l) => !l.supersededBy && l.status !== 'retired' && ['general', entry.scopeId, parseWorkstreamScopeSlug(entry.scopeId)].includes(l.scope)),
      ...scopeData, slots, persona,
    });
    entry.seeded = true;
    return { payload: `${bootstrap}\n\n---\n\nUser: ${buildTurnEnvelope(cleanInput, activeTasks, persona)}`, isBootstrap: true };
  }
  const deltaNote = diffDynCapabilities(entry.lastCapSummaries, dynCaps);
  return { payload: buildTurnEnvelope(cleanInput, activeTasks, persona, deltaNote), isBootstrap: false };
}
