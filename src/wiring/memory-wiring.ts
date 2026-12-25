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
import { MemoryRecallBridge, type MemoryRecallClientLike } from '../runtime/memory-recall-bridge.js';
import { MemorySyncWorker } from '../runtime/memory-sync-worker.js';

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
  syncNow(): Promise<unknown>;
  getOutboxStats(): MemorySyncStats;
  isLegacyCoreCutover(): boolean;
  dispose(): void;
}

export function createMemoryServiceWiring(deps: MemoryWiringDeps): MemoryServiceWiring {
  const resolveSettings = (): MemoryServiceSettings => ({
    ...DEFAULT_MEMORY_SERVICE_SETTINGS,
    ...(deps.getSettings() ?? {}),
  });
  const initial = resolveSettings();

  if (!initial.enabled) {
    return {
      enabled: false,
      client: undefined,
      syncWorker: undefined,
      recallBridge: undefined,
      syncNow: async () => ({ enabled: false }),
      getOutboxStats: () => deps.outbox.getStats(),
      isLegacyCoreCutover: () => false,
      dispose: () => {},
    };
  }

  const client = new MemoryHttpClient({
    baseUrl: initial.baseUrl,
    secrets: deps.secrets,
  });

  const recallClient: MemoryRecallClientLike = {
    recall: (req, opts) => {
      const { callerScopeId, ...rest } = req;
      const auth = callerScopeId && callerScopeId.startsWith('ws:') && callerScopeId.length > 3
        ? { role: 'work' as const, workSlug: callerScopeId.slice(3) }
        : { role: 'supervisor' as const };
      return client.recall(rest, auth, opts);
    },
  };
  const recallBridge = new MemoryRecallBridge({
    client: recallClient,
    getSettings: resolveSettings,
  });

  const syncWorker = new MemorySyncWorker({
    outbox: deps.outbox,
    client,
    artifacts: deps.artifacts,
    sourceId: initial.sourceId,
    onRemoteChange: async (changes, committedSeq) => {
      recallBridge.clearAll();
      await deps.onRemoteChange?.(changes, committedSeq);
    },
    onError: deps.onError,
  });

  if (deps.startWorker !== false) {
    syncWorker.start();
  }

  return {
    enabled: true,
    client,
    syncWorker,
    recallBridge,
    syncNow: () => syncWorker.tick(),
    getOutboxStats: () => deps.outbox.getStats(),
    isLegacyCoreCutover: () => Boolean(resolveSettings().cutoverLegacyCore),
    dispose: () => syncWorker.stop(),
  };
}
