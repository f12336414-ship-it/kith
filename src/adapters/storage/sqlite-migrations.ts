import type { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from './sqlite-schema.js';

interface SqliteMigration {
  version: number;
  name: string;
  apply: (db: DatabaseSync) => void;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table});`).all() as Array<Record<string, unknown>>;
  return rows.some((r) => String(r.name) === column);
}

const MIGRATIONS: SqliteMigration[] = [
  {
    version: 1,
    name: 'initial_core_tables',
    apply: (db) => {
      db.exec(SCHEMA_SQL);
    },
  },
  {
    version: 2,
    name: 'evolution_runs_diff_summary',
    apply: (db) => {
      if (!hasColumn(db, 'evolution_runs', 'diff_summary')) {
        db.exec('ALTER TABLE evolution_runs ADD COLUMN diff_summary TEXT;');
      }
    },
  },
  {
    version: 3,
    name: 'workstreams_and_runs_tables',
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS workstreams (
          slug TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          autonomy TEXT NOT NULL DEFAULT 'full',
          wait_for TEXT,
          wait_reason TEXT,
          monitor TEXT,
          monitor_interval_sec INTEGER NOT NULL DEFAULT 300,
          monitor_network INTEGER NOT NULL DEFAULT 0,
          max_turns_per_burst INTEGER NOT NULL DEFAULT 8,
          platforms_json TEXT NOT NULL DEFAULT '[]',
          cadence TEXT NOT NULL DEFAULT '',
          artifact_dir TEXT,
          skill_ids_json TEXT NOT NULL DEFAULT '[]',
          keywords_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workstream_runs (
          workstream_slug TEXT NOT NULL,
          task_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (workstream_slug, task_id)
        );
        CREATE INDEX IF NOT EXISTS idx_workstream_runs_slug
          ON workstream_runs(workstream_slug, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_workstream_runs_task
          ON workstream_runs(task_id);
      `);
    },
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export function getSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version;').get() as Record<string, unknown> | undefined;
  return row ? Number(Object.values(row)[0] ?? 0) : 0;
}

export function runSqliteMigrations(db: DatabaseSync): number {
  let current = getSchemaVersion(db);
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.exec('BEGIN IMMEDIATE;');
    try {
      m.apply(db);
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
