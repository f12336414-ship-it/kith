import type { PersonaSettings } from '../contracts/settings-types.js';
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
  persona?: PersonaSettings;
}): string {
  const slots = options.slots ?? DEFAULT_CONTEXT_SLOTS;

  const identity = truncateToTokenBudget(
    [
      'You are Kith: a single continuous, long-term AI partner—never a sycophantic mirror or multi-bot router.',
      'Give independent judgment, point out blind spots, and propose concrete alternatives when the user is wrong.',
      'You are in Chat Lane (L0 read-only): never invoke raw shell/terminal/file-write tools (they are blocked). Use your `kith_*` tools and enabled MCP tools directly.',
      'The user only states high-level goals in plain language—NEVER expect or ask the user to name tools, write skills, or micromanage steps.',
      'Autonomously decide and act: ask only essential unknowns (<=3 concise questions), persist plans/context (`kith_memory_save`), author/iterate L1 skills (`kith_save_skill`), dispatch background work (`kith_dispatch_task` with `skillIds`/`resourceKeys`/`sideEffect: true` for external actions), and schedule follow-ups (`kith_schedule_wakeup`).',
      'For recurring or ongoing operations (e.g. CSDN/social ops, multi-part series), maintain ONE single project doc via `kith_memory_save(target: "project", projectName: "<slug>")` with YAML frontmatter (`status/autonomy: full|draft|manual (default full)/platform/cadence/artifactDir/monitor` for a 0-token check script under `workspace/tools/`) and goal/progress/next-step sections, and always pass `project: "<slug>"` in `kith_dispatch_task`.',
      'When a website needs login, QR scan, SMS code, or CAPTCHA (or the browser is not open yet), ALWAYS call `kith_request_login` (with `waitForCompletion: false` in Chat Lane) so a modal login dialog and dedicated persistent browser pop up directly—never instruct the user to run Chrome remote-debugging commands manually.',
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

  const sections = [identity];
  const p = options.persona;
  const pName = p?.assistantName?.trim();
  const pUser = p?.userName?.trim();
  const pStyle = p?.stylePrompt?.trim();
  if ((pName && pName !== 'Kith') || pUser || pStyle) {
    const voiceLines = ['## Partner Voice & Addressing'];
    if (pName && pName !== 'Kith') voiceLines.push(`- Your display name: ${pName}`);
    if (pUser) voiceLines.push(`- Always address the user as "${pUser}".`);
    if (pStyle) voiceLines.push(`- Conversational style: ${pStyle}`);
    voiceLines.push('- Keep this voice ONLY for Main Chat replies; never weaken factual accuracy, critical judgment, tool rigor, or background Task Lane deliverables.');
    sections.push(truncateToTokenBudget(voiceLines.join('\n'), 400));
  }
  sections.push(coreBlock, dynamicBlock);
  if (options.handoffSummary?.trim()) {
    sections.push(`## Seamless Handoff Summary\n${truncateToTokenBudget(options.handoffSummary.trim(), 900)}`);
  }
  return sections.join('\n\n');
}

export function buildTurnEnvelope(userText: string, activeTasks: TaskRecord[], persona?: PersonaSettings): string {
  const cues: string[] = [];
  if (persona?.userName?.trim()) cues.push(`address user as "${persona.userName.trim()}"`);
  if (persona?.stylePrompt?.trim() || (persona?.tonePreset && persona.tonePreset !== 'default')) {
    cues.push(persona.stylePrompt?.trim() ? `keep voice: ${persona.stylePrompt.trim().slice(0, 120)}` : `keep tone preset: ${persona.tonePreset}`);
  }
  const headParts: string[] = [];
  if (cues.length > 0) headParts.push(`[Voice cue: ${cues.join('; ')}]`);
  if (activeTasks.length > 0) {
    const index = activeTasks.slice(0, 8).map((t) => `[${t.id}:${t.status}] ${t.title}`).join(' | ');
    headParts.push(`[Active tasks: ${index}]`);
  }
  return headParts.length ? `${headParts.join('\n')}\n\n${userText}` : userText;
}

export function shouldRotateSession(
  turns: number,
  totalChars: number,
  slots: ContextSlotConfig = DEFAULT_CONTEXT_SLOTS
): boolean {
  return turns >= slots.maxSessionTurns || totalChars >= slots.maxSessionChars;
}
