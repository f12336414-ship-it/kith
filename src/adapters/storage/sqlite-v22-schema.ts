import type { DatabaseSync } from 'node:sqlite';

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table});`).all() as Array<Record<string, unknown>>;
  return cols.some((c) => String(c.name) === column);
}

export function applyMemoryV22Migration(db: DatabaseSync): void {
  if (!hasColumn(db, 'memory_outbox', 'sensitivity')) {
    db.exec("ALTER TABLE memory_outbox ADD COLUMN sensitivity TEXT NOT NULL DEFAULT 'private';");
  }
  if (!hasColumn(db, 'memory_sync_state', 'dataset_id')) {
    db.exec('ALTER TABLE memory_sync_state ADD COLUMN dataset_id TEXT;');
  }
  if (!hasColumn(db, 'memory_sync_state', 'epoch')) {
    db.exec('ALTER TABLE memory_sync_state ADD COLUMN epoch INTEGER;');
  }
  if (!hasColumn(db, 'memory_sync_state', 'generation_id')) {
    db.exec('ALTER TABLE memory_sync_state ADD COLUMN generation_id TEXT;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS local_execution_constraints (
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL,
      action_key TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN ('forbid', 'ask')),
      source_text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_local_exec_constraints_active
      ON local_execution_constraints(scope_key, action_key)
      WHERE revoked_at IS NULL;
  `);
}
