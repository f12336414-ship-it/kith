import { MemoryHttpClient } from '../adapters/memory/memory-http-client.js';
import type {
  ArtifactStorePort,
  MemoryChangeEvent,
  MemoryOutboxRepo,
  MemoryServiceClientPort,
  MemorySyncStats,
  SecretsPort,
} from '../contracts/ports.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS, type MemoryServiceSettings } from '../contracts/settings-types.js';
import { MemoryConstraintGuard } from '../runtime/memory/memory-constraint-guard.js';
import { MemoryRecallBridge, type MemoryRecallClientLike } from '../runtime/memory/memory-recall-bridge.js';
import { MemorySyncWorker } from '../runtime/memory/memory-sync-worker.js';

const INVALIDATING_OPS = new Set([
  'memory_added', 'memory_corrected', 'memory_withdrawn', 'memory_deleted',
  'event_deleted', 'artifact_deleted', 'constraint_updated',
]);

export interface MemoryWiringDeps {
  getSettings: () => MemoryServiceSettings | undefined;
  secrets: Pick<SecretsPort, 'get'>;
  outbox: MemoryOutboxRepo;
  artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>;
  onRemoteChange?: (changes: MemoryChangeEvent[], committedSeq: number) => void | Promise<void>;
  onError?: (err: unknown) => void;
  startWorker?: boolean;
}

export interface MemoryServiceWiring {
  readonly enabled: boolean;
  readonly client: MemoryServiceClientPort | undefined;
  readonly syncWorker: MemorySyncWorker | undefined;
  readonly recallBridge: MemoryRecallBridge | undefined;
  readonly constraintGuard: MemoryConstraintGuard | undefined;
  syncNow(): Promise<unknown>;
  getOutboxStats(): MemorySyncStats;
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

  if (!initial.enabled) {
    return {
      enabled: false,
      client: undefined,
      syncWorker: undefined,
      recallBridge: undefined,
      constraintGuard: undefined,
      syncNow: async () => ({ enabled: false }),
      getOutboxStats: () => deps.outbox.getStats(),
      dispose: () => {},
    };
  }

  const client = new MemoryHttpClient({
    baseUrl: initial.baseUrl,
    mcpGatewayUrl: initial.mcpGatewayUrl,
    secrets: deps.secrets,
  });

  const recallClient: MemoryRecallClientLike = {
    recall: (req, opts) => {
      const { callerScopeId, ...rest } = req;
      const scope = callerScopeId?.trim() ?? '';
      let auth: { role: 'supervisor' } | { role: 'work'; workSlug: string };
      if (scope === 'main' || scope === 'supervisor') {
        auth = { role: 'supervisor' };
      } else if (scope.startsWith('ws:') && scope.length > 3 && scope !== 'ws:discovery') {
        auth = { role: 'work', workSlug: scope.slice(3) };
      } else {
        throw new Error(`Forbidden: unsupported callerScopeId for memory recall (${scope || 'empty'})`);
      }
      return client.recall(rest, auth, opts);
    },
  };
  const recallBridge = new MemoryRecallBridge({
    client: recallClient,
    getSettings: resolveSettings,
  });

  const constraintGuard = new MemoryConstraintGuard({
    fetchActive: client.listActiveConstraints ? () => client.listActiveConstraints!({ role: 'sync' }) : undefined,
  });

  const syncWorker = new MemorySyncWorker({
    outbox: deps.outbox,
    client,
    artifacts: deps.artifacts,
    sourceId: initial.sourceId,
    isEnabled,
    onConstraintsSynced: (list, seq) => constraintGuard.update(list, seq),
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
    syncWorker,
    recallBridge,
    constraintGuard,
    syncNow: async () => (
      isEnabled()
        ? syncWorker.tick()
        : { enabled: false, drain: { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 }, poll: null }
    ),
    getOutboxStats: () => deps.outbox.getStats(),
    dispose: () => syncWorker.stop(),
  };
}
