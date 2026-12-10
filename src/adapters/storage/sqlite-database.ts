import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalRepo,
  ArchivePort,
  ArtifactStorePort,
  EvolutionRepo,
  MaintenancePort,
  MemoryIndexRepo,
  MessageRepo,
  ProactiveRepo,
  ResourceLockRepo,
  TaskRepo,
  UsageRepo,
  WorkstreamRepo,
} from '../../contracts/ports.js';
import { SqliteArchive } from './sqlite-archive.js';
import { SqliteArtifactStore, readDbStats } from './sqlite-artifacts.js';
import { SqliteChatStore } from './sqlite-chat-store.js';
import { SqliteEvolutionStore } from './sqlite-evolution-store.js';
import { SqliteMemoryStore } from './sqlite-memory-store.js';
import { getSchemaVersion, runSqliteMigrations } from './sqlite-migrations.js';
import { SqliteProactiveStore } from './sqlite-proactive-store.js';
import { SqliteRuntimeStore } from './sqlite-runtime-store.js';
import { SqliteTaskStore } from './sqlite-task-store.js';
import { SqliteUsageStore } from './sqlite-usage-store.js';
import { SqliteWorkstreamStore } from './sqlite-workstream-store.js';

export interface SqliteStorageBundle {
  messages: MessageRepo;
  tasks: TaskRepo;
  memory: MemoryIndexRepo;
  usage: UsageRepo;
  approvals: ApprovalRepo;
  locks: ResourceLockRepo;
  proactive: ProactiveRepo;
  evolution: EvolutionRepo;
  workstreams: WorkstreamRepo;
  artifacts: ArtifactStorePort;
  archive: ArchivePort;
  maintenance: MaintenancePort;
  getPragma(name: string): unknown;
  getSchemaVersion(): number;
  close(): void;
}

export function createSqliteStorage(dbPath: string, workspaceDir: string): SqliteStorageBundle {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const artifactsDir = path.join(workspaceDir, 'artifacts');
  const artifacts = new SqliteArtifactStore(dbPath, artifactsDir);

  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  runSqliteMigrations(db);

  const runtimeStore = new SqliteRuntimeStore(db);
  const maintenance: MaintenancePort = {
    runMaintenance() {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      db.exec('PRAGMA incremental_vacuum(200);');
      db.exec('PRAGMA optimize;');
      db.exec("INSERT INTO memory_fts(memory_fts) VALUES('optimize');");
      try {
        db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize');");
      } catch {}
      return { checkpointed: true, vacuumed: true, optimized: true };
    },
    offloadArtifact: (id, filename, content) => artifacts.offloadArtifact(id, filename, content),
    offloadArtifactBinary: (id, filename, data) => artifacts.offloadArtifactBinary(id, filename, data),
    readArtifact: (relPath) => artifacts.readArtifact(relPath),
    getDbStats: () => readDbStats(db, dbPath),
  };

  return {
    messages: new SqliteChatStore(db),
    tasks: new SqliteTaskStore(db),
    memory: new SqliteMemoryStore(db),
    usage: new SqliteUsageStore(db),
    approvals: runtimeStore,
    locks: runtimeStore,
    proactive: new SqliteProactiveStore(db),
    evolution: new SqliteEvolutionStore(db),
    workstreams: new SqliteWorkstreamStore(db),
    artifacts,
    archive: new SqliteArchive(db, workspaceDir),
    maintenance,
    getPragma(name: string) {
      if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error(`Invalid PRAGMA name: ${name}`);
      const row = db.prepare(`PRAGMA ${name};`).get() as Record<string, unknown> | undefined;
      return row ? Object.values(row)[0] : undefined;
    },
    getSchemaVersion: () => getSchemaVersion(db),
    close: () => db.close(),
  };
}
