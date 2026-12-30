import type { DatabaseSync } from 'node:sqlite';
import { applyDiscoveryV14Migration, MIGRATION_V13_DISCOVERY_SQL } from './sqlite-discovery-schema.js';
import { MIGRATION_V8_INDEXES_SQL, MIGRATION_V8_TABLES_SQL } from './sqlite-monitoring-schema.js';
import { SCHEMA_SQL, storedTaskScope } from './sqlite-schema.js';
import { applyP0V15Migration } from './sqlite-v15-schema.js';
import { applyDiscoveryV16Migration } from './sqlite-v16-schema.js';
import { applyReliabilityV17Migration } from './sqlite-v17-schema.js';
import { applyMissionV18Migration, applyMissionV19Migration } from './sqlite-v18-schema.js';
import { applyMemoryV20Migration } from './sqlite-v20-schema.js';
import { applyMemoryV22Migration } from './sqlite-v22-schema.js';
import { applyMemoryV23Migration } from './sqlite-v23-schema.js';
import { applyMemoryV24Migration, applyMemoryV25Migration } from './sqlite-v24-schema.js';
import { applyReliabilityV26Migration } from './sqlite-v26-schema.js'; import { applyMailMandateMigration } from './sqlite-v27-schema.js';
import { applyExactMailConstraintMigration } from './sqlite-v28-schema.js'; import { applyExactPolicyConstraintMigration } from './sqlite-v29-schema.js';
import { applyPlanAcceptanceCriteriaMigration } from './sqlite-v30-schema.js'; import { applyWorkerProfilesMigration } from './sqlite-v31-schema.js';
import { applyTrustedExternalActionDedupMigration } from './sqlite-v32-schema.js';
import { applyTaskLifecycleV33Migration } from './sqlite-v33-schema.js';
import { applyDurableApprovalsV34Migration } from './sqlite-v34-schema.js';
import { applyWorkstreamConvergenceV35Migration } from './sqlite-v35-schema.js';
import { applyCsdnMandatesV36Migration } from './sqlite-v36-schema.js';
interface MigrationContext {
  projectSlug: (name: string) => string;
  readArtifact?: (path: string) => string | null;
}
interface SqliteMigration {
  version: number;
  name: string;
  apply: (db: DatabaseSync, context: MigrationContext) => void;
}
const MIGRATIONS: SqliteMigration[] = [
  { version: 1, name: 'initial_schema', apply: (db) => { db.exec(SCHEMA_SQL); } },
  {
    version: 2,
    name: 'scoped_chat_context_and_trigram_fts',
    apply: (db) => {
      const cols = db.prepare('PRAGMA table_info(messages);').all() as Array<Record<string, unknown>>;
      if (!cols.some((c) => String(c.name) === 'scope_id')) {
        db.exec("ALTER TABLE messages ADD COLUMN scope_id TEXT NOT NULL DEFAULT 'main';");
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_messages_scope_created ON messages(scope_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS scope_contexts (
          scope_id TEXT PRIMARY KEY, summary_text TEXT NOT NULL DEFAULT '',
          summary_up_to_msg_id TEXT, window_start_at TEXT, updated_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          message_id UNINDEXED, scope_id UNINDEXED, content, tokenize = 'trigram'
        );
        INSERT INTO messages_fts(message_id, scope_id, content)
        SELECT id, scope_id, content FROM messages WHERE id NOT IN (SELECT message_id FROM messages_fts);
      `);
    },
  },
  {
    version: 3,
    name: 'scoped_tasks_delivery_and_verified_commit',
    apply: (db, { projectSlug, readArtifact }) => {
      db.exec(SCHEMA_SQL);
      db.exec(`
        ALTER TABLE tasks ADD COLUMN scope_id TEXT NOT NULL DEFAULT 'main';
        ALTER TABLE tasks ADD COLUMN effect_started INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE evolution_runs ADD COLUMN verified_commit TEXT;
        DROP INDEX IF EXISTS idx_tasks_active_idem;
        CREATE UNIQUE INDEX idx_tasks_active_idem ON tasks(scope_id, idempotency_key)
          WHERE status IN ('queued', 'running', 'waiting_approval', 'needs_human_check', 'done');
        CREATE TABLE pending_task_deliveries (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, raw_output TEXT
        );
        CREATE TABLE archived_task_keys (
          scope_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, month TEXT NOT NULL, task_id TEXT NOT NULL,
          PRIMARY KEY(scope_id, idempotency_key)
        );
        CREATE TABLE indexed_archives (month TEXT PRIMARY KEY);
        DELETE FROM messages_fts;
        INSERT INTO messages_fts(rowid, message_id, scope_id, content) SELECT rowid,id,scope_id,content FROM messages;
      `);
      if (readArtifact) {
        const update = db.prepare('UPDATE messages_fts SET content = ? WHERE rowid = ?');
        for (const row of db.prepare('SELECT rowid,artifact_path FROM messages WHERE artifact_path IS NOT NULL').iterate()) {
          const full = readArtifact(String(row.artifact_path));
          if (full) update.run(full, row.rowid);
        }
      }
      const setScope = db.prepare('UPDATE tasks SET scope_id = ? WHERE id = ?');
      const link = db.prepare('INSERT OR IGNORE INTO workstream_runs VALUES (?, ?, ?)');
      const clear = db.prepare('DELETE FROM workstream_runs WHERE task_id = ?');
    const rows = db.prepare(`SELECT id, created_at, CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json,'$.project') END AS project,
        (SELECT workstream_slug FROM workstream_runs WHERE task_id = tasks.id ORDER BY created_at, rowid LIMIT 1) AS slug FROM tasks`);
      for (const row of rows.all()) {
        const scope = storedTaskScope(projectSlug, row.project, row.slug);
        if (scope === 'main') continue;
        setScope.run(scope, row.id);
        clear.run(row.id);
        link.run(scope.slice(3), row.id, row.created_at);
      }
      db.exec(`DELETE FROM workstream_runs WHERE rowid NOT IN (SELECT MIN(rowid) FROM workstream_runs GROUP BY task_id);
        CREATE UNIQUE INDEX idx_single_workstream ON workstream_runs(task_id);`);
    },
  },
  {
    version: 4,
    name: 'workstream_scheduling',
    apply(db) {
      db.exec(`
        CREATE INDEX idx_tasks_scope_updated ON tasks(scope_id, updated_at DESC);
        CREATE TABLE workstream_circuits (
          slug TEXT PRIMARY KEY, task_id TEXT NOT NULL, reason TEXT NOT NULL
        );
        CREATE TABLE workstream_actions (
          slug TEXT NOT NULL, action_key TEXT NOT NULL, source TEXT NOT NULL,
          due_at INTEGER NOT NULL, payload_json TEXT, PRIMARY KEY(slug, action_key)
        );
        CREATE INDEX idx_workstream_pending ON workstream_actions(due_at) WHERE payload_json IS NOT NULL;
      `);
    },
  },
  {
    version: 5,
    name: 'external_actions_ledger',
    apply(db) {
      db.exec(`
        CREATE TABLE external_actions (
          id TEXT PRIMARY KEY, task_id TEXT, scope_id TEXT NOT NULL DEFAULT 'main',
          platform TEXT NOT NULL, account TEXT NOT NULL, action_type TEXT NOT NULL,
          content_hash TEXT NOT NULL, title TEXT, target_hint TEXT, status TEXT NOT NULL,
          external_id TEXT, external_url TEXT, note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX idx_external_actions_active
          ON external_actions(platform, account, action_type, content_hash)
          WHERE status IN ('reserved', 'uncertain', 'confirmed');
        CREATE INDEX idx_external_actions_task ON external_actions(task_id, status);
        CREATE INDEX idx_external_actions_recent ON external_actions(platform, updated_at DESC);
      `);
    },
  },
  {
    version: 6,
    name: 'workstream_receipts_and_notifications',
    apply(db) {
      db.exec(`
        ALTER TABLE workstreams ADD COLUMN browser_profile TEXT;
        ALTER TABLE scope_contexts ADD COLUMN constraints_json TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE workstream_runs ADD COLUMN applied INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE notice_deliveries (
          id TEXT PRIMARY KEY, item_json TEXT NOT NULL, due_at INTEGER NOT NULL
        );
        CREATE INDEX idx_notice_due ON notice_deliveries(due_at);
      `);
    },
  },
  {
    version: 7,
    name: 'structured_lesson_governance',
    apply(db) {
      db.exec(`
        ALTER TABLE lessons ADD COLUMN kind TEXT NOT NULL DEFAULT 'playbook';
        ALTER TABLE lessons ADD COLUMN status TEXT NOT NULL DEFAULT 'verified';
        ALTER TABLE lessons ADD COLUMN niche TEXT NOT NULL DEFAULT 'default';
        ALTER TABLE lessons ADD COLUMN avoid_when TEXT;
        ALTER TABLE lessons ADD COLUMN trials INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE lessons ADD COLUMN wins INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE lessons ADD COLUMN fails INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE lessons ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE lessons ADD COLUMN last_outcome_at TEXT;
      `);
    },
  },
  {
    version: 8,
    name: 'event_driven_workstream_monitoring',
    apply(db) {
      db.exec(MIGRATION_V8_TABLES_SQL);
      const actCols = db.prepare('PRAGMA table_info(workstream_actions);').all() as Array<Record<string, unknown>>;
      if (!actCols.some((c) => String(c.name) === 'priority')) {
        db.exec('ALTER TABLE workstream_actions ADD COLUMN priority INTEGER NOT NULL DEFAULT 2;');
      }
      const extCols = db.prepare('PRAGMA table_info(external_actions);').all() as Array<Record<string, unknown>>;
      if (!extCols.some((c) => String(c.name) === 'target_key')) {
        db.exec('ALTER TABLE external_actions ADD COLUMN target_key TEXT;');
      }
      db.exec(MIGRATION_V8_INDEXES_SQL);
    },
  },
  {
    version: 9,
    name: 'task_human_check_reason',
    apply(db) {
      const cols = db.prepare('PRAGMA table_info(tasks);').all() as Array<Record<string, unknown>>;
      if (!cols.some((c) => String(c.name) === 'human_check_reason')) {
        db.exec('ALTER TABLE tasks ADD COLUMN human_check_reason TEXT;');
      }
    },
  },
  {
    version: 10,
    name: 'harness_run_seq_and_feedback_dedupe',
    apply(db) {
      const wsCols = db.prepare('PRAGMA table_info(workstreams);').all() as Array<Record<string, unknown>>;
      if (!wsCols.some((c) => String(c.name) === 'run_seq')) {
        db.exec('ALTER TABLE workstreams ADD COLUMN run_seq INTEGER NOT NULL DEFAULT 0;');
        db.exec(`
          UPDATE workstreams SET run_seq = COALESCE((
            SELECT COUNT(*) FROM workstream_runs wr
            JOIN tasks t ON t.id = wr.task_id
            WHERE lower(wr.workstream_slug) = lower(workstreams.slug)
              AND t.kind = 'workstream-step'
          ), 0);
        `);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS lesson_feedback_events (
          lesson_id TEXT NOT NULL,
          source_task_id TEXT NOT NULL,
          outcome TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (lesson_id, source_task_id)
        );
      `);
    },
  },
  {
    version: 11,
    name: 'usage_ledger_connection_id',
    apply(db) {
      const cols = db.prepare('PRAGMA table_info(usage_ledger);').all() as Array<Record<string, unknown>>;
      if (!cols.some((c) => String(c.name) === 'connection_id')) {
        db.exec('ALTER TABLE usage_ledger ADD COLUMN connection_id TEXT;');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_usage_connection ON usage_ledger(connection_id, created_at DESC);');
    },
  },
  {
    version: 12,
    name: 'event_inbox_per_target_unique',
    apply(db) {
      db.exec('DROP INDEX IF EXISTS idx_event_inbox_raw;');
      db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_event_inbox_raw
          ON event_inbox(source, source_account, raw_event_id, COALESCE(target_slug, ''));
      `);
    },
  },
  { version: 13, name: 'discovery_library_v1', apply(db) { db.exec(MIGRATION_V13_DISCOVERY_SQL); } },
  { version: 14, name: 'discovery_creation_preview_v1', apply(db) { applyDiscoveryV14Migration(db); } },
  { version: 15, name: 'p0_control_verification_delivery', apply(db) { applyP0V15Migration(db); } },
  { version: 16, name: 'discovery_reliability_v2', apply(db) { applyDiscoveryV16Migration(db); } },
  { version: 17, name: 'reliability_hardening_v17', apply(db) { applyReliabilityV17Migration(db); } },
  { version: 18, name: 'company_missions_and_temp_workers', apply(db) { applyMissionV18Migration(db); } },
  { version: 19, name: 'temp_role_history_unique_dedupe', apply(db) { applyMissionV19Migration(db); } },
  { version: 20, name: 'memory_service_outbox_and_provenance', apply(db) { applyMemoryV20Migration(db); } },
  { version: 21, name: 'drop_legacy_memory_fts_and_docs', apply(db) { db.exec('DROP TABLE IF EXISTS memory_fts; DROP TABLE IF EXISTS memory_docs;'); } },
  { version: 22, name: 'memory_lineage_sensitivity_and_local_constraints', apply(db) { applyMemoryV22Migration(db); } },
  { version: 23, name: 'memory_reconcile_state_and_acked_tracking', apply(db) { applyMemoryV23Migration(db); } },
  { version: 24, name: 'task_execution_lineage', apply(db) { applyMemoryV24Migration(db); } },
  { version: 25, name: 'memory_reconcile_check_pending', apply(db) { applyMemoryV25Migration(db); } },
  { version: 26, name: 'task_verifications_reliability_v26', apply(db) { applyReliabilityV26Migration(db); } },
  { version: 27, name: 'mail_mandate_and_task_grants', apply: applyMailMandateMigration },
  { version: 28, name: 'exact_mail_execution_constraint_target', apply: applyExactMailConstraintMigration }, { version: 29, name: 'exact_policy_constraint_target', apply: applyExactPolicyConstraintMigration }, { version: 30, name: 'plan_acceptance_criteria', apply: applyPlanAcceptanceCriteriaMigration }, { version: 31, name: 'worker_profiles_and_history', apply: applyWorkerProfilesMigration },
  { version: 32, name: 'trusted_external_action_dedup', apply: applyTrustedExternalActionDedupMigration },
  { version: 33, name: 'task_state_machine_and_attempts', apply: applyTaskLifecycleV33Migration },
  { version: 34, name: 'durable_approvals_and_admission', apply: applyDurableApprovalsV34Migration },
  { version: 35, name: 'workstream_state_convergence', apply: applyWorkstreamConvergenceV35Migration },
  { version: 36, name: 'csdn_mandates_and_action_intent', apply: applyCsdnMandatesV36Migration },
];
export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;
export function getSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version;').get() as Record<string, unknown> | undefined;
  return row ? Number(Object.values(row)[0] ?? 0) : 0;
}

export function runSqliteMigrations(db: DatabaseSync, context: MigrationContext = { projectSlug: String }, maxVersion = LATEST_SCHEMA_VERSION): number {
  let current = getSchemaVersion(db);
  if (current > LATEST_SCHEMA_VERSION) throw new Error(`Unsupported SQLite schema version ${current}`);
  for (const m of MIGRATIONS) {
    if (m.version <= current || m.version > maxVersion) continue;
    db.exec('BEGIN IMMEDIATE;');
    try {
      m.apply(db, context);
      db.exec(`PRAGMA user_version = ${m.version};`);
      db.exec('COMMIT;');
      current = m.version;
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }
  return current;
}
