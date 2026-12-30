import type { DatabaseSync } from 'node:sqlite';

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table});`).all() as Array<Record<string, unknown>>;
  return cols.some((c) => String(c.name) === column);
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl};`);
  }
}

export function applyP0V15Migration(db: DatabaseSync): void {
  const now = new Date().toISOString();
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduler_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      state TEXT NOT NULL DEFAULT 'running',
      stop_generation INTEGER NOT NULL DEFAULT 0,
      actor TEXT,
      reason TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  db.prepare(
    `INSERT OR IGNORE INTO scheduler_control (id, state, stop_generation, updated_at) VALUES (1, 'running', 0, ?)`
  ).run(now);

  addColumnIfMissing(db, 'tasks', 'origin_kind', 'TEXT');
  addColumnIfMissing(db, 'tasks', 'parent_task_id', 'TEXT');
  addColumnIfMissing(db, 'tasks', 'stop_generation', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'tasks', 'capability_json', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);');

  addColumnIfMissing(db, 'workstreams', 'control_revision', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'workstreams', 'body_revision', 'TEXT');

  addColumnIfMissing(db, 'monitor_plans', 'plan_revision', 'INTEGER NOT NULL DEFAULT 1');

  addColumnIfMissing(db, 'event_inbox', 'required_outcome', "TEXT NOT NULL DEFAULT 'action_confirmed'");
  addColumnIfMissing(db, 'event_inbox', 'attempt_version', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'event_inbox', 'settlement_reason', 'TEXT');

  addColumnIfMissing(db, 'external_actions', 'evidence_source', 'TEXT');
  addColumnIfMissing(db, 'external_actions', 'publish_intent_id', 'TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_external_actions_publish_intent
      ON external_actions(platform, account, action_type, publish_intent_id)
      WHERE publish_intent_id IS NOT NULL AND status IN ('reserved', 'uncertain', 'confirmed');
  `);

  addColumnIfMissing(db, 'notice_deliveries', 'dedupe_key', 'TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notice_dedupe
      ON notice_deliveries(dedupe_key)
      WHERE dedupe_key IS NOT NULL;
  `);
}
