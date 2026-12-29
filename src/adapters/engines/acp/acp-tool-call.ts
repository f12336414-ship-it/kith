import type { PermissionOptionInfo, PermissionRequest } from '../../../contracts/types.js';

export interface AcpToolCallLike {
  toolCallId: string;
  name?: string | null;
  kind?: string | null;
  title?: string | null;
  status?: string | null;
  rawInput?: unknown;
}

interface CachedToolCall {
  name?: string;
  kind?: string;
  title?: string;
  rawInput?: unknown;
}

const SAFE_MCP_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function isSafeMcpSegment(value: unknown): value is string {
  return typeof value === 'string' && SAFE_MCP_SEGMENT_RE.test(value) && !value.includes('__');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class AcpToolCallTracker {
  private readonly entries = new Map<string, CachedToolCall>();

  record(update: AcpToolCallLike): void {
    const id = update.toolCallId;
    if (!id) return;
    if (update.status === 'completed' || update.status === 'failed') {
      this.entries.delete(id);
      return;
    }
    const prev = this.entries.get(id) ?? {};
    const next: CachedToolCall = { ...prev };
    if (typeof update.name === 'string' && update.name.trim()) next.name = update.name.trim();
    if (typeof update.kind === 'string' && update.kind.trim()) next.kind = update.kind.trim();
    if (typeof update.title === 'string' && update.title.trim()) next.title = update.title.trim();
    if (update.rawInput !== undefined) next.rawInput = update.rawInput;
    this.entries.set(id, next);
  }

  resolve(update: AcpToolCallLike): CachedToolCall {
    const cached = this.entries.get(update.toolCallId);
    const out: CachedToolCall = cached ? { ...cached } : {};
    if (typeof update.name === 'string' && update.name.trim()) out.name = update.name.trim();
    if (typeof update.kind === 'string' && update.kind.trim()) out.kind = update.kind.trim();
    if (typeof update.title === 'string' && update.title.trim()) out.title = update.title.trim();
    if (update.rawInput !== undefined) out.rawInput = update.rawInput;
    return out;
  }

  has(toolCallId: string): boolean {
    return this.entries.has(toolCallId);
  }
}

export function resolveAcpToolName(call: { name?: string | null; rawInput?: unknown }): string | undefined {
  const programmaticName = typeof call.name === 'string' ? call.name.trim() : '';
  if (programmaticName === 'call_mcp_tool' && isPlainRecord(call.rawInput)) {
    const server = typeof call.rawInput.ServerName === 'string' ? call.rawInput.ServerName.trim() : '';
    const tool = typeof call.rawInput.ToolName === 'string' ? call.rawInput.ToolName.trim() : '';
    if (isSafeMcpSegment(server) && isSafeMcpSegment(tool)) {
      return `mcp__${server}__${tool}`;
    }
  }
  return programmaticName || undefined;
}

export function normalizeAcpPermissionRequest(
  params: {
    sessionId: string;
    toolCall: AcpToolCallLike;
    options: PermissionOptionInfo[];
  },
  tracker?: AcpToolCallTracker
): PermissionRequest {
  const merged = tracker ? tracker.resolve(params.toolCall) : params.toolCall;
  const programmaticName = typeof merged.name === 'string' ? merged.name.trim() : '';
  const resolvedName = resolveAcpToolName(merged);

  if (programmaticName === 'call_mcp_tool' && resolvedName && resolvedName !== 'call_mcp_tool' && isPlainRecord(merged.rawInput)) {
    return {
      toolCallId: params.toolCall.toolCallId,
      sessionId: params.sessionId,
      toolName: resolvedName,
      title: merged.title ?? resolvedName,
      kind: 'other',
      rawInput: isPlainRecord(merged.rawInput.Arguments) ? merged.rawInput.Arguments : {},
      options: params.options,
    };
  }

  const fallbackName = resolvedName || params.toolCall.toolCallId;
  return {
    toolCallId: params.toolCall.toolCallId,
    sessionId: params.sessionId,
    toolName: fallbackName,
    title: merged.title ?? fallbackName,
    kind: merged.kind ?? undefined,
    rawInput: merged.rawInput,
    options: params.options,
  };
}
