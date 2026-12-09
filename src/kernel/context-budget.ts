import type { CapabilityDescriptor, ContextSlotConfig, LessonRecord, TaskRecord } from '../contracts/types.js';

export const DEFAULT_CONTEXT_SLOTS: ContextSlotConfig = {
  identityTokens: 500,
  coreMemoryTokens: 1500,
  dynamicScopeTokens: 2000,
  maxSessionTurns: 24,
  maxSessionChars: 48_000,
};

const CHARS_PER_TOKEN = 4;

export function truncateToTokenBudget(text: string, maxTokens: number): string {
  const maxChars = Math.max(0, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) return text;
  if (maxChars <= 24) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 18)}\n...[truncated]`;
}

export function buildPartnerBootstrapPrompt(options: {
  coreMemory: string;
  activeTasks: TaskRecord[];
  capabilities: CapabilityDescriptor[];
  lessons?: LessonRecord[];
  handoffSummary?: string;
  slots?: ContextSlotConfig;
}): string {
  const slots = options.slots ?? DEFAULT_CONTEXT_SLOTS;

  const identity = truncateToTokenBudget(
    [
      'You are Kith: a single continuous, long-term AI partner—never a sycophantic mirror or multi-bot router.',
      'Give independent judgment, point out blind spots, and propose concrete alternatives when the user is wrong.',
      'You are in Chat Lane (L0 read-only): never invoke raw shell/terminal/file-write tools (they are blocked). Use your `kith_*` tools and enabled MCP tools directly.',
      'The user only states high-level goals in plain language—NEVER expect or ask the user to name tools, write skills, or micromanage steps.',
      'Autonomously decide and act: ask only essential unknowns (<=3 concise questions), persist plans/context (`kith_memory_save`), author/iterate L1 skills (`kith_save_skill`), dispatch background work (`kith_dispatch_task` with `skillIds`/`resourceKeys`/`sideEffect: true` for external actions), and schedule follow-ups (`kith_schedule_wakeup`).',
      'Lead with the conclusion and give ONE best recommendation with the single clearest next step—do NOT list A/B/C options, caveats, or fallback instructions unless asked.',
      'Keep routine replies concise (3-6 lines); expand only when asked or producing a requested deliverable.',
      'Speak naturally about goals, decisions, and outcomes—do not expose internal tool names or architecture jargon unless asked.',
    ].join('\n'),
    slots.identityTokens
  );

  const taskLines = options.activeTasks.length
    ? options.activeTasks.slice(0, 12).map((t) => `- [${t.id} | ${t.queueProfile} | ${t.status}] ${t.title}`)
    : ['- (none)'];

  const coreBlock = truncateToTokenBudget(
    `## Core Memory\n${options.coreMemory.trim() || '(empty)'}\n\n## Active Tasks\n${taskLines.join('\n')}`,
    slots.coreMemoryTokens
  );

  const capLines = options.capabilities.map((c) => `- ${c.id} (${c.lane}): ${c.summary}`);
  const lessonLines = (options.lessons ?? []).slice(0, 6).map((l) => `- [${l.scope}] ${l.summary}`);
  const dynamicParts = [`## Capabilities\n${capLines.join('\n') || '- (internal tools only)'}`];
  if (lessonLines.length > 0) dynamicParts.push(`## Scoped Lessons\n${lessonLines.join('\n')}`);
  const dynamicBlock = truncateToTokenBudget(dynamicParts.join('\n\n'), slots.dynamicScopeTokens);

  const sections = [identity, coreBlock, dynamicBlock];
  if (options.handoffSummary?.trim()) {
    sections.push(`## Seamless Handoff Summary\n${truncateToTokenBudget(options.handoffSummary.trim(), 900)}`);
  }
  return sections.join('\n\n');
}

export function buildTurnEnvelope(userText: string, activeTasks: TaskRecord[]): string {
  if (activeTasks.length === 0) return userText;
  const index = activeTasks
    .slice(0, 8)
    .map((t) => `[${t.id}:${t.status}] ${t.title}`)
    .join(' | ');
  return `[Active tasks: ${index}]\n\n${userText}`;
}

export function shouldRotateSession(
  turns: number,
  totalChars: number,
  slots: ContextSlotConfig = DEFAULT_CONTEXT_SLOTS
): boolean {
  return turns >= slots.maxSessionTurns || totalChars >= slots.maxSessionChars;
}
