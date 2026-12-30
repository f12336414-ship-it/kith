import { MemoryDelegationClient } from '../adapters/memory/memory-delegation-client.js';
import { MemoryHttpClient } from '../adapters/memory/memory-http-client.js';
import type {
  ArtifactStorePort,
  LocalExecutionConstraintRepo,
  MemoryChangeEvent,
  MemoryDatasetLineage,
  MemoryDelegationPort,
  MemoryLineageFields,
  MemoryOutboxRepo,
  MemoryReconcileActionResult,
  MemoryReconciliationResolution,
  MemoryServiceClientAuth,
  MemoryServiceClientPort,
  MemorySyncStats,
  SecretsPort,
} from '../contracts/ports.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS, type MemoryServiceSettings } from '../contracts/settings-types.js';
import type { KnownWorkstreamHint } from '../domain/permissions/local-tightening-parser.js';
import { LocalConstraintStore } from '../runtime/memory/local-constraint-store.js';
import { MemoryConstraintGuard } from '../runtime/memory/memory-constraint-guard.js';
import { MemoryDelegationManager } from '../runtime/memory/memory-delegation-manager.js';
import { MemoryRecallBridge, type MemoryRecallClientLike } from '../runtime/memory/memory-recall-bridge.js';
import type { OpenTaskSummary } from '../runtime/memory/recall-continuation.js';
import { MemorySyncWorker, type MemorySyncWorkerStatus } from '../runtime/memory/memory-sync-worker.js';

const INVALIDATING_OPS = new Set([
  'memory_added', 'memory_corrected', 'memory_withdrawn', 'memory_deleted',
  'event_deleted', 'artifact_deleted', 'constraint_updated',
]);

export interface MemoryWiringDeps {
  getSettings: () => MemoryServiceSettings | undefined;
  secrets: Pick<SecretsPort, 'get'>;
  outbox: MemoryOutboxRepo;
  artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>;
  localConstraints?: LocalExecutionConstraintRepo;
  listKnownWorkstreams?: () => readonly KnownWorkstreamHint[];
  listOpenTasks?: (scopeId: string) => readonly OpenTaskSummary[];
  now?: () => Date;
  onClearPermissionGrants?: () => void;
  onGenerationChange?: (lineage: MemoryDatasetLineage) => void | Promise<void>;
  onDatasetMismatch?: (info: { previousLineage: MemoryLineageFields; currentLineage: MemoryLineageFields }) => void | Promise<void>;
  onRemoteChange?: (changes: MemoryChangeEvent[], committedSeq: number) => void | Promise<void>;
  onError?: (err: unknown) => void;
  startWorker?: boolean;
}

export interface MemoryServiceWiring {
  readonly enabled: boolean;
  readonly client: MemoryServiceClientPort | undefined;
  readonly delegationClient: MemoryDelegationPort | undefined;
  readonly delegationManager: MemoryDelegationManager | undefined;
  readonly syncWorker: MemorySyncWorker | undefined;
  readonly recallBridge: MemoryRecallBridge | undefined;
  readonly constraintGuard: MemoryConstraintGuard | undefined;
  readonly localConstraints: LocalConstraintStore | undefined;
  syncNow(): Promise<unknown>;
  getOutboxStats(): MemorySyncStats;
  getSyncStatus?(): MemorySyncWorkerStatus;
  reconcile?(action: MemoryReconciliationResolution): Promise<MemoryReconcileActionResult>;
  dispose(): void;
}

export function createMemoryServiceWiring(deps: MemoryWiringDeps): MemoryServiceWiring {
  const resolveSettings = (): MemoryServiceSettings => ({
    ...DEFAULT_MEMORY_SERVICE_SETTINGS,
    ...(deps.getSettings() ?? {}),
  });
  const isEnabled = () => Boolean(resolveSettings().enabled);
  deps.outbox.setEnabledProvider?.(isEnabled);
  const initial = resolveSettings();

  const localConstraints = deps.localConstraints
    ? new LocalConstraintStore(deps.localConstraints, {
        listKnownWorkstreams: deps.listKnownWorkstreams,
        onTightened: () => deps.onClearPermissionGrants?.(),
      })
    : undefined;

  if (!initial.enabled) {
    const localGuard = localConstraints ? new MemoryConstraintGuard({ localConstraints }) : undefined;
    return {
      enabled: false,
      client: undefined,
      delegationClient: undefined,
      delegationManager: undefined,
      syncWorker: undefined,
      recallBridge: undefined,
      constraintGuard: localGuard,
      localConstraints,
      syncNow: async () => ({ enabled: false }),
      getOutboxStats: () => deps.outbox.getStats(),
      dispose: () => {},
    };
  }

  deps.outbox.resetStaleSending?.();

  const client = new MemoryHttpClient({
    baseUrl: initial.baseUrl,
    mcpGatewayUrl: initial.mcpGatewayUrl,
    secrets: deps.secrets,
  });
  const delegationClient = new MemoryDelegationClient({
    baseUrl: initial.baseUrl,
    secrets: deps.secrets,
  });
  const delegationManager = new MemoryDelegationManager({
    client: delegationClient,
    getSettings: resolveSettings,
    onWarning: (msg) => deps.onError?.(new Error(msg)),
  });

  const resolveRecallAuth = (callerScopeId?: string, explicitAuth?: MemoryServiceClientAuth) => {
    if (explicitAuth) return explicitAuth;
    const scope = callerScopeId?.trim() ?? '';
    if (scope === 'main' || scope === 'supervisor') return { role: 'supervisor' as const };
    if (scope.startsWith('ws:') && scope.length > 3 && scope !== 'ws:discovery') {
      return { role: 'work' as const, workSlug: scope.slice(3) };
    }
    throw new Error(`Forbidden: unsupported callerScopeId for memory recall (${scope || 'empty'})`);
  };
  const recallClient: MemoryRecallClientLike = {
    recall: (req, opts) => {
      const { callerScopeId, auth: reqAuth, ...rest } = req;
      const forwardOpts = opts?.signal ? { signal: opts.signal } : undefined;
      return client.recall(rest, resolveRecallAuth(callerScopeId, reqAuth ?? opts?.auth), forwardOpts);
    },
    timeline: (req, opts) => {
      const { callerScopeId, auth: reqAuth, ...rest } = req;
      const forwardOpts = opts?.signal ? { signal: opts.signal } : undefined;
      return client.timeline(rest, resolveRecallAuth(callerScopeId, reqAuth ?? opts?.auth), forwardOpts);
    },
  };
  const recallBridge = new MemoryRecallBridge({
    client: recallClient,
    getSettings: resolveSettings,
    isTaskMemoryDenied: (taskId) => delegationManager.isTaskMemoryDenied(taskId),
    getTaskGrantAuth: (taskId) => delegationManager.getTaskGrantAuth(taskId),
    getChatGrantAuth: (scopeId) => delegationManager.getChatGrantAuth(scopeId),
    onTaskGrantInvalid: (taskId, reason) => delegationManager.markTaskGrantInvalid(taskId, reason),
    listOpenTasks: deps.listOpenTasks,
    ...(deps.now ? { now: deps.now } : {}),
  });

  const constraintGuard = new MemoryConstraintGuard({
    fetchActive: client.listActiveConstraints ? () => client.listActiveConstraints!({ role: 'sync' }) : undefined,
    localConstraints,
  });

  const syncWorker = new MemorySyncWorker({
    outbox: deps.outbox,
    client,
    artifacts: deps.artifacts,
    sourceId: initial.sourceId,
    isEnabled,
    onConstraintsSynced: (list, seq, lineage) => constraintGuard.update(list, seq, lineage),
    onGenerationChange: async (newLineage) => {
      recallBridge.clearAll();
      constraintGuard.markResyncing(newLineage);
      deps.onClearPermissionGrants?.();
      await deps.onGenerationChange?.(newLineage);
      void constraintGuard.refresh().catch((err) => deps.onError?.(err));
    },
    onDatasetMismatch: async (info) => {
      recallBridge.clearAll();
      constraintGuard.markResyncing(info.currentLineage);
      deps.onClearPermissionGrants?.();
      await deps.onDatasetMismatch?.(info);
    },
    onRemoteChange: async (changes, committedSeq) => {
      const invalidating = changes.filter((c) => INVALIDATING_OPS.has(c.operation));
      if (invalidating.length === 0) return;
      recallBridge.clearAll();
      await deps.onRemoteChange?.(invalidating, committedSeq);
    },
    onError: deps.onError,
  });

  if (deps.startWorker !== false) {
    syncWorker.start();
  }

  return {
    get enabled() { return isEnabled(); },
    client,
    delegationClient,
    delegationManager,
    syncWorker,
    recallBridge,
    constraintGuard,
    localConstraints,
    syncNow: async () => (
      isEnabled()
        ? syncWorker.tick()
        : { enabled: false, drain: { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 }, poll: null }
    ),
    getOutboxStats: () => deps.outbox.getStats(),
    getSyncStatus: () => syncWorker.getStatus(),
    reconcile: (action) => syncWorker.reconcile(action),
    dispose: () => {
      syncWorker.stop();
      void delegationManager.dispose();
    },
  };
}
