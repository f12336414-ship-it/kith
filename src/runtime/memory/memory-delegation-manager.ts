import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import type { MemoryDelegationLineage, MemoryDelegationPort } from '../../contracts/memory-delegation-types.js';
import { MemoryHttpError } from '../../contracts/memory-lineage-types.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS, type MemoryServiceSettings } from '../../contracts/settings-types.js';
import { redactSecrets } from '../../kernel/dlp.js';
import {
  buildDelegatedMcpServerConfig,
  CHAT_MAIN_TOOLS,
  DELEGATED_MEMORY_MCP_NAME,
  deriveTaskDelegationPolicy,
  resolveDelegatedMcpUrl,
  sanitizeDelegationSensitivities,
  sanitizeDelegationTools,
  WORK_READ_TOOLS,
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

interface ActiveRootEntry {
  scopeId: string;
  rootGrantId: string;
  rootSessionId: string;
  contextId: string;
  invocationId: string;
}

function inactiveLease(fallback: boolean, reason: string): DelegatedMemoryLease {
  return { active: false, fallback, reason, release: async () => {} };
}

function classifyFallbackReason(err: unknown): string {
  if (err instanceof MemoryHttpError) {
    if (err.statusCode === 404 || err.statusCode === 501) return 'delegation_unsupported';
    if (err.statusCode === 0 || err.code === 'NETWORK_ERROR') return 'network_error';
    return `http_${err.statusCode}`;
  }
  return 'delegation_error';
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
    const rootTools = sanitizeDelegationTools(isMain ? CHAT_MAIN_TOOLS : WORK_READ_TOOLS);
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
        captureStreamKey: `kith:chat:${input.scopeId}`,
        scopes,
        sensitivities,
        tools: rootTools,
        canWrite: false,
        canDelegate: true,
        maxDepth: 2,
        ttlSec,
        metadata: { lane: 'chat', scopeId: input.scopeId, ...(input.workId ? { workId: input.workId } : {}) },
      }, { signal: input.signal });
      rootGrantId = root.grant.grantId;

      const canDelegate = Boolean(input.allowTaskDispatch);
      const attached = await this.deps.client.attachContext({
        parentGrantId: root.grant.grantId,
        contextId: root.context.contextId,
        parentInvocationId: root.invocation.invocationId,
        principalId: `acp:${input.agentLabel?.trim() || 'chat-engine'}`,
        agentLabel: input.agentLabel?.trim() || 'chat-engine',
        scopes,
        sensitivities,
        tools: rootTools,
        canWrite: false,
        canDelegate,
        maxDepth: canDelegate ? 1 : 0,
        ttlSec,
      }, { signal: input.signal });

      const rootEntry: ActiveRootEntry = {
        scopeId: input.scopeId,
        rootGrantId: root.grant.grantId,
        rootSessionId: root.context.rootSessionId || root.grant.rootSessionId,
        contextId: root.context.contextId,
        invocationId: root.invocation.invocationId,
      };
      this.activeRoots.set(input.scopeId, rootEntry);

      const lineage: MemoryDelegationLineage = {
        rootSessionId: rootEntry.rootSessionId,
        contextId: rootEntry.contextId,
        invocationId: rootEntry.invocationId,
        captureRole: 'owner',
      };
      const mcpServer = delegatedUrl ? buildDelegatedMcpServerConfig(delegatedUrl, attached.grant.token) : undefined;
      return this.trackLease(
        {
          active: true,
          fallback: false,
          rootGrantId: root.grant.grantId,
          grantId: attached.grant.grantId,
          lineage,
          mcpServer,
          allowedScopes: attached.grant.allowedScopes ?? scopes,
          allowedSensitivities: attached.grant.allowedSensitivities ?? sensitivities,
          allowedTools: attached.grant.allowedTools ?? rootTools,
          canWrite: Boolean(attached.grant.canWrite),
          canDelegate: Boolean(attached.grant.canDelegate),
          expiresAt: attached.grant.expiresAt,
          release: async () => {},
        },
        async () => {
          if (this.activeRoots.get(input.scopeId)?.rootGrantId === rootEntry.rootGrantId) {
            this.activeRoots.delete(input.scopeId);
          }
          await Promise.allSettled([
            this.safeRevoke(attached.grant.grantId),
            this.safeRevoke(root.grant.grantId),
          ]);
        },
      );
    } catch (err) {
      if (rootGrantId) await this.safeRevoke(rootGrantId);
      const reason = classifyFallbackReason(err);
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      this.deps.onWarning?.(`Delegated memory chat fallback (${reason}): ${msg}`);
      return inactiveLease(true, reason);
    }
  }

  async forkForWorkerTask(input: ForkTaskDelegationInput): Promise<DelegatedMemoryLease> {
    const settings = this.resolveSettings();
    if (!settings.enabled) return inactiveLease(true, 'memory_service_disabled');
    const policy = deriveTaskDelegationPolicy(input);
    if (!policy.allowed) return inactiveLease(false, policy.reason ?? 'capability_denied');

    const activeRoot = this.activeRoots.get(input.scopeId) ?? this.activeRoots.get('main');
    const parentGrantId = input.parentGrantId?.trim() || activeRoot?.rootGrantId;
    const parentContextId = input.parentContextId?.trim() || activeRoot?.contextId;
    const parentInvocationId = input.parentInvocationId?.trim() || activeRoot?.invocationId;
    const delegatedUrl = resolveDelegatedMcpUrl(settings);

    try {
      const forked = await this.deps.client.forkContext({
        ...(parentGrantId ? { parentGrantId } : {}),
        ...(parentContextId ? { parentContextId } : {}),
        ...(parentInvocationId ? { parentInvocationId } : {}),
        principalId: `kith:task:${input.taskId}`,
        agentLabel: input.agentLabel?.trim() || `task:${input.taskId}`,
        compartment: policy.compartment,
        scopes: policy.scopes,
        sensitivities: policy.sensitivities,
        tools: policy.tools,
        canWrite: policy.canWrite,
        canDelegate: policy.canDelegate,
        maxDepth: policy.maxDepth,
        ttlSec: policy.ttlSec,
        metadata: { lane: 'task', taskId: input.taskId, scopeId: input.scopeId, ...(input.workId ? { workId: input.workId } : {}) },
      }, { signal: input.signal });

      const lineage: MemoryDelegationLineage = {
        rootSessionId: forked.context.rootSessionId || forked.grant.rootSessionId,
        contextId: forked.context.contextId,
        invocationId: forked.invocation.invocationId,
        captureRole: forked.invocation.captureRole || 'delegate',
      };
      const mcpServer = delegatedUrl ? buildDelegatedMcpServerConfig(delegatedUrl, forked.grant.token) : undefined;
      return this.trackLease(
        {
          active: true,
          fallback: false,
          grantId: forked.grant.grantId,
          lineage,
          mcpServer,
          allowedScopes: forked.grant.allowedScopes ?? policy.scopes,
          allowedSensitivities: forked.grant.allowedSensitivities ?? policy.sensitivities,
          allowedTools: forked.grant.allowedTools ?? policy.tools,
          canWrite: Boolean(forked.grant.canWrite),
          canDelegate: Boolean(forked.grant.canDelegate),
          expiresAt: forked.grant.expiresAt,
          release: async () => {},
        },
        async () => { await this.safeRevoke(forked.grant.grantId); },
      );
    } catch (err) {
      const reason = classifyFallbackReason(err);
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
