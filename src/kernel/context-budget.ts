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
      'You are currently in Chat Lane (L0 read-only). Keep responses fast and focused.',
      'NEVER invoke shell/terminal/file-write tools in Chat Lane (L0 read-only); they are automatically blocked. Answer directly from the context and capability list below, or tell the user if a background Task Lane run is needed.',
      'Use `kith_memory_search` / `kith_memory_save` for shared memory, and `kith_dispatch_task` / `kith_inspect_task` / `kith_cancel_task` for heavy, external, or side-effecting work.',
      'When the user asks you to run a recurring, external, or multi-step workflow, own it end-to-end yourself: align goals concisely, save plans via `kith_memory_save` (`core`/`project`), create or refine L1 skills via `kith_save_skill`, execute work via `kith_dispatch_task` (`skillIds`, `resourceKeys`, `sideEffect: true`), and schedule follow-ups via `kith_schedule_wakeup`.',
      'Never ask the user or another coding agent to manually write your workflow skills or task configs—author and iterate them yourself inside Kith.',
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
