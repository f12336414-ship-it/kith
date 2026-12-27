import type { MemorySensitivity } from '../../contracts/memory-lineage-types.js';
import {
  isSubtaskOrigin,
  MIN_FORK_TTL_SEC,
  remainingTtlSec,
  scopesCover,
  type ActiveRootEntry,
  type DelegatedMemoryLease,
  type DerivedTaskDelegationPolicy,
  type ForkTaskDelegationInput,
  type ParentResolutionResult,
  type TaskOriginKind,
} from './memory-delegation-policy.js';

export interface TrackedTaskLeaseEntry {
  taskId: string;
  scopeId: string;
  workId?: string;
  workSlug?: string;
  isWork: boolean;
  grantId?: string;
  token?: string;
  rootSessionId?: string;
  contextId?: string;
  invocationId?: string;
  parentContextId?: string;
  parentInvocationId?: string;
  parentGrantId?: string;
  parentRootGrantId?: string;
  parentTaskId?: string;
  scopes: string[];
  sensitivities: MemorySensitivity[];
  tools: string[];
  canWrite: boolean;
  canDelegate: boolean;
  maxDepth: number;
  expiresAtMs?: number;
  denied: boolean;
  denialReason?: string;
  lease: DelegatedMemoryLease;
}

export interface ActiveChatGrantEntry {
  scopeId: string;
  rootGrantId: string;
  grantId: string;
  token: string;
  expiresAtMs: number;
}

export function resolveActiveParentGrantId(
  activeRoots: ReadonlyMap<string, ActiveRootEntry>,
  taskLeases: ReadonlyMap<string, TrackedTaskLeaseEntry>,
  query: {
    parentTaskId?: string;
    originKind?: TaskOriginKind;
    parentContextId?: string;
    parentInvocationId?: string;
    scopeId?: string;
  },
): string | undefined {
  const parentTaskId = query.parentTaskId?.trim();
  if (parentTaskId || query.originKind === 'subtask') {
    if (parentTaskId) {
      const entry = taskLeases.get(parentTaskId);
      return entry && !entry.denied && entry.lease.active ? entry.grantId : undefined;
    }
    const invId = query.parentInvocationId?.trim();
    if (invId) {
      for (const entry of taskLeases.values()) {
        if (!entry.denied && entry.lease.active && entry.invocationId === invId) return entry.grantId;
      }
      return undefined;
    }
    const ctxId = query.parentContextId?.trim();
    if (ctxId) {
      for (const entry of taskLeases.values()) {
        if (!entry.denied && entry.lease.active && entry.contextId === ctxId) return entry.grantId;
      }
    }
    return undefined;
  }

  const ctxId = query.parentContextId?.trim();
  if (ctxId) {
    for (const root of activeRoots.values()) if (root.contextId === ctxId) return root.rootGrantId;
    return undefined;
  }
  const invId = query.parentInvocationId?.trim();
  if (invId) {
    for (const root of activeRoots.values()) {
      if (root.invocationId === invId || root.attachedInvocationId === invId) return root.rootGrantId;
    }
    return undefined;
  }
  const scopeId = query.scopeId?.trim();
  return scopeId ? (activeRoots.get(scopeId) ?? activeRoots.get('main'))?.rootGrantId : undefined;
}

function resolveDirectTaskParent(
  taskLeases: ReadonlyMap<string, TrackedTaskLeaseEntry>,
  input: ForkTaskDelegationInput,
  policy: DerivedTaskDelegationPolicy,
  nowMs: number,
): ParentResolutionResult {
  const parentTaskId = input.parentTaskId?.trim() || input.capabilityCeiling?.parentTaskId?.trim();
  const reqGrantId = input.parentGrantId?.trim();
  const reqCtxId = input.parentContextId?.trim();
  const reqInvId = input.parentInvocationId?.trim();

  let parent: TrackedTaskLeaseEntry | undefined;
  if (parentTaskId) {
    parent = taskLeases.get(parentTaskId);
    if (!parent) return { ok: false, reason: 'parent_not_found' };
  } else {
    const entries = [...taskLeases.values()];
    parent = reqInvId
      ? entries.find((e) => e.invocationId === reqInvId)
      : reqGrantId
        ? entries.find((e) => e.grantId === reqGrantId)
        : reqCtxId
          ? entries.find((e) => e.contextId === reqCtxId)
          : undefined;
    if (!parent) return { ok: false, reason: 'parent_not_found' };
  }

  if (parent.denied || parent.denialReason) {
    if (parent.denialReason === 'parent_expired' || parent.denialReason === 'grant_expired') {
      return { ok: false, reason: 'parent_expired' };
    }
    return { ok: false, reason: parent.grantId ? 'parent_grant_revoked' : 'parent_delegation_denied' };
  }
  if (!parent.lease.active || !parent.grantId || !parent.token) return { ok: false, reason: 'parent_not_found' };
  if (reqGrantId && reqGrantId !== parent.grantId) return { ok: false, reason: 'parent_context_mismatch' };
  if (reqCtxId && parent.contextId && reqCtxId !== parent.contextId) return { ok: false, reason: 'parent_context_mismatch' };
  if (reqInvId && parent.invocationId && reqInvId !== parent.invocationId) return { ok: false, reason: 'parent_context_mismatch' };

  const rem = remainingTtlSec(parent.expiresAtMs, nowMs);
  if (rem !== undefined && rem < MIN_FORK_TTL_SEC) return { ok: false, reason: 'parent_expired' };
  if (!parent.canDelegate || parent.maxDepth <= 0) return { ok: false, reason: 'parent_delegation_denied' };
  if (!scopesCover(parent.scopes, policy.scopes)) return { ok: false, reason: 'parent_scope_mismatch' };
  if (!policy.sensitivities.every((s) => parent.sensitivities.includes(s))) return { ok: false, reason: 'parent_scope_mismatch' };

  return {
    ok: true,
    parent: {
      parentGrantId: parent.grantId, parentContextId: parent.contextId, parentInvocationId: parent.invocationId,
      expiresAtMs: parent.expiresAtMs, parentTaskId: parent.taskId, parentRootGrantId: parent.parentRootGrantId,
      maxDepth: parent.maxDepth, canWrite: parent.canWrite, allowedTools: parent.tools,
    },
  };
}

export function resolveCoherentParent(
  activeRoots: ReadonlyMap<string, ActiveRootEntry>,
  taskLeases: ReadonlyMap<string, TrackedTaskLeaseEntry>,
  input: ForkTaskDelegationInput,
  policy: DerivedTaskDelegationPolicy,
  nowMs = Date.now(),
): ParentResolutionResult {
  if (isSubtaskOrigin(input)) return resolveDirectTaskParent(taskLeases, input, policy, nowMs);

  const reqGrantId = input.parentGrantId?.trim();
  const reqCtxId = input.parentContextId?.trim();
  const reqInvId = input.parentInvocationId?.trim();
  const roots = [...activeRoots.values()];

  if (reqGrantId) {
    const tracked = roots.find((r) => r.rootGrantId === reqGrantId);
    if (tracked) {
      if (reqCtxId && tracked.contextId !== reqCtxId) return { ok: false, reason: 'parent_context_mismatch' };
      if (reqInvId && tracked.invocationId !== reqInvId && tracked.attachedInvocationId !== reqInvId) {
        return { ok: false, reason: 'parent_context_mismatch' };
      }
      if (!scopesCover(tracked.scopes, policy.scopes)) return { ok: false, reason: 'parent_scope_mismatch' };
      const rem = remainingTtlSec(tracked.expiresAtMs, nowMs);
      if (rem !== undefined && rem < MIN_FORK_TTL_SEC) return { ok: false, reason: 'parent_expired' };
      return {
        ok: true,
        parent: {
          parentGrantId: tracked.rootGrantId, parentContextId: tracked.contextId,
          parentInvocationId: reqInvId || tracked.invocationId, expiresAtMs: tracked.expiresAtMs,
          cachedScopeId: tracked.scopeId, parentRootGrantId: tracked.rootGrantId,
        },
      };
    }
    return {
      ok: true,
      parent: {
        parentGrantId: reqGrantId,
        ...(reqCtxId ? { parentContextId: reqCtxId } : {}),
        ...(reqInvId ? { parentInvocationId: reqInvId } : {}),
      },
    };
  }

  const candidate = reqCtxId
    ? roots.find((r) => r.contextId === reqCtxId)
    : reqInvId
      ? roots.find((r) => r.invocationId === reqInvId || r.attachedInvocationId === reqInvId)
      : (activeRoots.get(input.scopeId) ?? activeRoots.get('main'));
  if (!candidate) return { ok: false, reason: 'parent_not_found' };
  if (reqCtxId && reqInvId && candidate.invocationId !== reqInvId && candidate.attachedInvocationId !== reqInvId) {
    return { ok: false, reason: 'parent_context_mismatch' };
  }
  if (!scopesCover(candidate.scopes, policy.scopes)) return { ok: false, reason: 'parent_scope_mismatch' };
  const rem = remainingTtlSec(candidate.expiresAtMs, nowMs);
  if (rem !== undefined && rem < MIN_FORK_TTL_SEC) return { ok: false, reason: 'parent_expired' };
  return {
    ok: true,
    parent: {
      parentGrantId: candidate.rootGrantId, parentContextId: candidate.contextId,
      parentInvocationId: (reqCtxId && reqInvId) ? reqInvId : candidate.invocationId,
      expiresAtMs: candidate.expiresAtMs, cachedScopeId: candidate.scopeId, parentRootGrantId: candidate.rootGrantId,
    },
  };
}
