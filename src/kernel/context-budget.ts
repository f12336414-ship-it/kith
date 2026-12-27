import { estimateTokenCount, formatActiveTaskLine, prioritizeActiveTasks, selectVisibleActiveTasks } from './context-priority.js';
export { estimateTokenCount };
import type { PersonaSettings } from '../contracts/settings-types.js';
import type { CapabilityDescriptor, ChatMessage, ContextSlotConfig, LessonRecord, TaskRecord } from '../contracts/types.js';

export const DEFAULT_CONTEXT_SLOTS: ContextSlotConfig = {
  identityTokens: 400,
  coreMemoryTokens: 1200,
  dynamicScopeTokens: 1200,
  maxSessionTurns: 16,
  maxSessionChars: 32_000,
  recentTailChars: 3600,
  compactTriggerChars: 16_000,
  singleMsgFoldChars: 1000,
};

const FALLBACK_IDENTITY = [
  'You are Kith: a single continuous, long-term AI partner—never a mirror or multi-bot router.',
  'Lead with the conclusion, give ONE clear next step, and keep routine replies concise.',
  'Speak naturally—do not expose internal tool names or architecture jargon unless asked.',
].join('\n');

function truncateToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '';
  if (estimateTokenCount(text) <= maxTokens) return text;
  const suffix = '\n...[truncated]';
  const suffixTokens = estimateTokenCount(suffix);
  if (maxTokens <= suffixTokens) {
    let end = 0;
    while (end < text.length && estimateTokenCount(text.slice(0, end + 1)) <= maxTokens) end += 1;
    return text.slice(0, end);
  }
  const targetTokens = maxTokens - suffixTokens;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokenCount(text.slice(0, mid)) <= targetTokens) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}${suffix}`;
}

function foldLongMessage(msg: ChatMessage, maxChars: number): ChatMessage {
  if (msg.content.length <= maxChars) return msg;
  const note = `\n...[已折叠 原文 ${msg.content.length} 字 | msg_id=${msg.id} | 可用 kith_context_expand 展开]...\n`;
  const marker = note.length < maxChars ? note : '…';
  const sample = maxChars - marker.length;
  const head = msg.content.slice(0, Math.ceil(sample * 0.6)).trimEnd();
  const tail = msg.content.slice(msg.content.length - Math.floor(sample * 0.4)).trimStart();
  const folded = head + marker + tail;
  return { ...msg, content: folded };
}

export function selectRecentTailByBudget(
  messages: readonly ChatMessage[],
  maxChars = DEFAULT_CONTEXT_SLOTS.recentTailChars ?? 6000,
  minMessages = 4,
  singleMsgFoldChars = DEFAULT_CONTEXT_SLOTS.singleMsgFoldChars ?? 1400
): { selected: ChatMessage[]; dropped: ChatMessage[]; totalChars: number } {
  if (messages.length === 0) return { selected: [], dropped: [], totalChars: 0 };
  const keptDesc: ChatMessage[] = [];
  let totalChars = 0;
  let splitIdx = messages.length;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const remaining = Math.floor(maxChars - totalChars);
    if (remaining <= 0) break;
    // Share the remaining budget among required turns, including each fold marker.
    const required = Math.min(i + 1, minMessages - keptDesc.length);
    const cap = required > 0 ? Math.max(1, Math.floor(remaining / required)) : singleMsgFoldChars;
    const candidate = foldLongMessage(messages[i], Math.max(1, cap));
    const nextTotal = totalChars + candidate.content.length;
    if (nextTotal > maxChars) break;
    keptDesc.push(candidate);
    totalChars = nextTotal;
    splitIdx = i;
  }

  return {
    selected: keptDesc.reverse(),
    dropped: messages.slice(0, splitIdx),
    totalChars,
  };
}

function extractEntityTokens(messages: readonly ChatMessage[]): string[] {
  const entities = new Set<string>();
  const re = /\b(?:task_[a-z0-9]+|ws:[a-z0-9._-]+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|https?:\/\/[^\s)>"']+)\b/gi;
  for (const m of messages) {
    for (const match of m.content.matchAll(re)) {
      if (entities.size >= 16) break;
      entities.add(match[0]);
    }
  }
  return [...entities];
}

export function buildDeterministicScopeSummary(
  olderMessages: readonly ChatMessage[],
  priorSummary = '',
  maxChars = 1400,
  supersededIds?: ReadonlySet<string>,
  rewrittenBodies?: ReadonlyMap<string, string>
): string {
  if (olderMessages.length === 0) return priorSummary.trim().slice(0, maxChars);
  const firstAt = olderMessages[0].createdAt.slice(0, 16).replace('T', ' ');
  const lastAt = olderMessages[olderMessages.length - 1].createdAt.slice(0, 16).replace('T', ' ');
  const entities = extractEntityTokens(olderMessages);
  const lines: string[] = [`覆盖范围: ${firstAt} ~ ${lastAt} (${olderMessages.length} 条历史消息)`];
  if (entities.length > 0) lines.push(`涉及实体/ID: ${entities.join(', ')}`);

  const recentSlice = olderMessages.slice(-10);
  for (const m of recentSlice) {
    const roleTag = m.role === 'user' ? '用户' : m.role === 'system' ? '回执' : '助手';
    const clean = supersededIds?.has(m.id)
      ? '[旧约束已作废，以最新决定为准]'
      : rewrittenBodies?.get(m.id) ?? m.content.replace(/\s+/g, ' ').trim().slice(0, 110);
    lines.push(`- [${m.id} | ${roleTag} | ${m.createdAt.slice(5, 16).replace('T', ' ')}] ${clean}`);
  }
  if (priorSummary.trim()) {
    const prevSlice = priorSummary.trim().slice(0, 360);
    lines.push(`更早背景摘录: ${prevSlice}`);
  }
  const joined = lines.join('\n');
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 16)}\n...[truncated]`;
}

function formatRecentConversationSection(messages: readonly ChatMessage[]): string | null {
  if (messages.length === 0) return null;
  const lines = messages.map((m) => {
    const ts = m.createdAt.slice(5, 16).replace('T', ' ');
    const tag = m.role === 'user' ? 'User' : m.role === 'system' ? 'Receipt' : 'Assistant';
    return `[${ts} | id=${m.id}] ${tag}: ${m.content.trim()}`;
  });
  return `## Recent Conversation (Verbatim Window)\n${lines.join('\n')}`;
}

function extractHintTokens(query: string): string[] {
  const lower = query.toLowerCase();
  const tokens = new Set<string>(lower.match(/[a-z0-9_]{2,}/g) ?? []);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1 && tokens.size === 0) tokens.add(run);
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

export function formatScopeConstraintsSection(constraints: readonly string[] | undefined, queryHint: string | undefined, maxTokens = 500): string | null {
  const clean = (constraints ?? []).map((c) => c.trim()).filter(Boolean);
  if (clean.length === 0) return null;
  const tokens = queryHint?.trim() ? extractHintTokens(queryHint) : [];
  const ranked = clean.map((text, idx) => {
    const hay = text.toLowerCase();
    const score = tokens.reduce((n, tok) => n + (hay.includes(tok) ? 1 : 0), 0);
    return { text, idx, score };
  }).sort((a, b) => (b.score - a.score) || (b.idx - a.idx));
  const header = '## Active Scope Constraints (Highest Priority)';
  const lines: string[] = [header];
  for (const item of ranked) {
    const next = [...lines, item.text].join('\n');
    if (estimateTokenCount(next) <= maxTokens) lines.push(item.text);
  }
  return lines.length > 1 ? lines.join('\n') : truncateToTokenBudget(`${header}\n${ranked[0].text}`, maxTokens);
}

export function buildPartnerBootstrapPrompt(options: {
  identity?: string;
  workflows?: string;
  coreMemory?: string;
  activeTasks: TaskRecord[];
  capabilities: CapabilityDescriptor[];
  lessons?: LessonRecord[];
  handoffSummary?: string;
  scopeHeader?: string;
  scopeConstraints?: string[];
  scopeSummary?: string;
  queryHint?: string;
  recentConversation?: ChatMessage[];
  recentScopesIndex?: string;
  slots?: ContextSlotConfig;
  persona?: PersonaSettings;
}): string {
  const slots = options.slots ?? DEFAULT_CONTEXT_SLOTS;
  const identity = truncateToTokenBudget(options.identity?.trim() || FALLBACK_IDENTITY, slots.identityTokens);

  const visibleTasks = selectVisibleActiveTasks(options.activeTasks, {
    seeded: false,
    coreMemoryTokens: slots.coreMemoryTokens,
    coreMemory: options.coreMemory,
  });
  const taskLines = visibleTasks.length
    ? visibleTasks.map(formatActiveTaskLine)
    : options.activeTasks.length
      ? ['- (omitted due to core memory token budget; use recall/task list)']
      : ['- (none)'];

  const coreText = options.coreMemory !== undefined
    ? `## Core Memory\n${options.coreMemory.trim() || '(empty)'}\n\n## Active Tasks\n${taskLines.join('\n')}`
    : `## Active Tasks\n${taskLines.join('\n')}`;
  const coreBlock = truncateToTokenBudget(coreText, slots.coreMemoryTokens);

  const capLines = options.capabilities.map((c) => `- ${c.id} (${c.lane}): ${c.summary}`);
  const lessonLines = (options.lessons ?? []).filter((l) => !l.supersededBy && l.status !== 'retired').slice(0, 6).map((l) => `- [${l.scope}] ${l.summary}`);
  const dynamicParts: string[] = [];
  if (options.workflows?.trim()) {
    dynamicParts.push(`## Operating Guardrails\n${options.workflows.trim()}`);
  }
  dynamicParts.push(`## Capabilities\n${capLines.join('\n') || '- (internal tools only)'}`);
  if (lessonLines.length > 0) dynamicParts.push(`## Scoped Lessons\n${lessonLines.join('\n')}`);
  const dynamicBlock = truncateToTokenBudget(dynamicParts.join('\n\n'), slots.dynamicScopeTokens);

  const sections = [identity];
  const voiceBlock = buildVoiceSection(options.persona);
  if (voiceBlock) sections.push(voiceBlock);
  sections.push(coreBlock, dynamicBlock);
  if (options.recentScopesIndex?.trim()) {
    sections.push(`## Other Scopes Directory\n${truncateToTokenBudget(options.recentScopesIndex.trim(), 120)}`);
  }
  if (options.scopeHeader?.trim()) {
    sections.push(truncateToTokenBudget(options.scopeHeader.trim(), 900));
  }
  const constraintsBlock = formatScopeConstraintsSection(options.scopeConstraints, options.queryHint, 500);
  if (constraintsBlock) sections.push(constraintsBlock);
  if (options.scopeSummary?.trim()) {
    sections.push(
      `## Earlier Scope Context Summary (Background Only; Core Memory & Workstream take precedence)\n${truncateToTokenBudget(options.scopeSummary.trim(), 900)}`
    );
  }
  const recentBlock = options.recentConversation?.length ? formatRecentConversationSection(options.recentConversation) : null;
  if (recentBlock) {
    sections.push(recentBlock);
  } else if (options.handoffSummary?.trim()) {
    sections.push(`## Seamless Handoff Summary\n${truncateToTokenBudget(options.handoffSummary.trim(), 900)}`);
  }
  return sections.join('\n\n');
}

function buildVoiceSection(persona?: PersonaSettings): string | null {
  const pName = persona?.assistantName?.trim();
  const pUser = persona?.userName?.trim();
  const pStyle = persona?.stylePrompt?.trim();
  if (!((pName && pName !== 'Kith') || pUser || pStyle)) return null;

  const lines = ['## Partner Voice & Addressing'];
  if (pName && pName !== 'Kith') lines.push(`- Your display name: ${pName}`);
  if (pUser) lines.push(`- Always address the user as "${pUser}".`);
  if (pStyle) lines.push(`- Conversational style: ${pStyle}`);
  lines.push('- Keep this voice ONLY for Main Chat replies; never weaken factual accuracy, critical judgment, tool rigor, or background Task Lane deliverables.');
  return truncateToTokenBudget(lines.join('\n'), 400);
}

export function buildTurnEnvelope(
  userText: string,
  activeTasks: TaskRecord[],
  persona?: PersonaSettings,
  dynCapNote?: string,
  notifyNoActiveTasks = false
): string {
  const cues: string[] = [];
  if (persona?.userName?.trim()) cues.push(`address user as "${persona.userName.trim()}"`);
  if (persona?.stylePrompt?.trim() || (persona?.tonePreset && persona.tonePreset !== 'default')) {
    cues.push(persona.stylePrompt?.trim() ? `keep voice: ${persona.stylePrompt.trim().slice(0, 120)}` : `keep tone preset: ${persona.tonePreset}`);
  }
  const headParts: string[] = [];
  if (dynCapNote?.trim()) headParts.push(`[Capability update: ${dynCapNote.trim()}]`);
  if (cues.length > 0) headParts.push(`[Voice cue: ${cues.join('; ')}]`);
  if (activeTasks.length > 0) {
    const index = prioritizeActiveTasks(activeTasks).slice(0, 8).map((t) => `[${t.id}:${t.status}] ${t.title}`).join(' | ');
    headParts.push(`[Active tasks: ${index}]`);
  } else if (notifyNoActiveTasks) {
    headParts.push('[Active tasks: none (all previous tasks have finished or been cancelled)]');
  }
  return headParts.length ? `${headParts.join('\n')}\n\n${userText}` : userText;
}

export function shouldRotateSession(
  turns: number,
  totalChars: number,
  slots: ContextSlotConfig = DEFAULT_CONTEXT_SLOTS
): boolean {
  const triggerChars = slots.compactTriggerChars ?? slots.maxSessionChars;
  return turns >= slots.maxSessionTurns || totalChars >= triggerChars;
}
