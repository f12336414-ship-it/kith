import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { MemoryDelegationLineage } from '../../contracts/memory-delegation-types.js';
import type { MemorySensitivity } from '../../contracts/memory-lineage-types.js';
import type { MemoryServiceSettings } from '../../contracts/settings-types.js';
import type { TaskCapabilityCeiling } from '../../contracts/task-control-types.js';
import type { AcpMcpServerConfig } from '../../contracts/types.js';

export const DELEGATED_MEMORY_MCP_NAME = 'kith-memory-delegated';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const FORBIDDEN_TOOLS = new Set(['memory_forget']);
const ALLOWED_SENSITIVITIES: readonly MemorySensitivity[] = ['public', 'private'];

export const CHAT_MAIN_TOOLS = ['memory_recall', 'memory_timeline', 'memory_source', 'memory_reflect'] as const;
export const WORK_READ_TOOLS = ['memory_recall', 'memory_timeline', 'memory_source'] as const;
export const WORK_WRITE_TOOLS = ['memory_recall', 'memory_timeline', 'memory_source', 'memory_correct'] as const;

export interface OpenChatDelegationInput {
  scopeId: string;
  workId?: string;
  principalId?: string;
  agentLabel?: string;
  allowTaskDispatch?: boolean;
  ttlSec?: number;
  signal?: AbortSignal;
}

export interface ForkTaskDelegationInput {
  taskId: string;
  scopeId: string;
  workId?: string;
  capabilityCeiling?: TaskCapabilityCeiling;
  agentLabel?: string;
  parentGrantId?: string;
  parentContextId?: string;
  parentInvocationId?: string;
  ttlSec?: number;
  signal?: AbortSignal;
}

export interface DelegatedMemoryLease {
  readonly active: boolean;
  readonly fallback: boolean;
  readonly reason?: string;
  readonly rootGrantId?: string;
  readonly grantId?: string;
  readonly lineage?: MemoryDelegationLineage;
  readonly mcpServer?: AcpMcpServerConfig;
  readonly allowedScopes?: readonly string[];
  readonly allowedSensitivities?: readonly MemorySensitivity[];
  readonly allowedTools?: readonly string[];
  readonly canWrite?: boolean;
  readonly canDelegate?: boolean;
  readonly expiresAt?: string;
  release(): Promise<void>;
}

export interface DerivedTaskDelegationPolicy {
  allowed: boolean;
  reason?: string;
  compartment: string;
  scopes: string[];
  sensitivities: MemorySensitivity[];
  tools: string[];
  canWrite: boolean;
  canDelegate: boolean;
  maxDepth: number;
  ttlSec: number;
}

export function sanitizeDelegationTools(tools: readonly string[]): string[] {
  return [...new Set(tools.map((t) => t.trim()).filter((t) => t && !FORBIDDEN_TOOLS.has(t)))];
}

export function sanitizeDelegationSensitivities(list?: readonly MemorySensitivity[]): MemorySensitivity[] {
  const source = list && list.length > 0 ? list : ALLOWED_SENSITIVITIES;
  const filtered = source.filter((s): s is MemorySensitivity => s === 'public' || s === 'private');
  return filtered.length > 0 ? [...new Set(filtered)] : ['public', 'private'];
}

export function resolveDelegatedMcpUrl(settings: Pick<MemoryServiceSettings, 'mcpGatewayUrl'>): string | null {
  const raw = settings.mcpGatewayUrl?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    if (!isHttps && !isLoopbackHttp) return null;
    return `${parsed.origin}/mcp/memory/delegated`;
  } catch {
    return null;
  }
}

export function buildDelegatedMcpServerConfig(url: string, token: string): AcpMcpServerConfig {
  return {
    type: 'http',
    name: DELEGATED_MEMORY_MCP_NAME,
    url,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
  };
}

export function deriveTaskDelegationPolicy(input: ForkTaskDelegationInput): DerivedTaskDelegationPolicy {
  const cap = input.capabilityCeiling;
  if (input.scopeId === 'ws:discovery' || cap?.ephemeralWorker) {
    return {
      allowed: false,
      reason: cap?.ephemeralWorker ? 'ephemeral_worker_denied' : 'discovery_scope_denied',
      compartment: input.scopeId,
      scopes: [],
      sensitivities: [],
      tools: [],
      canWrite: false,
      canDelegate: false,
      maxDepth: 0,
      ttlSec: 0,
    };
  }
  const slug = parseWorkstreamScopeSlug(input.scopeId);
  const compartment = input.workId?.trim() || (slug ? `ws:${slug}` : input.scopeId.trim() || 'main');
  const writeBlocked = Boolean(
    !cap ||
    cap.readOnly ||
    cap.previewOnly ||
    cap.denyPlatformWrites ||
    cap.autonomy !== 'full'
  );
  const canWrite = !writeBlocked;
  const tools = sanitizeDelegationTools(canWrite ? WORK_WRITE_TOOLS : WORK_READ_TOOLS);
  const ttlSec = Math.min(Math.max(60, Math.trunc(input.ttlSec ?? 3600)), 3600);
  return {
    allowed: true,
    compartment,
    scopes: [compartment],
    sensitivities: sanitizeDelegationSensitivities(ALLOWED_SENSITIVITIES),
    tools,
    canWrite,
    canDelegate: false,
    maxDepth: 0,
    ttlSec,
  };
}
