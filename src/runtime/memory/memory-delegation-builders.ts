import { randomUUID } from 'node:crypto';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type {
  ChatDelegatedGrantAuth, MemoryContextAttachRequest, MemoryContextForkRequest, MemoryContextGrantResponse,
  MemoryContextOpenRequest, MemoryDelegationLineage, TaskDelegatedGrantAuth,
} from '../../contracts/memory-delegation-types.js';
import type { MemorySensitivity } from '../../contracts/memory-lineage-types.js';
import type { MemoryServiceSettings } from '../../contracts/settings-types.js';
import {
  buildDelegatedMcpServerConfig, MIN_FORK_TTL_SEC, remainingTtlSec, resolveTaskOriginKind,
  type DelegatedMemoryLease, type DerivedTaskDelegationPolicy, type ForkTaskDelegationInput,
  type OpenChatDelegationInput, type ResolvedDelegationParent,
} from './memory-delegation-policy.js';
import type { ActiveChatGrantEntry, TrackedTaskLeaseEntry } from './memory-delegation-state.js';

export function buildOpenChatRequest(
  settings: MemoryServiceSettings, input: OpenChatDelegationInput, isMain: boolean,
  scopes: string[], sensitivities: MemorySensitivity[], rootTools: string[], ttlSec: number,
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
  root: MemoryContextGrantResponse, input: OpenChatDelegationInput,
  scopes: string[], sensitivities: MemorySensitivity[], attachedTools: string[],
): MemoryContextAttachRequest {
  const canDelegate = Boolean(input.allowTaskDispatch);
  return {
    parentGrantId: root.grant.grantId, contextId: root.context.contextId, parentInvocationId: root.invocation.invocationId,
    principalId: `acp:${input.agentLabel?.trim() || 'chat-engine'}`,
    agentLabel: input.agentLabel?.trim() || 'chat-engine',
    scopes, sensitivities, tools: attachedTools, canWrite: false, canDelegate, maxDepth: canDelegate ? 1 : 0,
  };
}

export function buildStandaloneTaskRequest(
  settings: MemoryServiceSettings, input: ForkTaskDelegationInput, policy: DerivedTaskDelegationPolicy,
): MemoryContextOpenRequest {
  const originKind = resolveTaskOriginKind(input);
  return {
    ownerId: settings.ownerId, principalId: `kith:task:${input.taskId}`,
    agentLabel: input.agentLabel?.trim() || `task:${input.taskId}`,
    compartment: policy.compartment, claimCapture: false,
    scopes: policy.scopes, sensitivities: policy.sensitivities, tools: policy.tools,
    canWrite: policy.canWrite, canDelegate: false, maxDepth: 0, ttlSec: policy.ttlSec,
    metadata: {
      lane: 'task', taskId: input.taskId, scopeId: input.scopeId,
      ...(input.workId ? { workId: input.workId } : {}), ...(originKind ? { originKind } : {}),
    },
  };
}

export function buildForkTaskRequest(
  parent: ResolvedDelegationParent, input: ForkTaskDelegationInput, policy: DerivedTaskDelegationPolicy,
): MemoryContextForkRequest {
  const rem = remainingTtlSec(parent.expiresAtMs);
  const clampedTtl = rem !== undefined
    ? Math.max(MIN_FORK_TTL_SEC, Math.min(policy.ttlSec, rem))
    : (input.ttlSec !== undefined ? policy.ttlSec : undefined);
  const maxDepth = parent.maxDepth !== undefined ? Math.min(policy.maxDepth, Math.max(0, parent.maxDepth - 1)) : policy.maxDepth;
  const canDelegate = policy.canDelegate && maxDepth > 0;
  const canWrite = policy.canWrite && (parent.canWrite ?? true);
  const tools = parent.allowedTools
    ? policy.tools.filter((t) => parent.allowedTools!.includes(t) && (canWrite || t !== 'memory_record_event'))
    : (canWrite ? policy.tools : policy.tools.filter((t) => t !== 'memory_record_event'));
  return {
    parentGrantId: parent.parentGrantId,
    ...(parent.parentContextId ? { parentContextId: parent.parentContextId } : {}),
    ...(parent.parentInvocationId ? { parentInvocationId: parent.parentInvocationId } : {}),
    principalId: `kith:task:${input.taskId}`, agentLabel: input.agentLabel?.trim() || `task:${input.taskId}`,
    compartment: policy.compartment, scopes: policy.scopes, sensitivities: policy.sensitivities,
    tools, canWrite, canDelegate, maxDepth, ...(clampedTtl !== undefined ? { ttlSec: clampedTtl } : {}),
    metadata: {
      lane: 'task', taskId: input.taskId, scopeId: input.scopeId,
      ...(input.workId ? { workId: input.workId } : {}), ...(parent.parentTaskId ? { parentTaskId: parent.parentTaskId } : {}),
    },
  };
}

export function buildIssuedTaskLease(
  issued: MemoryContextGrantResponse, policy: DerivedTaskDelegationPolicy, delegatedUrl: string | null,
): DelegatedMemoryLease {
  const lineage: MemoryDelegationLineage = {
    rootSessionId: issued.context.rootSessionId || issued.grant.rootSessionId,
    contextId: issued.context.contextId, invocationId: issued.invocation.invocationId,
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
    maxDepth: Number.isFinite(issued.grant.maxDepth) ? Math.max(0, Math.trunc(issued.grant.maxDepth)) : policy.maxDepth,
    expiresAt: issued.grant.expiresAt, release: async () => {},
  };
}

export function buildTrackedTaskEntry(
  input: ForkTaskDelegationInput, issued: MemoryContextGrantResponse, baseLease: DelegatedMemoryLease,
  policy: DerivedTaskDelegationPolicy, resolvedParent?: ResolvedDelegationParent,
): TrackedTaskLeaseEntry {
  const slug = parseWorkstreamScopeSlug(input.scopeId) ?? undefined;
  return {
    taskId: input.taskId, scopeId: input.scopeId, workId: input.workId?.trim() || undefined,
    workSlug: slug, isWork: input.scopeId.trim() !== 'main',
    grantId: issued.grant.grantId, token: issued.grant.token,
    rootSessionId: baseLease.lineage?.rootSessionId, contextId: baseLease.lineage?.contextId,
    invocationId: baseLease.lineage?.invocationId, parentContextId: baseLease.lineage?.parentContextId,
    parentInvocationId: baseLease.lineage?.parentInvocationId,
    parentGrantId: resolvedParent?.parentGrantId, parentRootGrantId: resolvedParent?.parentRootGrantId,
    parentTaskId: resolvedParent?.parentTaskId,
    scopes: [...(baseLease.allowedScopes ?? policy.scopes)],
    sensitivities: [...(baseLease.allowedSensitivities ?? policy.sensitivities)],
    tools: [...(baseLease.allowedTools ?? policy.tools)],
    canWrite: Boolean(baseLease.canWrite), canDelegate: Boolean(baseLease.canDelegate),
    maxDepth: baseLease.maxDepth ?? 0, expiresAtMs: Date.parse(issued.grant.expiresAt),
    denied: false, lease: baseLease,
  };
}

export function buildDeniedTaskEntry(
  input: Pick<ForkTaskDelegationInput, 'taskId' | 'scopeId' | 'workId'>, reason: string, lease: DelegatedMemoryLease,
): TrackedTaskLeaseEntry {
  const slug = parseWorkstreamScopeSlug(input.scopeId) ?? undefined;
  return {
    taskId: input.taskId, scopeId: input.scopeId, workId: input.workId?.trim() || undefined,
    workSlug: slug, isWork: input.scopeId.trim() !== 'main',
    scopes: [], sensitivities: [], tools: [], canWrite: false, canDelegate: false, maxDepth: 0,
    denied: true, denialReason: reason, lease,
  };
}

export function buildTaskGrantAuth(entry: TrackedTaskLeaseEntry | undefined, nowMs = Date.now()): TaskDelegatedGrantAuth | null {
  if (!entry) return null;
  if (entry.denied || entry.denialReason) {
    return { ok: false, denied: true, reason: entry.denialReason || entry.lease.reason || 'delegated_memory_denied' };
  }
  if (!entry.lease.active || !entry.token) return null;
  if (Number.isFinite(entry.expiresAtMs) && nowMs >= entry.expiresAtMs!) {
    return { ok: false, denied: true, reason: 'grant_expired' };
  }
  return {
    ok: true,
    auth: { role: 'delegated', token: entry.token, ...(entry.workSlug ? { workSlug: entry.workSlug } : {}) },
    isWork: entry.isWork, ...(entry.workId ? { workId: entry.workId } : {}), tools: [...entry.tools],
  };
}

export function buildChatGrantAuth(entry: ActiveChatGrantEntry | undefined, nowMs = Date.now()): ChatDelegatedGrantAuth | null {
  if (!entry || !entry.token) return null;
  if (Number.isFinite(entry.expiresAtMs) && nowMs >= entry.expiresAtMs) return null;
  return { role: 'delegated', token: entry.token };
}

export function extractTaskExecutionLineage(entry: TrackedTaskLeaseEntry | undefined): MemoryDelegationLineage | undefined {
  if (!entry || entry.denied || entry.denialReason || !entry.lease.active || !entry.lease.lineage) return undefined;
  return { ...entry.lease.lineage };
}

export function cascadeRevokeTaskLeases(
  taskLeases: Map<string, TrackedTaskLeaseEntry>,
  seed: { grantIds?: string[]; taskIds?: string[] },
  reason: string,
): void {
  const revokedGrants = new Set((seed.grantIds ?? []).filter(Boolean));
  const revokedTasks = new Set((seed.taskIds ?? []).filter(Boolean));
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of taskLeases.values()) {
      const hit = (entry.parentGrantId && revokedGrants.has(entry.parentGrantId))
        || (entry.parentRootGrantId && revokedGrants.has(entry.parentRootGrantId))
        || (entry.parentTaskId && revokedTasks.has(entry.parentTaskId));
      if (!hit) continue;
      if (!entry.denied || entry.token) {
        entry.denied = true;
        entry.denialReason = reason;
        entry.token = undefined;
        changed = true;
      }
      if (entry.grantId && !revokedGrants.has(entry.grantId)) { revokedGrants.add(entry.grantId); changed = true; }
      if (!revokedTasks.has(entry.taskId)) { revokedTasks.add(entry.taskId); changed = true; }
    }
  }
}
