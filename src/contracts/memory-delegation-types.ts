import type { MemorySensitivity } from './memory-lineage-types.js';

export type MemoryDelegationMode = 'root' | 'attached' | 'forked' | 'delegated' | string;

/**
 * Non-secret delegation lineage metadata propagated across tasks and outbox events.
 * NEVER include raw grant tokens (`kms_g_*`) in this structure.
 */
export interface MemoryDelegationLineage {
  rootSessionId?: string;
  contextId?: string;
  invocationId?: string;
  parentContextId?: string;
  parentInvocationId?: string;
  captureRole?: string;
}

export interface MemoryDelegatedContextDto {
  contextId: string;
  rootSessionId: string;
  parentContextId?: string | null;
  ownerId?: string;
  principalId?: string;
  mode?: MemoryDelegationMode;
  compartment?: string | null;
  captureOwnerId?: string | null;
  status?: string;
  createdAt?: string;
  metadata?: Record<string, unknown> | null;
}

export interface MemoryDelegatedInvocationDto {
  invocationId: string;
  contextId: string;
  rootSessionId?: string;
  parentInvocationId?: string | null;
  principalId?: string;
  agentLabel?: string;
  mode?: MemoryDelegationMode;
  captureRole?: string;
  createdAt?: string;
}

export interface MemoryCaptureOwnerDto {
  captureOwnerId: string;
  ownerId?: string;
  streamKey: string;
  principalId: string;
  rootSessionId: string | null;
  createdAt: string;
}

export interface MemoryDelegationGrantDto {
  grantId: string;
  token: string;
  mode: MemoryDelegationMode;
  datasetId: string;
  epoch: number;
  generationId: string;
  rootSessionId: string;
  contextId: string;
  invocationId: string;
  parentGrantId: string | null;
  role: string;
  allowedScopes: string[];
  allowedSensitivities: MemorySensitivity[];
  allowedTools: string[];
  canWrite: boolean;
  canDelegate: boolean;
  maxDepth: number;
  expiresAt: string;
  audience: string;
}

export interface MemoryContextOpenRequest {
  ownerId?: string;
  principalId: string;
  agentLabel?: string;
  compartment?: string;
  claimCapture?: boolean;
  captureStreamKey?: string;
  scopes?: string[];
  sensitivities?: MemorySensitivity[];
  tools?: string[];
  canWrite?: boolean;
  canDelegate?: boolean;
  maxDepth?: number;
  ttlSec?: number;
  metadata?: Record<string, unknown>;
}

export interface MemoryContextAttachRequest {
  parentGrantId?: string;
  contextId?: string;
  parentInvocationId?: string;
  principalId: string;
  agentLabel?: string;
  scopes?: string[];
  sensitivities?: MemorySensitivity[];
  tools?: string[];
  canWrite?: boolean;
  canDelegate?: boolean;
  maxDepth?: number;
  ttlSec?: number;
}

export interface MemoryContextForkRequest {
  parentGrantId?: string;
  parentContextId?: string;
  parentInvocationId?: string;
  principalId: string;
  agentLabel?: string;
  compartment?: string;
  scopes?: string[];
  sensitivities?: MemorySensitivity[];
  tools?: string[];
  canWrite?: boolean;
  canDelegate?: boolean;
  maxDepth?: number;
  ttlSec?: number;
  metadata?: Record<string, unknown>;
}

export interface MemoryContextGrantResponse {
  context: MemoryDelegatedContextDto;
  invocation: MemoryDelegatedInvocationDto;
  captureOwner?: MemoryCaptureOwnerDto | null;
  grant: MemoryDelegationGrantDto;
}

export interface MemoryGrantRevokeResponse {
  ok: true;
  grantId: string;
  revokedAt: string;
}

export type ChatDelegatedGrantAuth = {
  role: 'delegated';
  token: string;
};

export type TaskDelegatedGrantAuth =
  | { ok: true; auth: { role: 'delegated'; token: string; workSlug?: string }; isWork: boolean; workId?: string; tools: string[] }
  | { ok: false; denied: true; reason: string };

export interface MemoryDelegationPort {
  openContext(req: MemoryContextOpenRequest, opts?: { signal?: AbortSignal }): Promise<MemoryContextGrantResponse>;
  attachContext(req: MemoryContextAttachRequest, opts?: { signal?: AbortSignal }): Promise<MemoryContextGrantResponse>;
  forkContext(req: MemoryContextForkRequest, opts?: { signal?: AbortSignal }): Promise<MemoryContextGrantResponse>;
  revokeGrant(grantId: string, opts?: { signal?: AbortSignal }): Promise<MemoryGrantRevokeResponse>;
}

export function sanitizeMemoryDelegationLineage(
  lineage?: MemoryDelegationLineage | null,
): MemoryDelegationLineage | undefined {
  if (!lineage) return undefined;
  const rootSessionId = typeof lineage.rootSessionId === 'string' && lineage.rootSessionId.trim()
    ? lineage.rootSessionId.trim() : undefined;
  const contextId = typeof lineage.contextId === 'string' && lineage.contextId.trim()
    ? lineage.contextId.trim() : undefined;
  const invocationId = typeof lineage.invocationId === 'string' && lineage.invocationId.trim()
    ? lineage.invocationId.trim() : undefined;
  const parentContextId = typeof lineage.parentContextId === 'string' && lineage.parentContextId.trim()
    ? lineage.parentContextId.trim() : undefined;
  const parentInvocationId = typeof lineage.parentInvocationId === 'string' && lineage.parentInvocationId.trim()
    ? lineage.parentInvocationId.trim() : undefined;
  const captureRole = typeof lineage.captureRole === 'string' && lineage.captureRole.trim()
    ? lineage.captureRole.trim() : undefined;
  if (!rootSessionId && !contextId && !invocationId && !parentContextId && !parentInvocationId && !captureRole) {
    return undefined;
  }
  return {
    ...(rootSessionId ? { rootSessionId } : {}),
    ...(contextId ? { contextId } : {}),
    ...(invocationId ? { invocationId } : {}),
    ...(parentContextId ? { parentContextId } : {}),
    ...(parentInvocationId ? { parentInvocationId } : {}),
    ...(captureRole ? { captureRole } : {}),
  };
}
