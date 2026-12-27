import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { MemoryContextGrantResponse, MemoryDelegationLineage, MemoryDelegationPort } from '../../contracts/memory-delegation-types.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS, type MemoryServiceSettings } from '../../contracts/settings-types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import {
  buildAttachChatRequest, buildForkTaskRequest, buildIssuedTaskLease,
  buildOpenChatRequest, buildStandaloneTaskRequest, resolveActiveParentGrantId,
} from './memory-delegation-builders.js';
import {
  buildDelegatedMcpServerConfig, CHAT_MAIN_ROOT_TOOLS, CHAT_MAIN_TOOLS, CHAT_WORK_ROOT_TOOLS,
  classifyDelegationFallbackReason, classifyParentDenialReason, DELEGATED_MEMORY_MCP_NAME,
  deriveTaskDelegationPolicy, hasParentTaskOrigin, isStaleParentGrantError, isTrustedStandaloneTask,
  resolveCoherentParent, resolveDelegatedMcpUrl, sanitizeDelegationSensitivities, sanitizeDelegationTools,
  WORK_READ_TOOLS, type ActiveRootEntry, type DelegatedMemoryLease, type DerivedTaskDelegationPolicy,
  type ForkTaskDelegationInput, type OpenChatDelegationInput, type ResolvedDelegationParent, type TaskOriginKind,
} from './memory-delegation-policy.js';

export {
  buildDelegatedMcpServerConfig, DELEGATED_MEMORY_MCP_NAME, deriveTaskDelegationPolicy, resolveDelegatedMcpUrl,
  type DelegatedMemoryLease, type DerivedTaskDelegationPolicy, type ForkTaskDelegationInput,
  type OpenChatDelegationInput, type TaskOriginKind,
};

export interface MemoryDelegationManagerDeps {
  client: MemoryDelegationPort;
  getSettings: () => MemoryServiceSettings | undefined;
  onWarning?: (message: string) => void;
}

interface TrackedTaskLeaseEntry {
  lease: DelegatedMemoryLease;
  parentRootGrantId?: string;
  revokedReason?: string;
}

function inactiveLease(fallback: boolean, reason: string, denied = false): DelegatedMemoryLease {
  return { active: false, fallback, ...(denied ? { denied: true } : {}), reason, release: async () => {} };
}

export class MemoryDelegationManager {
  private readonly activeRoots = new Map<string, ActiveRootEntry>();
  private readonly activeLeases = new Set<DelegatedMemoryLease>();
  private readonly taskLeases = new Map<string, TrackedTaskLeaseEntry>();

  constructor(private readonly deps: MemoryDelegationManagerDeps) {}

  private resolveSettings(): MemoryServiceSettings {
    return { ...DEFAULT_MEMORY_SERVICE_SETTINGS, ...(this.deps.getSettings() ?? {}) };
  }

  private async safeRevoke(grantId: string | undefined): Promise<void> {
    if (!grantId?.trim()) return;
    try {
      await this.deps.client.revokeGrant(grantId);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.deps.onWarning?.(`Delegated memory revoke failed (${grantId}): ${msg}`);
    }
  }

  private trackLease(lease: DelegatedMemoryLease, onRelease: () => Promise<void>): DelegatedMemoryLease {
    let released = false;
    const tracked: DelegatedMemoryLease = {
      ...lease,
      release: async () => {
        if (released) return;
        released = true;
        this.activeLeases.delete(tracked);
        await onRelease();
      },
    };
    this.activeLeases.add(tracked);
    return tracked;
  }

  private trackDeniedTaskLease(taskId: string, reason: string): DelegatedMemoryLease {
    const entry: TrackedTaskLeaseEntry = { lease: inactiveLease(false, reason, true), revokedReason: reason };
    const tracked: DelegatedMemoryLease = {
      active: false, fallback: false, denied: true, reason,
      release: async () => { if (this.taskLeases.get(taskId) === entry) this.taskLeases.delete(taskId); },
    };
    entry.lease = tracked;
    this.taskLeases.set(taskId, entry);
    return tracked;
  }

  private evictStaleRoot(parent: ResolvedDelegationParent): void {
    if (parent.cachedScopeId && this.activeRoots.get(parent.cachedScopeId)?.rootGrantId === parent.parentGrantId) {
      this.activeRoots.delete(parent.cachedScopeId);
    }
  }

  resolveActiveParentGrantId(query: { parentContextId?: string; parentInvocationId?: string; scopeId?: string }): string | undefined {
    return resolveActiveParentGrantId(this.activeRoots, query);
  }

  getTaskMemoryDenialReason(taskId: string): string | undefined {
    const entry = this.taskLeases.get(taskId);
    if (!entry) return undefined;
    if (entry.revokedReason) return entry.revokedReason;
    return entry.lease.denied ? (entry.lease.reason ?? 'delegated_memory_denied') : undefined;
  }

  isTaskMemoryDenied(taskId: string): boolean {
    return this.getTaskMemoryDenialReason(taskId) !== undefined;
  }

  async openForChatSession(input: OpenChatDelegationInput): Promise<DelegatedMemoryLease> {
    const settings = this.resolveSettings();
    if (!settings.enabled) return inactiveLease(true, 'memory_service_disabled');
    if (input.scopeId === 'ws:discovery') return inactiveLease(false, 'discovery_scope_denied', true);

    const slug = parseWorkstreamScopeSlug(input.scopeId);
    const isMain = !slug && input.scopeId === 'main';
    const scopes = isMain ? ['*'] : [input.workId?.trim() || input.scopeId];
    const sensitivities = sanitizeDelegationSensitivities();
    const rootTools = sanitizeDelegationTools(isMain ? CHAT_MAIN_ROOT_TOOLS : CHAT_WORK_ROOT_TOOLS);
    const attachedTools = sanitizeDelegationTools(isMain ? CHAT_MAIN_TOOLS : WORK_READ_TOOLS);
    const ttlSec = Math.min(Math.max(60, Math.trunc(input.ttlSec ?? 7200)), 86_400);
    const delegatedUrl = resolveDelegatedMcpUrl(settings);

    let rootGrantId: string | undefined;
    try {
      const root = await this.deps.client.openContext(
        buildOpenChatRequest(settings, input, isMain, scopes, sensitivities, rootTools, ttlSec),
        { signal: input.signal },
      );
      rootGrantId = root.grant.grantId;
      const attached = await this.deps.client.attachContext(
        buildAttachChatRequest(root, input, scopes, sensitivities, attachedTools),
        { signal: input.signal },
      );
      const rootEntry: ActiveRootEntry = {
        scopeId: input.scopeId, rootGrantId: root.grant.grantId,
        rootSessionId: root.context.rootSessionId || root.grant.rootSessionId,
        contextId: root.context.contextId, invocationId: root.invocation.invocationId,
        scopes: root.grant.allowedScopes ?? scopes, expiresAtMs: Date.parse(root.grant.expiresAt),
      };
      this.activeRoots.set(input.scopeId, rootEntry);

      const lineage: MemoryDelegationLineage = {
        rootSessionId: rootEntry.rootSessionId, contextId: rootEntry.contextId,
        invocationId: rootEntry.invocationId, captureRole: 'owner',
      };
      const mcpServer = delegatedUrl ? buildDelegatedMcpServerConfig(delegatedUrl, attached.grant.token) : undefined;
      return this.trackLease(
        {
          active: true, fallback: false, rootGrantId: root.grant.grantId, grantId: attached.grant.grantId,
          lineage, mcpServer,
          allowedScopes: attached.grant.allowedScopes ?? scopes,
          allowedSensitivities: attached.grant.allowedSensitivities ?? sensitivities,
          allowedTools: attached.grant.allowedTools ?? attachedTools,
          canWrite: Boolean(attached.grant.canWrite), canDelegate: Boolean(attached.grant.canDelegate),
          expiresAt: attached.grant.expiresAt, release: async () => {},
        },
        async () => {
          if (this.activeRoots.get(input.scopeId)?.rootGrantId === rootEntry.rootGrantId) this.activeRoots.delete(input.scopeId);
          for (const entry of this.taskLeases.values()) {
            if (entry.parentRootGrantId === rootEntry.rootGrantId) entry.revokedReason = 'parent_grant_revoked';
          }
          await Promise.allSettled([this.safeRevoke(attached.grant.grantId), this.safeRevoke(root.grant.grantId)]);
        },
      );
    } catch (err) {
      if (rootGrantId) await this.safeRevoke(rootGrantId);
      const reason = classifyDelegationFallbackReason(err);
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.deps.onWarning?.(`Delegated memory chat fallback (${reason}): ${msg}`);
      return inactiveLease(true, reason);
    }
  }

  async forkForWorkerTask(input: ForkTaskDelegationInput): Promise<DelegatedMemoryLease> {
    const settings = this.resolveSettings();
    if (!settings.enabled) return inactiveLease(true, 'memory_service_disabled');
    const policy = deriveTaskDelegationPolicy(input);
    if (!policy.allowed) return this.trackDeniedTaskLease(input.taskId, policy.reason ?? 'capability_denied');

    const hasParent = hasParentTaskOrigin(input);
    const trustedStandalone = isTrustedStandaloneTask(input);
    const parentRes = resolveCoherentParent(this.activeRoots, input, policy);
    const delegatedUrl = resolveDelegatedMcpUrl(settings);

    if (hasParent && !parentRes.ok) {
      this.deps.onWarning?.(`Delegated memory task denied (${parentRes.reason}): task=${input.taskId}`);
      return this.trackDeniedTaskLease(input.taskId, parentRes.reason);
    }
    if (!hasParent && !parentRes.ok && !trustedStandalone) {
      return this.trackDeniedTaskLease(input.taskId, 'standalone_origin_not_trusted');
    }

    try {
      let issued: MemoryContextGrantResponse;
      let parentRootGrantId: string | undefined;
      if (parentRes.ok) {
        const parent = parentRes.parent;
        try {
          issued = await this.deps.client.forkContext(buildForkTaskRequest(parent, input, policy), { signal: input.signal });
          parentRootGrantId = parent.parentGrantId;
        } catch (err) {
          if (isStaleParentGrantError(err)) this.evictStaleRoot(parent);
          if (hasParent) {
            const reason = classifyParentDenialReason(err);
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            this.deps.onWarning?.(`Delegated memory parent fork denied (${reason}): ${msg}`);
            return this.trackDeniedTaskLease(input.taskId, reason);
          }
          if (trustedStandalone && parent.cachedScopeId && isStaleParentGrantError(err)) {
            issued = await this.deps.client.openContext(buildStandaloneTaskRequest(settings, input, policy), { signal: input.signal });
          } else {
            throw err;
          }
        }
      } else {
        issued = await this.deps.client.openContext(buildStandaloneTaskRequest(settings, input, policy), { signal: input.signal });
      }

      const baseLease = buildIssuedTaskLease(issued, policy, delegatedUrl);
      const taskEntry: TrackedTaskLeaseEntry = { lease: baseLease, parentRootGrantId };
      const tracked = this.trackLease(baseLease, async () => {
        if (this.taskLeases.get(input.taskId) === taskEntry) this.taskLeases.delete(input.taskId);
        await this.safeRevoke(issued.grant.grantId);
      });
      taskEntry.lease = tracked;
      this.taskLeases.set(input.taskId, taskEntry);
      return tracked;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      if (hasParent || !trustedStandalone) {
        const reason = classifyParentDenialReason(err);
        this.deps.onWarning?.(`Delegated memory task denied (${reason}): ${msg}`);
        return this.trackDeniedTaskLease(input.taskId, reason);
      }
      const reason = classifyDelegationFallbackReason(err);
      this.deps.onWarning?.(`Delegated memory task fallback (${reason}): ${msg}`);
      return reason === 'delegation_unsupported' || reason === 'network_error'
        ? inactiveLease(true, reason)
        : this.trackDeniedTaskLease(input.taskId, reason);
    }
  }

  async withTaskDelegation<T>(input: ForkTaskDelegationInput, fn: (lease: DelegatedMemoryLease) => Promise<T>): Promise<T> {
    const lease = await this.forkForWorkerTask(input);
    try { return await fn(lease); } finally { await lease.release(); }
  }

  async dispose(): Promise<void> {
    const leases = [...this.activeLeases];
    this.activeLeases.clear();
    this.activeRoots.clear();
    this.taskLeases.clear();
    await Promise.allSettled(leases.map((l) => l.release()));
  }
}
