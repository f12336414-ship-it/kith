import type { AgentPromptResult, AgentSessionHandle, ObservabilityPort } from '../contracts/ports.js';
import type { TaskRecord } from '../contracts/types.js';
import { redactSecrets } from '../kernel/dlp.js';

const UPSTREAM_BLOCK_HEAD_RE = /^(?:⚠\s*)?(?:Verification Required|Account\s+(?:Restricted|Suspended|Locked)|Authentication\s+(?:Required|Failed)|Unauthorized|Invalid\s+token|Quota\s+Exceeded|Rate\s+Limit\s+Exceeded)\b/i;
const UPSTREAM_BLOCK_BODY_RE = /\b(?:Verification Required|complete verification|verify your account)\b/i;

export function detectUpstreamBlockReply(text: string, toolCalls: number): string | null {
  if (toolCalls > 0) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const head = trimmed.match(UPSTREAM_BLOCK_HEAD_RE);
  if (head) return trimmed.split(/\r?\n/)[0].slice(0, 80);
  if (trimmed.length <= 280 && UPSTREAM_BLOCK_BODY_RE.test(trimmed)) {
    return trimmed.split(/\r?\n/)[0].slice(0, 80);
  }
  return null;
}

export function emitTaskTrace(
  observability: ObservabilityPort | undefined,
  task: TaskRecord,
  payload: Record<string, unknown>,
  info: {
    engine: string;
    model?: string;
    startedIso: string;
    durationMs: number;
    ttftMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    promptInput: string;
    output: string;
    thoughts?: string;
    toolCalls?: Array<{ id: string; title: string; status: string; timestamp: string }>;
    error?: string;
  }
): void {
  if (!observability) return;
  const project = typeof payload.project === 'string' && payload.project.trim() ? payload.project.trim() : undefined;
  const scopeId = project ? `ws:${project}` : undefined;
  void observability.recordTurnTrace({
    traceId: task.id,
    sessionId: scopeId || task.id,
    name: `Kith Task · ${task.title.slice(0, 60)}`,
    scopeId,
    lane: 'task',
    engine: info.engine,
    model: info.model,
    input: redactSecrets(`${task.title}\n${JSON.stringify(payload)}`),
    promptInput: redactSecrets(info.promptInput),
    output: info.output,
    thoughts: info.thoughts,
    startedAt: info.startedIso,
    endedAt: new Date().toISOString(),
    durationMs: info.durationMs,
    ttftMs: info.ttftMs,
    inputTokens: info.inputTokens,
    outputTokens: info.outputTokens,
    thoughtTokens: info.thoughtTokens,
    toolCalls: info.toolCalls ?? [],
    steps: [],
    metadata: { taskId: task.id, taskKind: task.kind, ...(project ? { project } : {}) },
    error: info.error,
  }).then((r) => {
    if (!r.exported && r.error) console.warn('[kith][langfuse] task trace dropped:', r.error);
  }).catch(() => {});
}

export async function recoverEmptyWorkerReply(
  session: AgentSessionHandle,
  prev: AgentPromptResult,
  traceEvents: Array<Record<string, unknown>>
): Promise<AgentPromptResult> {
  const next = await session.prompt(
    'Your previous response was empty (a tool call may have been denied by security policy). Do NOT call any more tools; immediately summarize all verified results, what succeeded, any blocked step, and the clear next step in Chinese.'
  );
  traceEvents.push({ step: 'empty_reply_recovered', durationMs: next.durationMs });
  return {
    text: next.text,
    stopReason: next.stopReason,
    toolCalls: prev.toolCalls + next.toolCalls,
    durationMs: prev.durationMs + next.durationMs,
    ttftMs: prev.ttftMs ?? next.ttftMs,
    inputTokens: (prev.inputTokens ?? 0) + (next.inputTokens ?? 0),
    outputTokens: (prev.outputTokens ?? 0) + (next.outputTokens ?? 0),
    thoughtTokens: (prev.thoughtTokens ?? 0) + (next.thoughtTokens ?? 0),
    model: next.model ?? prev.model,
  };
}
