import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { exportTombstoneCheckpoint } from './archive-helpers.js';
import { AuthStore } from './auth-store.js';
import { resolveCognitionEgressPolicy } from './cognition-keys.js';
import { OpenAICompatibleCognitionExtractor } from './cognition-llm.js';
import { consolidateOwnerMemory, listDigests } from './cognition-synthesis.js';
import type { CognitionMode, DigestCategory } from './cognition-types.js';
import type { EngineEgressPolicy } from './egress-policy.js';
import { type MemoryExtractorAdapter, RuleBasedMemoryExtractor } from './extractor.js';
import { MemoryJobWorker } from './job-worker.js';
import { MemoryQueryEngine } from './query.js';
import { createMemoryHttpServer } from './server.js';
import { HindsightHttpAdapter, type SidecarEngineAdapter } from './sidecar.js';
import { MemoryCoreStore } from './store.js';
import { MemoryError, type Sensitivity } from './types.js';

export interface MemoryDaemonOptions {
  dataDir: string;
  port?: number;
  tokensFile?: string;
  tombstoneBackupPath?: string;
  sidecar?: SidecarEngineAdapter;
  sidecarUrl?: string;
  sidecarApiKey?: string;
  sidecarTimeoutMs?: number;
  sidecarEgressPolicy?: EngineEgressPolicy;
  extractor?: MemoryExtractorAdapter;
  cognitionUrl?: string;
  cognitionModel?: string;
  cognitionApiKey?: string;
  cognitionMode?: CognitionMode;
  cognitionTimeoutMs?: number;
  cognitionEgressPolicy?: EngineEgressPolicy;
  cognitionAllowedSensitivities?: Sensitivity[];
  disableAutoExtract?: boolean;
  pollIntervalMs?: number;
  registerSignalHandlers?: boolean;
}

export interface MemoryDaemon {
  readonly dataDir: string;
  readonly leasePath: string;
  readonly tombstoneBackupPath: string;
  readonly port: number;
  readonly url: string;
  readonly store: MemoryCoreStore;
  readonly authStore: AuthStore;
  readonly query: MemoryQueryEngine;
  readonly worker: MemoryJobWorker;
  readonly server: http.Server;
  backupTombstones(): number;
  stop(): Promise<void>;
}

function acquireExclusiveLease(leasePath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(leasePath), { recursive: true });
  const leaseDb = new DatabaseSync(leasePath);
  try {
    leaseDb.exec('PRAGMA busy_timeout = 0;');
    leaseDb.exec('BEGIN EXCLUSIVE;');
    leaseDb.exec('CREATE TABLE IF NOT EXISTS lease_holder (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL, acquired_at TEXT NOT NULL);');
    leaseDb.prepare('INSERT OR REPLACE INTO lease_holder (id, pid, acquired_at) VALUES (1, ?, ?)')
      .run(process.pid, new Date().toISOString());
    return leaseDb;
  } catch (err) {
    try { leaseDb.close(); } catch {}
    const msg = err instanceof Error ? err.message : String(err);
    throw new MemoryError('LEASE_HELD', `Exclusive lease unavailable at ${leasePath}: ${msg}`, 409);
  }
}

function writeTombstoneBackupAtomic(store: MemoryCoreStore, backupPath: string): number {
  const rows = store.db.prepare(
    'SELECT owner_id, key_hash, target_kind, target_id, operation_id, recorded_at FROM tombstones ORDER BY recorded_at ASC'
  ).all();
  const content = rows.length ? rows.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
  const resolved = path.resolve(backupPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(tmp, resolved);
  return rows.length;
}

export async function startMemoryDaemon(opts: MemoryDaemonOptions): Promise<MemoryDaemon> {
  const dataDir = path.resolve(opts.dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  const leasePath = path.join(dataDir, 'memory.db.lease');
  const tombstoneBackupPath = path.resolve(opts.tombstoneBackupPath ?? path.join(dataDir, 'tombstones.external.jsonl'));
  const leaseDb = acquireExclusiveLease(leasePath);

  let store: MemoryCoreStore | null = null;
  let worker: MemoryJobWorker | null = null;
  let server: http.Server | null = null;
  let stopped = false;

  const cleanupOnError = async () => {
    try { if (worker) await worker.stop(); } catch {}
    try { if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve())); } catch {}
    try { store?.close(); } catch {}
    try { leaseDb.exec('ROLLBACK;'); } catch {}
    try { leaseDb.close(); } catch {}
  };

  try {
    store = new MemoryCoreStore(dataDir);
    const authStore = new AuthStore(opts.tokensFile ?? path.join(dataDir, 'tokens.json'));
    const query = new MemoryQueryEngine(store);
    const sidecar = opts.sidecar ?? (opts.sidecarUrl
      ? new HindsightHttpAdapter({
          baseUrl: opts.sidecarUrl,
          apiKey: opts.sidecarApiKey,
          timeoutMs: opts.sidecarTimeoutMs,
          egressPolicy: opts.sidecarEgressPolicy,
        })
      : undefined);

    const extractor = opts.disableAutoExtract ? undefined : (opts.extractor ?? new RuleBasedMemoryExtractor());
    const cogMode = opts.cognitionMode ?? 'shadow';
    const cognitionEgressPolicy = (!opts.disableAutoExtract && opts.cognitionUrl && opts.cognitionModel && cogMode !== 'rule_only')
      ? resolveCognitionEgressPolicy(opts.cognitionUrl, opts.cognitionEgressPolicy, opts.cognitionAllowedSensitivities)
      : undefined;
    const cognition = cognitionEgressPolicy
      ? {
          extractor: new OpenAICompatibleCognitionExtractor({
            baseUrl: opts.cognitionUrl!,
            model: opts.cognitionModel!,
            apiKey: opts.cognitionApiKey,
            timeoutMs: opts.cognitionTimeoutMs,
          }),
          mode: cogMode,
          egressPolicy: cognitionEgressPolicy,
        }
      : undefined;
    const cognitionStatus = {
      configured: Boolean(cognition),
      mode: cognition ? cogMode : ('rule_only' as CognitionMode),
      ...(cognition ? {
        model: opts.cognitionModel!,
        trustZone: cognitionEgressPolicy!.trustZone,
        allowedSensitivities: [...cognitionEgressPolicy!.allowedSensitivities],
      } : {}),
    };
    worker = new MemoryJobWorker({
      store,
      sidecar,
      extractor,
      cognition,
      pollIntervalMs: opts.pollIntervalMs,
    });

    const backupTombstones = (): number => {
      const count = writeTombstoneBackupAtomic(store!, tombstoneBackupPath);
      exportTombstoneCheckpoint(store!, `${tombstoneBackupPath}.checkpoint.json`);
      return count;
    };
    const validCategories = new Set<DigestCategory>(['viewpoint_evolution', 'decision_ledger', 'project_evolution', 'long_term_goals']);
    server = createMemoryHttpServer({
      store,
      query,
      authStore,
      sidecar,
      worker,
      cognitionStatus,
      onForget: () => { backupTombstones(); },
      onConsolidate: (ownerId) => consolidateOwnerMemory(store!, ownerId),
      onListDigests: (ownerId, category) => {
        if (category && !validCategories.has(category as DigestCategory)) {
          throw new MemoryError('INVALID_PARAM', `Invalid digest category: ${category}`, 400);
        }
        return listDigests(store!, ownerId, category as DigestCategory | undefined);
      },
    });

    const targetPort = opts.port ?? 3195;
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(targetPort, '127.0.0.1', () => {
        server!.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    const port = addr.port;
    const url = `http://127.0.0.1:${port}`;
    worker.start();

    let sigIntHandler: (() => void) | null = null;
    let sigTermHandler: (() => void) | null = null;

    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      if (sigIntHandler) process.off('SIGINT', sigIntHandler);
      if (sigTermHandler) process.off('SIGTERM', sigTermHandler);
      await worker!.stop();
      if (server!.listening) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      store!.close();
      try { leaseDb.exec('ROLLBACK;'); } catch {}
      leaseDb.close();
    };

    if (opts.registerSignalHandlers !== false) {
      sigIntHandler = () => { void stop(); };
      sigTermHandler = () => { void stop(); };
      process.on('SIGINT', sigIntHandler);
      process.on('SIGTERM', sigTermHandler);
    }

    return {
      dataDir,
      leasePath,
      tombstoneBackupPath,
      port,
      url,
      store,
      authStore,
      query,
      worker,
      server,
      backupTombstones,
      stop,
    };
  } catch (err) {
    await cleanupOnError();
    throw err;
  }
}
