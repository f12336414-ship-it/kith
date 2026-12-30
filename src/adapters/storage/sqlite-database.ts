import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalRepo, ArchivePort, ArtifactStorePort, DiscoveryRepo, EvolutionRepo, EventInboxRepo, EventSubscriptionRepo,
  ExternalActionRepo, MaintenancePort, MemoryIndexRepo, MessageRepo, MissionRepo, MonitorPlanRepo, ProactiveRepo,
  ResourceLockRepo, SchedulerControlRepo, TaskRepo, TaskVerificationRepo, UsageRepo, WorkstreamRepo, WorkstreamScheduleRepo,
} from '../../contracts/ports.js';
import type { LocalExecutionConstraintRepo, MemoryOutboxRepo } from '../../contracts/memory-service-ports.js';
import { SqliteArchive } from './sqlite-archive.js';
import { SqliteActionStore } from './sqlite-action-store.js';
import { SqliteArtifactStore, readDbStats } from './sqlite-artifacts.js';
import { rewriteInlineImageLinks } from './inline-media.js';
import { SqliteChatStore } from './sqlite-chat-store.js';
import { SqliteDiscoveryStore } from './sqlite-discovery-store.js';
import { SqliteEventStore } from './sqlite-event-store.js';
import { SqliteEvolutionStore } from './sqlite-evolution-store.js';
import { SqliteMemoryStore } from './sqlite-memory-store.js';
import { SqliteMailMandates } from './sqlite-mail-mandates.js';
import type { MailMandateStore } from '../../contracts/mail-mandates.js';
import { SqliteCsdnMandates } from './sqlite-csdn-mandates.js';
import type { CsdnMandateStore } from '../../contracts/csdn-mandates.js';
import { SqliteMemoryOutbox } from './sqlite-memory-outbox.js';
import { SqliteLocalConstraints } from './sqlite-local-constraints.js';
import { SqliteMonitorStore } from './sqlite-monitor-store.js';
import { getSchemaVersion, runSqliteMigrations } from './sqlite-migrations.js';
import { SqliteProactiveStore } from './sqlite-proactive-store.js';
import { SqliteRuntimeStore } from './sqlite-runtime-store.js';
import { SqliteSchedulerControlStore } from './sqlite-scheduler-control.js';
import { SqliteWorkerStore } from './sqlite-worker-store.js';
import type { WorkerRepo } from '../../contracts/worker-types.js';
import { SqliteTaskTimelineStore } from './sqlite-task-timeline.js';
import { SqliteTaskStore } from './sqlite-task-store.js';
import { SqliteVerificationStore } from './sqlite-verification-store.js';
import { SqlitePermissionJournal } from './sqlite-permission-journal.js';
import { SqliteUsageStore } from './sqlite-usage-store.js';
import { SqliteWorkstreamSchedule } from './sqlite-workstream-schedule.js';
import { SqliteWorkstreamStore } from './sqlite-workstream-store.js';
import { SqliteMissionStore } from './sqlite-mission-store.js';

export interface SqliteStorageBundle {
  messages: MessageRepo;
  tasks: TaskRepo;
  taskTimeline: SqliteTaskTimelineStore;
  workers: WorkerRepo;
  memory: MemoryIndexRepo;
  usage: UsageRepo;
  approvals: ApprovalRepo;
  journal: SqlitePermissionJournal;
  actions: ExternalActionRepo;
  mailMandates: MailMandateStore;
  csdnMandates: CsdnMandateStore;
  verifications: TaskVerificationRepo;
  locks: ResourceLockRepo;
  proactive: ProactiveRepo;
  evolution: EvolutionRepo;
  workstreams: WorkstreamRepo;
  schedule: WorkstreamScheduleRepo;
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  discovery: DiscoveryRepo;
  missions: MissionRepo;
  outbox: MemoryOutboxRepo;
  localConstraints: LocalExecutionConstraintRepo;
  artifacts: ArtifactStorePort;
  archive: ArchivePort;
  maintenance: MaintenancePort;
  schedulerControl: SchedulerControlRepo;
  getPragma(name: string): unknown;
  getSchemaVersion(): number;
  close(): void;
}

// SQLite releases this exclusive lock on process exit even after an unclean shutdown.
export function acquireWorkspaceLease(workspace: string): () => void {
  fs.mkdirSync(workspace, { recursive: true });
  const lease = new DatabaseSync(path.join(workspace, 'kith.db.lease'));
  try {
    lease.exec('BEGIN EXCLUSIVE');
    return () => lease.close();
  } catch {
    lease.close();
    throw Object.assign(new Error('Workspace already in use'), { code: 'EBUSY' });
  }
}

export function createSqliteStorage(dbPath: string, workspaceDir: string,
  { sanitize: suppliedSanitize, projectSlug = String }: { sanitize?: (text: string) => string; projectSlug?: (name: string) => string } = {}
): SqliteStorageBundle {
  const sanitize = suppliedSanitize ?? String;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const artifactsDir = path.join(workspaceDir, 'artifacts');
  const artifacts = new SqliteArtifactStore(dbPath, artifactsDir);

  const db = new DatabaseSync(dbPath);
  let journal: SqlitePermissionJournal;
  let archive: SqliteArchive;
  try {
    if (!db.prepare("SELECT 1 FROM pragma_module_list WHERE name = 'fts5'").get()) {
      throw new Error('SQLite FTS5 is required. Use an official Node.js 22.16+ LTS or Node.js 24+ build.');
    }
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    runSqliteMigrations(db, {
      projectSlug,
      readArtifact(rel) {
        const full = artifacts.readArtifact(rel);
        return full ? sanitize(full) : null;
      },
    });
    archive = new SqliteArchive(db, workspaceDir, projectSlug);
    journal = new SqlitePermissionJournal(dbPath === ':memory:' ? dbPath : dbPath + '.permissions');
  } catch (error) {
    db.close();
    throw error;
  }
  const runtimeStore = new SqliteRuntimeStore(db);
  const maintenance: MaintenancePort = {
    runMaintenance() {
      const prunedSystemTasks = pruneOldSystemSandboxTasks(db, 24);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      db.exec('PRAGMA incremental_vacuum(200);');
      db.exec('PRAGMA optimize;');
      try {
        db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize');");
      } catch {}
      return { checkpointed: true, vacuumed: true, optimized: true, prunedSystemTasks };
    },
    offloadArtifact: (id, filename, content) => artifacts.offloadArtifact(id, filename, content),
    offloadArtifactBinary: (id, filename, data) => artifacts.offloadArtifactBinary(id, filename, data),
    rewriteInlineImages: (text, ownerId) => rewriteInlineImageLinks(text, { workspaceDir, artifacts, ownerId }),
    readArtifact: (relPath) => artifacts.readArtifact(relPath),
    getDbStats: () => readDbStats(db, dbPath),
  };

  const monitorStore = new SqliteMonitorStore(db);
  const eventStore = new SqliteEventStore(db);
  const tasks=new SqliteTaskStore(db,(scope,key)=>archive.findCompleted(scope,key),workspaceDir);
  return {
    messages: new SqliteChatStore(db, workspaceDir),
    workers: new SqliteWorkerStore(db),
    tasks, taskTimeline:new SqliteTaskTimelineStore(db,tasks,journal),
    memory: new SqliteMemoryStore(db),
    outbox: new SqliteMemoryOutbox(db, workspaceDir),
    localConstraints: new SqliteLocalConstraints(db),
    usage: new SqliteUsageStore(db),
    approvals: runtimeStore, journal,
    actions: new SqliteActionStore(db), mailMandates: new SqliteMailMandates(db, undefined, suppliedSanitize), csdnMandates: new SqliteCsdnMandates(db, undefined, suppliedSanitize),
    verifications: new SqliteVerificationStore(db),
    locks: runtimeStore,
    proactive: new SqliteProactiveStore(db),
    evolution: new SqliteEvolutionStore(db),
    workstreams: new SqliteWorkstreamStore(db),
    schedule: new SqliteWorkstreamSchedule(db),
    monitors: monitorStore,
    subscriptions: monitorStore,
    events: eventStore,
    discovery: new SqliteDiscoveryStore(db),
    missions: new SqliteMissionStore(db, workspaceDir),
    artifacts,
    archive,
    maintenance,
    schedulerControl: new SqliteSchedulerControlStore(db),
    getPragma(name: string) {
      if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error(`Invalid PRAGMA name: ${name}`);
      const row = db.prepare(`PRAGMA ${name};`).get() as Record<string, unknown> | undefined;
      return row ? Object.values(row)[0] : undefined;
    },
    getSchemaVersion: () => getSchemaVersion(db),
    close() {
      try { journal.close(); } finally { db.close(); }
    },
  };
}

function pruneOldSystemSandboxTasks(db: DatabaseSync, retentionHours = 24): number {
  const cutoffIso = new Date(Date.now() - retentionHours * 3600_000).toISOString();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const ids = db.prepare(
      `SELECT id FROM tasks
       WHERE kind = 'system-sandbox' AND status IN ('done', 'cancelled') AND updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM approvals WHERE task_id = tasks.id)
         AND NOT EXISTS (SELECT 1 FROM external_actions WHERE task_id = tasks.id)
         AND NOT EXISTS (SELECT 1 FROM event_inbox WHERE task_id = tasks.id)
         AND NOT EXISTS (SELECT 1 FROM pending_task_deliveries WHERE task_id = tasks.id)
         AND NOT EXISTS (SELECT 1 FROM workstream_circuits WHERE task_id = tasks.id)
       LIMIT 2000`
    ).all(cutoffIso) as Array<{ id: string }>;
    let deleted = 0;
    if (ids.length > 0) {
      const delRun = db.prepare('DELETE FROM workstream_runs WHERE task_id = ?');
      const delAttempt = db.prepare('DELETE FROM worker_runs WHERE task_id = ?');
      const delTask = db.prepare('DELETE FROM tasks WHERE id = ?');
      for (const { id } of ids) {
        delRun.run(id);
        delAttempt.run(id);
        deleted += Number(delTask.run(id).changes);
      }
    }
    db.exec('COMMIT;');
    return deleted;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}
