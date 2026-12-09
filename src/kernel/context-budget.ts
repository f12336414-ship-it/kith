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

const FALLBACK_IDENTITY = [
  'You are Kith: a single continuous, long-term AI partner—never a mirror or multi-bot router.',
  'Lead with the conclusion, give ONE clear next step, and keep routine replies concise.',
  'Speak naturally—do not expose internal tool names or architecture jargon unless asked.',
].join('\n');

export function truncateToTokenBudget(text: string, maxTokens: number): string {
  const maxChars = Math.max(0, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) return text;
  if (maxChars <= 24) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 18)}\n...[truncated]`;
}

export function buildPartnerBootstrapPrompt(options: {
  identity?: string;
  workflows?: string;
  coreMemory: string;
  activeTasks: TaskRecord[];
  capabilities: CapabilityDescriptor[];
  lessons?: LessonRecord[];
  handoffSummary?: string;
  slots?: ContextSlotConfig;
  persona?: PersonaSettings;
}): string {
  const slots = options.slots ?? DEFAULT_CONTEXT_SLOTS;
  const identity = truncateToTokenBudget(options.identity?.trim() || FALLBACK_IDENTITY, slots.identityTokens);

  const taskLines = options.activeTasks.length
    ? options.activeTasks.slice(0, 12).map((t) => `- [${t.id} | ${t.queueProfile} | ${t.status}] ${t.title}`)
    : ['- (none)'];

  const coreBlock = truncateToTokenBudget(
    `## Core Memory\n${options.coreMemory.trim() || '(empty)'}\n\n## Active Tasks\n${taskLines.join('\n')}`,
    slots.coreMemoryTokens
  );

  const capLines = options.capabilities.map((c) => `- ${c.id} (${c.lane}): ${c.summary}`);
  const lessonLines = (options.lessons ?? []).slice(0, 6).map((l) => `- [${l.scope}] ${l.summary}`);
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
  if (options.handoffSummary?.trim()) {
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
