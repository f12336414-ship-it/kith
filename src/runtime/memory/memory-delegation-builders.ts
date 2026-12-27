import { randomUUID } from 'node:crypto';
import type {
  MemoryContextAttachRequest,
  MemoryContextForkRequest,
  MemoryContextGrantResponse,
  MemoryContextOpenRequest,
  MemoryDelegationLineage,
} from '../../contracts/memory-delegation-types.js';
import type { MemorySensitivity } from '../../contracts/memory-lineage-types.js';
import type { MemoryServiceSettings } from '../../contracts/settings-types.js';
import {
  buildDelegatedMcpServerConfig,
  MIN_FORK_TTL_SEC,
  remainingTtlSec,
  resolveTaskOriginKind,
  type ActiveRootEntry,
  type DelegatedMemoryLease,
  type DerivedTaskDelegationPolicy,
  type ForkTaskDelegationInput,
  type OpenChatDelegationInput,
  type ResolvedDelegationParent,
} from './memory-delegation-policy.js';

export function resolveActiveParentGrantId(
  activeRoots: ReadonlyMap<string, ActiveRootEntry>,
  query: { parentContextId?: string; parentInvocationId?: string; scopeId?: string },
): string | undefined {
  const ctxId = query.parentContextId?.trim();
  if (ctxId) {
    for (const root of activeRoots.values()) if (root.contextId === ctxId) return root.rootGrantId;
    return undefined;
  }
  const invId = query.parentInvocationId?.trim();
  if (invId) {
    for (const root of activeRoots.values()) if (root.invocationId === invId) return root.rootGrantId;
    return undefined;
  }
  const scopeId = query.scopeId?.trim();
  return scopeId ? (activeRoots.get(scopeId) ?? activeRoots.get('main'))?.rootGrantId : undefined;
}

export function buildOpenChatRequest(
  settings: MemoryServiceSettings,
  input: OpenChatDelegationInput,
  isMain: boolean,
  scopes: string[],
  sensitivities: MemorySensitivity[],
  rootTools: string[],
  ttlSec: number,
): MemoryContextOpenRequest {
  return {
    ownerId: settings.ownerId,
    principalId: input.principalId?.trim() || `kith:chat:${input.scopeId}`,
    agentLabel: 'kith-chat-host',
    compartment: isMain ? 'main' : (input.workId?.trim() || input.scopeId),
    claimCapture: true,
    captureStreamKey: `kith:chat:${input.scopeId}:${randomUUID()}`,
    scopes, sensitivities, tools: rootTools, canWrite: true, canDelegate: true, maxDepth: 2, ttlSec,
    metadata: { lane: 'chat', scopeId: input.scopeId, ...(input.workId ? { workId: input.workId } : {}) },
  };
}

export function buildAttachChatRequest(
  root: MemoryContextGrantResponse,
  input: OpenChatDelegationInput,
  scopes: string[],
  sensitivities: MemorySensitivity[],
  attachedTools: string[],
): MemoryContextAttachRequest {
  const canDelegate = Boolean(input.allowTaskDispatch);
  return {
    parentGrantId: root.grant.grantId,
    contextId: root.context.contextId,
    parentInvocationId: root.invocation.invocationId,
    principalId: `acp:${input.agentLabel?.trim() || 'chat-engine'}`,
    agentLabel: input.agentLabel?.trim() || 'chat-engine',
    scopes, sensitivities, tools: attachedTools, canWrite: false, canDelegate, maxDepth: canDelegate ? 1 : 0,
  };
}

export function buildStandaloneTaskRequest(
  settings: MemoryServiceSettings,
  input: ForkTaskDelegationInput,
  policy: DerivedTaskDelegationPolicy,
): MemoryContextOpenRequest {
  const originKind = resolveTaskOriginKind(input);
  return {
    ownerId: settings.ownerId,
    principalId: `kith:task:${input.taskId}`,
    agentLabel: input.agentLabel?.trim() || `task:${input.taskId}`,
    compartment: policy.compartment,
    claimCapture: false,
    scopes: policy.scopes, sensitivities: policy.sensitivities, tools: policy.tools,
    canWrite: policy.canWrite, canDelegate: false, maxDepth: 0, ttlSec: policy.ttlSec,
    metadata: {
      lane: 'task', taskId: input.taskId, scopeId: input.scopeId,
      ...(input.workId ? { workId: input.workId } : {}),
      ...(originKind ? { originKind } : {}),
    },
  };
}

export function buildForkTaskRequest(
  parent: ResolvedDelegationParent,
  input: ForkTaskDelegationInput,
  policy: DerivedTaskDelegationPolicy,
): MemoryContextForkRequest {
  const rem = remainingTtlSec(parent.expiresAtMs);
  const clampedTtl = rem !== undefined
    ? Math.max(MIN_FORK_TTL_SEC, Math.min(policy.ttlSec, rem))
    : (input.ttlSec !== undefined ? policy.ttlSec : undefined);
  return {
    parentGrantId: parent.parentGrantId,
    ...(parent.parentContextId ? { parentContextId: parent.parentContextId } : {}),
    ...(parent.parentInvocationId ? { parentInvocationId: parent.parentInvocationId } : {}),
    principalId: `kith:task:${input.taskId}`,
    agentLabel: input.agentLabel?.trim() || `task:${input.taskId}`,
    compartment: policy.compartment, scopes: policy.scopes, sensitivities: policy.sensitivities,
    tools: policy.tools, canWrite: policy.canWrite, canDelegate: policy.canDelegate,
    maxDepth: policy.maxDepth, ...(clampedTtl !== undefined ? { ttlSec: clampedTtl } : {}),
    metadata: { lane: 'task', taskId: input.taskId, scopeId: input.scopeId, ...(input.workId ? { workId: input.workId } : {}) },
  };
}

export function buildIssuedTaskLease(
  issued: MemoryContextGrantResponse,
  policy: DerivedTaskDelegationPolicy,
  delegatedUrl: string | null,
): DelegatedMemoryLease {
  const lineage: MemoryDelegationLineage = {
    rootSessionId: issued.context.rootSessionId || issued.grant.rootSessionId,
    contextId: issued.context.contextId,
    invocationId: issued.invocation.invocationId,
    ...(issued.context.parentContextId ? { parentContextId: issued.context.parentContextId } : {}),
    ...(issued.invocation.parentInvocationId ? { parentInvocationId: issued.invocation.parentInvocationId } : {}),
    captureRole: issued.invocation.captureRole || 'delegate',
  };
  const mcpServer = delegatedUrl ? buildDelegatedMcpServerConfig(delegatedUrl, issued.grant.token) : undefined;
  return {
    active: true, fallback: false, grantId: issued.grant.grantId, lineage, mcpServer,
    allowedScopes: issued.grant.allowedScopes ?? policy.scopes,
    allowedSensitivities: issued.grant.allowedSensitivities ?? policy.sensitivities,
    allowedTools: issued.grant.allowedTools ?? policy.tools,
    canWrite: Boolean(issued.grant.canWrite), canDelegate: Boolean(issued.grant.canDelegate),
    expiresAt: issued.grant.expiresAt, release: async () => {},
  };
}
