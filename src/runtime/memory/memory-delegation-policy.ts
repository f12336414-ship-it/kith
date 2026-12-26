import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { MemoryDelegationLineage } from '../../contracts/memory-delegation-types.js';
import { MemoryHttpError, type MemorySensitivity } from '../../contracts/memory-lineage-types.js';
import type { MemoryServiceSettings } from '../../contracts/settings-types.js';
import type { TaskCapabilityCeiling } from '../../contracts/task-control-types.js';
import type { AcpMcpServerConfig } from '../../contracts/types.js';

export const DELEGATED_MEMORY_MCP_NAME = 'kith-memory-delegated';
export const PARENT_TTL_MARGIN_SEC = 2;
export const MIN_FORK_TTL_SEC = 10;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const FORBIDDEN_TOOLS = new Set(['memory_forget']);
const ALLOWED_SENSITIVITIES: readonly MemorySensitivity[] = ['public', 'private'];

export const CHAT_MAIN_ROOT_TOOLS = [
  'memory_recall', 'memory_timeline', 'memory_source', 'memory_reflect', 'memory_correct', 'memory_record_event',
] as const;
export const CHAT_WORK_ROOT_TOOLS = [
  'memory_recall', 'memory_timeline', 'memory_source', 'memory_correct', 'memory_record_event',
] as const;
export const CHAT_MAIN_TOOLS = ['memory_recall', 'memory_timeline', 'memory_source', 'memory_reflect'] as const;
export const WORK_READ_TOOLS = ['memory_recall', 'memory_timeline', 'memory_source'] as const;
export const WORK_WRITE_TOOLS = [
  'memory_recall', 'memory_timeline', 'memory_source', 'memory_correct', 'memory_record_event',
] as const;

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

export interface ActiveRootEntry {
  scopeId: string;
  rootGrantId: string;
  rootSessionId: string;
  contextId: string;
  invocationId: string;
  scopes: string[];
  expiresAtMs: number;
}

export interface ResolvedDelegationParent {
  parentGrantId: string;
  parentContextId?: string;
  parentInvocationId?: string;
  expiresAtMs?: number;
  cachedScopeId?: string;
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
      scopes: [], sensitivities: [], tools: [], canWrite: false, canDelegate: false, maxDepth: 0, ttlSec: 0,
    };
  }
  const slug = parseWorkstreamScopeSlug(input.scopeId);
  const compartment = input.workId?.trim() || (slug ? `ws:${slug}` : input.scopeId.trim() || 'main');
  const writeBlocked = Boolean(!cap || cap.readOnly || cap.previewOnly || cap.denyPlatformWrites || cap.autonomy !== 'full');
  const canWrite = !writeBlocked;
  const tools = sanitizeDelegationTools(canWrite ? WORK_WRITE_TOOLS : WORK_READ_TOOLS);
  const ttlSec = Math.min(Math.max(60, Math.trunc(input.ttlSec ?? 3600)), 3600);
  return {
    allowed: true, compartment, scopes: [compartment],
    sensitivities: sanitizeDelegationSensitivities(ALLOWED_SENSITIVITIES),
    tools, canWrite, canDelegate: false, maxDepth: 0, ttlSec,
  };
}

export function remainingTtlSec(expiresAtMs: number | undefined, nowMs = Date.now()): number | undefined {
  if (!Number.isFinite(expiresAtMs)) return undefined;
  return Math.floor((expiresAtMs! - nowMs) / 1000) - PARENT_TTL_MARGIN_SEC;
}

const STALE_PARENT_CODES = new Set([
  'GRANT_REVOKED', 'GRANT_EXPIRED', 'GRANT_GENERATION_MISMATCH', 'GRANT_UNKNOWN', 'NOT_FOUND', 'PARENT_NOT_FOUND',
]);

export function isStaleParentGrantError(err: unknown): boolean {
  if (!(err instanceof MemoryHttpError)) return false;
  if (err.statusCode === 401) return true;
  return (err.statusCode === 403 || err.statusCode === 404) && STALE_PARENT_CODES.has(err.code ?? '');
}

export function classifyDelegationFallbackReason(err: unknown): string {
  if (err instanceof MemoryHttpError) {
    if (err.statusCode === 404 || err.statusCode === 501) return 'delegation_unsupported';
    if (err.statusCode === 0 || err.code === 'NETWORK_ERROR') return 'network_error';
    return `http_${err.statusCode}`;
  }
  return 'delegation_error';
}

function scopesCover(parentScopes: readonly string[], childScopes: readonly string[]): boolean {
  return parentScopes.includes('*') || childScopes.every((s) => parentScopes.includes(s));
}

export function resolveCoherentParent(
  activeRoots: ReadonlyMap<string, ActiveRootEntry>,
  input: ForkTaskDelegationInput,
  policy: DerivedTaskDelegationPolicy,
  nowMs = Date.now(),
): ResolvedDelegationParent | null {
  const reqGrantId = input.parentGrantId?.trim();
  const reqCtxId = input.parentContextId?.trim();
  const reqInvId = input.parentInvocationId?.trim();
  const roots = [...activeRoots.values()];

  if (reqGrantId) {
    const tracked = roots.find((r) => r.rootGrantId === reqGrantId);
    if (tracked) {
      if (reqCtxId && tracked.contextId !== reqCtxId) return null;
      if (!scopesCover(tracked.scopes, policy.scopes)) return null;
      const rem = remainingTtlSec(tracked.expiresAtMs, nowMs);
      if (rem !== undefined && rem < MIN_FORK_TTL_SEC) return null;
      return {
        parentGrantId: tracked.rootGrantId, parentContextId: tracked.contextId,
        parentInvocationId: reqInvId || tracked.invocationId,
        expiresAtMs: tracked.expiresAtMs, cachedScopeId: tracked.scopeId,
      };
    }
    return {
      parentGrantId: reqGrantId,
      ...(reqCtxId ? { parentContextId: reqCtxId } : {}),
      ...(reqInvId ? { parentInvocationId: reqInvId } : {}),
    };
  }

  const candidate = reqCtxId
    ? roots.find((r) => r.contextId === reqCtxId)
    : (activeRoots.get(input.scopeId) ?? activeRoots.get('main'));
  if (!candidate || !scopesCover(candidate.scopes, policy.scopes)) return null;
  const rem = remainingTtlSec(candidate.expiresAtMs, nowMs);
  if (rem !== undefined && rem < MIN_FORK_TTL_SEC) return null;
  return {
    parentGrantId: candidate.rootGrantId,
    parentContextId: candidate.contextId,
    parentInvocationId: (reqCtxId && reqInvId) ? reqInvId : candidate.invocationId,
    expiresAtMs: candidate.expiresAtMs,
    cachedScopeId: candidate.scopeId,
  };
}
