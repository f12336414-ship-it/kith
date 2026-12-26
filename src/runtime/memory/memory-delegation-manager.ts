import { randomUUID } from 'node:crypto';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { MemoryContextGrantResponse, MemoryDelegationLineage, MemoryDelegationPort } from '../../contracts/memory-delegation-types.js';
import { MemoryHttpError } from '../../contracts/memory-lineage-types.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS, type MemoryServiceSettings } from '../../contracts/settings-types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import {
  buildDelegatedMcpServerConfig,
  CHAT_MAIN_ROOT_TOOLS,
  CHAT_MAIN_TOOLS,
  CHAT_WORK_ROOT_TOOLS,
  classifyDelegationFallbackReason,
  DELEGATED_MEMORY_MCP_NAME,
  deriveTaskDelegationPolicy,
  MIN_FORK_TTL_SEC,
  remainingTtlSec,
  resolveCoherentParent,
  resolveDelegatedMcpUrl,
  sanitizeDelegationSensitivities,
  sanitizeDelegationTools,
  WORK_READ_TOOLS,
  type ActiveRootEntry,
  type DelegatedMemoryLease,
  type DerivedTaskDelegationPolicy,
  type ForkTaskDelegationInput,
  type OpenChatDelegationInput,
} from './memory-delegation-policy.js';

export {
  buildDelegatedMcpServerConfig,
  DELEGATED_MEMORY_MCP_NAME,
  deriveTaskDelegationPolicy,
  resolveDelegatedMcpUrl,
  type DelegatedMemoryLease,
  type DerivedTaskDelegationPolicy,
  type ForkTaskDelegationInput,
  type OpenChatDelegationInput,
};

export interface MemoryDelegationManagerDeps {
  client: MemoryDelegationPort;
  getSettings: () => MemoryServiceSettings | undefined;
  onWarning?: (message: string) => void;
}

function inactiveLease(fallback: boolean, reason: string): DelegatedMemoryLease {
  return { active: false, fallback, reason, release: async () => {} };
}

export class MemoryDelegationManager {
  private readonly activeRoots = new Map<string, ActiveRootEntry>();
  private readonly activeLeases = new Set<DelegatedMemoryLease>();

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

  async openForChatSession(input: OpenChatDelegationInput): Promise<DelegatedMemoryLease> {
    const settings = this.resolveSettings();
    if (!settings.enabled) return inactiveLease(true, 'memory_service_disabled');
    if (input.scopeId === 'ws:discovery') return inactiveLease(false, 'discovery_scope_denied');

    const slug = parseWorkstreamScopeSlug(input.scopeId);
    const isMain = !slug && input.scopeId === 'main';
    const scopes = isMain ? ['*'] : [input.workId?.trim() || input.scopeId];
    const sensitivities = sanitizeDelegationSensitivities();
    // Host root carries the delegatable ceiling for child worker forks; attached chat ACP stays strictly L0 read-only.
    const rootTools = sanitizeDelegationTools(isMain ? CHAT_MAIN_ROOT_TOOLS : CHAT_WORK_ROOT_TOOLS);
    const attachedTools = sanitizeDelegationTools(isMain ? CHAT_MAIN_TOOLS : WORK_READ_TOOLS);
    const ttlSec = Math.min(Math.max(60, Math.trunc(input.ttlSec ?? 7200)), 86_400);
    const delegatedUrl = resolveDelegatedMcpUrl(settings);

    let rootGrantId: string | undefined;
    try {
      const root = await this.deps.client.openContext({
        ownerId: settings.ownerId,
        principalId: input.principalId?.trim() || `kith:chat:${input.scopeId}`,
        agentLabel: 'kith-chat-host',
        compartment: isMain ? 'main' : (input.workId?.trim() || input.scopeId),
        claimCapture: true,
        captureStreamKey: `kith:chat:${input.scopeId}:${randomUUID()}`,
        scopes, sensitivities, tools: rootTools, canWrite: true, canDelegate: true, maxDepth: 2, ttlSec,
        metadata: { lane: 'chat', scopeId: input.scopeId, ...(input.workId ? { workId: input.workId } : {}) },
      }, { signal: input.signal });
      rootGrantId = root.grant.grantId;

      const canDelegate = Boolean(input.allowTaskDispatch);
      // Omit ttlSec on attach so the server inherits root.grant.expiresAt with zero clock drift.
      const attached = await this.deps.client.attachContext({
        parentGrantId: root.grant.grantId,
        contextId: root.context.contextId,
        parentInvocationId: root.invocation.invocationId,
        principalId: `acp:${input.agentLabel?.trim() || 'chat-engine'}`,
        agentLabel: input.agentLabel?.trim() || 'chat-engine',
        scopes, sensitivities, tools: attachedTools, canWrite: false, canDelegate, maxDepth: canDelegate ? 1 : 0,
      }, { signal: input.signal });

      const rootEntry: ActiveRootEntry = {
        scopeId: input.scopeId,
        rootGrantId: root.grant.grantId,
        rootSessionId: root.context.rootSessionId || root.grant.rootSessionId,
        contextId: root.context.contextId,
        invocationId: root.invocation.invocationId,
        scopes: root.grant.allowedScopes ?? scopes,
        expiresAtMs: Date.parse(root.grant.expiresAt),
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
          canWrite: Boolean(attached.grant.canWrite),
          canDelegate: Boolean(attached.grant.canDelegate),
          expiresAt: attached.grant.expiresAt,
          release: async () => {},
        },
        async () => {
          if (this.activeRoots.get(input.scopeId)?.rootGrantId === rootEntry.rootGrantId) {
            this.activeRoots.delete(input.scopeId);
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

  private openStandaloneTaskContext(
    settings: MemoryServiceSettings,
    input: ForkTaskDelegationInput,
    policy: DerivedTaskDelegationPolicy,
  ): Promise<MemoryContextGrantResponse> {
    return this.deps.client.openContext({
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
        ...(input.parentContextId ? { originContextId: input.parentContextId } : {}),
      },
    }, { signal: input.signal });
  }

  async forkForWorkerTask(input: ForkTaskDelegationInput): Promise<DelegatedMemoryLease> {
    const settings = this.resolveSettings();
    if (!settings.enabled) return inactiveLease(true, 'memory_service_disabled');
    const policy = deriveTaskDelegationPolicy(input);
    if (!policy.allowed) return inactiveLease(false, policy.reason ?? 'capability_denied');

    const parent = resolveCoherentParent(this.activeRoots, input, policy);
    const delegatedUrl = resolveDelegatedMcpUrl(settings);

    try {
      let issued: MemoryContextGrantResponse;
      if (parent) {
        const rem = remainingTtlSec(parent.expiresAtMs);
        const clampedTtl = rem !== undefined
          ? Math.max(MIN_FORK_TTL_SEC, Math.min(policy.ttlSec, rem))
          : (input.ttlSec !== undefined ? policy.ttlSec : undefined);
        try {
          issued = await this.deps.client.forkContext({
            parentGrantId: parent.parentGrantId,
            ...(parent.parentContextId ? { parentContextId: parent.parentContextId } : {}),
            ...(parent.parentInvocationId ? { parentInvocationId: parent.parentInvocationId } : {}),
            principalId: `kith:task:${input.taskId}`,
            agentLabel: input.agentLabel?.trim() || `task:${input.taskId}`,
            compartment: policy.compartment, scopes: policy.scopes, sensitivities: policy.sensitivities,
            tools: policy.tools, canWrite: policy.canWrite, canDelegate: policy.canDelegate,
            maxDepth: policy.maxDepth, ...(clampedTtl !== undefined ? { ttlSec: clampedTtl } : {}),
            metadata: { lane: 'task', taskId: input.taskId, scopeId: input.scopeId, ...(input.workId ? { workId: input.workId } : {}) },
          }, { signal: input.signal });
        } catch (err) {
          if (parent.cachedScopeId && !input.parentGrantId && err instanceof MemoryHttpError && err.statusCode === 401) {
            if (this.activeRoots.get(parent.cachedScopeId)?.rootGrantId === parent.parentGrantId) {
              this.activeRoots.delete(parent.cachedScopeId);
            }
            issued = await this.openStandaloneTaskContext(settings, input, policy);
          } else {
            throw err;
          }
        }
      } else {
        issued = await this.openStandaloneTaskContext(settings, input, policy);
      }

      const lineage: MemoryDelegationLineage = {
        rootSessionId: issued.context.rootSessionId || issued.grant.rootSessionId,
        contextId: issued.context.contextId,
        invocationId: issued.invocation.invocationId,
        captureRole: issued.invocation.captureRole || 'delegate',
      };
      const mcpServer = delegatedUrl ? buildDelegatedMcpServerConfig(delegatedUrl, issued.grant.token) : undefined;
      return this.trackLease(
        {
          active: true, fallback: false, grantId: issued.grant.grantId, lineage, mcpServer,
          allowedScopes: issued.grant.allowedScopes ?? policy.scopes,
          allowedSensitivities: issued.grant.allowedSensitivities ?? policy.sensitivities,
          allowedTools: issued.grant.allowedTools ?? policy.tools,
          canWrite: Boolean(issued.grant.canWrite),
          canDelegate: Boolean(issued.grant.canDelegate),
          expiresAt: issued.grant.expiresAt,
          release: async () => {},
        },
        async () => { await this.safeRevoke(issued.grant.grantId); },
      );
    } catch (err) {
      const reason = classifyDelegationFallbackReason(err);
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.deps.onWarning?.(`Delegated memory task fallback (${reason}): ${msg}`);
      return inactiveLease(true, reason);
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
    await Promise.allSettled(leases.map((l) => l.release()));
  }
}
