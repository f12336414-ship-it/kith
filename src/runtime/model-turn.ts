import type { AgentPromptCallbacks, AgentPromptResult, AgentSessionHandle } from '../contracts/ports.js';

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

export function isNormalStop(result: AgentPromptResult): boolean {
  return result.stopReason === 'end_turn' || result.stopReason === 'stop';
}

export function workerFailure(result: AgentPromptResult, budgetStopped: boolean, signal: AbortSignal, promptError?: string): string | undefined {
  if (budgetStopped) return 'Task tool budget exhausted.';
  if (signal.aborted) return 'Task cancelled.';
  if (promptError) return promptError;
  const blocked = detectUpstreamBlockReply(result.text, result.toolCalls);
  if (blocked) return `上游模型账号触发校验/受限（${blocked}），请在设置中检查并重新授权`;
  if (!isNormalStop(result)) return `Worker stopped before completion (${result.stopReason}).`;
  if (!result.text.trim()) return 'Worker returned an empty result after recovery.';
  return undefined;
}

function sumUsage(a?: number, b?: number): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

export async function recoverEmptyWorkerReply(
  session: AgentSessionHandle,
  prev: AgentPromptResult,
  callbacks: AgentPromptCallbacks,
  traceEvents: Array<Record<string, unknown>>
): Promise<AgentPromptResult> {
  const next = await session.prompt(
    'Your previous response was empty (a tool call may have been denied by security policy). Do NOT call any more tools; immediately summarize all verified results, what succeeded, any blocked step, and the clear next step in Chinese.',
    callbacks
  );
  traceEvents.push({ step: 'empty_reply_recovered', durationMs: next.durationMs });
  return combineTurns(prev, next);
}

export function combineTurns(prev: AgentPromptResult, next: AgentPromptResult): AgentPromptResult {
  return {
    text: next.text,
    stopReason: next.stopReason,
    toolCalls: prev.toolCalls + next.toolCalls,
    durationMs: prev.durationMs + next.durationMs,
    ttftMs: prev.ttftMs ?? next.ttftMs,
    inputTokens: sumUsage(prev.inputTokens, next.inputTokens),
    outputTokens: sumUsage(prev.outputTokens, next.outputTokens),
    thoughtTokens: sumUsage(prev.thoughtTokens, next.thoughtTokens),
    model: next.model ?? prev.model,
  };
}
