import { assertMcpNamespaces, CORE_MCP_NAME, sanitizeMcpIdentifier } from '../../../contracts/mcp-names.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { jsonSchema, tool, type JSONSchema7, type ToolSet } from 'ai';
import type { AgentSessionOptions } from '../../../contracts/ports.js';
import type { AcpMcpServerConfig } from '../../../contracts/types.js';

const CONNECT_TIMEOUT_MS = 10_000;

export interface ExternalMcpBridge {
  tools: ToolSet;
  warnings: string[];
  close(): Promise<void>;
}

function formatToolResult(res: unknown, maxChars: number): unknown {
  if (!res || typeof res !== 'object') return res;
  const r = res as { isError?: boolean; content?: Array<{ type?: string; text?: string; [k: string]: unknown }>; structuredContent?: unknown };
  if (Array.isArray(r.content)) {
    const content = r.content.map((part) => {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.length > maxChars) {
        return { ...part, text: `${part.text.slice(0, maxChars)}\n...[truncated]` };
      }
      return part;
    });
    if (r.isError) {
      const text = content.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n') || 'MCP tool error';
      return { error: true, message: text };
    }
    if (content.length === 1 && content[0]?.type === 'text' && typeof content[0].text === 'string') {
      const txt = content[0].text;
      if (txt.startsWith('{') || txt.startsWith('[')) {
        try { return JSON.parse(txt); } catch {}
      }
      return txt;
    }
    return { content, ...(r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}) };
  }
  return res;
}

function normalizeSchema(raw: unknown): JSONSchema7 {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const s = raw as JSONSchema7;
    return s.type ? s : { type: 'object', ...s };
  }
  return { type: 'object', properties: {}, additionalProperties: true };
}

function envPairsToRecord(pairs: Array<{ name: string; value: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { name, value } of pairs) out[name] = value;
  return out;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function connectExternalMcpTools(
  mcpServers: readonly AcpMcpServerConfig[],
  sessionId: string,
  options: Pick<AgentSessionOptions, 'onPermission' | 'signal' | 'isExecutionActive'>,
  timeoutMs = CONNECT_TIMEOUT_MS,
): Promise<ExternalMcpBridge> {
  assertMcpNamespaces(mcpServers, true);
  const tools: ToolSet = {};
  const warnings: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  for (const server of mcpServers) {
    if (server.name === CORE_MCP_NAME) continue;
    const client = new Client({ name: 'kith-model-provider', version: '0.1.0' });
    const transport = 'command' in server
      ? new StdioClientTransport({
          command: server.command,
          args: server.args,
          env: { ...Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined)), ...envPairsToRecord(server.env) },
        })
      : new StreamableHTTPClientTransport(new URL(server.url), {
          requestInit: { headers: envPairsToRecord(server.headers) },
        });
    try {
      await withTimeout(client.connect(transport), timeoutMs, `MCP connect ${server.name}`);
      const listed = await withTimeout(client.listTools(), timeoutMs, `MCP listTools ${server.name}`);
      closers.push(async () => {
        try { await client.close(); } catch {}
        try { await transport.close(); } catch {}
      });
      const safeServer = sanitizeMcpIdentifier(server.name);
      const keys = new Set<string>();
      for (const remote of listed.tools ?? []) {
        const key = sanitizeMcpIdentifier(remote.name).toLowerCase();
        if (keys.has(key)) throw new Error('MCP tool names collide after normalization');
        keys.add(key);
      }
      for (const remote of listed.tools ?? []) {
        const safeTool = sanitizeMcpIdentifier(remote.name);
        const qualified = `mcp__${safeServer}__${safeTool}`;
        const maxChars = remote.name.startsWith('browser_') ? 48_000 : 12_000;
        tools[qualified] = tool({
          description: remote.description || `${server.name}: ${remote.name}`,
          inputSchema: jsonSchema(normalizeSchema(remote.inputSchema)),
          execute: async (args, execution) => {
            const signal = execution?.abortSignal;
            signal?.throwIfAborted();
            const decision = await options.onPermission({
              toolCallId: execution?.toolCallId,
              sessionId,
              toolName: qualified,
              title: qualified,
              kind: 'other',
              rawInput: args,
              options: [
                { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
                { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
              ],
            }, signal);
            signal?.throwIfAborted();
            if (decision.outcome !== 'selected' || decision.optionId !== 'allow') {
              return { denied: true, tool: qualified, reason: decision.outcome === 'cancelled' ? decision.reason : 'Denied' };
            }
            if (options.isExecutionActive && !options.isExecutionActive()) return {denied:true,tool:qualified,reason:'Task or plan no longer active'};
            const res = await client.callTool(
              { name: remote.name, arguments: (args && typeof args === 'object' ? args : {}) as Record<string, unknown> },
              undefined,
              signal ? { signal } : undefined,
            );
            return formatToolResult(res, maxChars);
          },
        });
      }
    } catch (err) {
      try { await client.close(); } catch {}
      try { await transport.close(); } catch {}
      warnings.push(`${server.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    tools,
    warnings,
    close: async () => {
      await Promise.all(closers.map((fn) => fn()));
    },
  };
}
