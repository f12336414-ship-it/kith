import type { DatabaseSync } from 'node:sqlite';

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table});`).all() as Array<Record<string, unknown>>;
  return cols.some((c) => String(c.name) === column);
}

export function applyMemoryV24Migration(db: DatabaseSync): void {
  if (!hasColumn(db, 'tasks', 'execution_lineage_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN execution_lineage_json TEXT;');
  }
}

export function applyMemoryV25Migration(db: DatabaseSync): void {
  const hasLastError = hasColumn(db, 'memory_reconcile_state', 'last_error');
  db.exec(`
    CREATE TABLE memory_reconcile_state_v25 (
      key TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'clean'
        CHECK (status IN ('clean', 'check_pending', 'dataset_mismatch', 'gap_detected', 'gaps_remaining')),
      previous_lineage_json TEXT,
      current_lineage_json TEXT,
      missing_event_ids_json TEXT NOT NULL DEFAULT '[]',
      recoverable_event_ids_json TEXT NOT NULL DEFAULT '[]',
      unrecoverable_event_ids_json TEXT NOT NULL DEFAULT '[]',
      tombstoned_event_ids_json TEXT NOT NULL DEFAULT '[]',
      detected_at TEXT,
      resolved_at TEXT,
      resolution TEXT CHECK (resolution IS NULL OR resolution IN ('catchup', 'accept_rollback')),
      last_error TEXT
    );
    INSERT INTO memory_reconcile_state_v25 (
      key, status, previous_lineage_json, current_lineage_json,
      missing_event_ids_json, recoverable_event_ids_json, unrecoverable_event_ids_json, tombstoned_event_ids_json,
      detected_at, resolved_at, resolution, last_error
    )
    SELECT
      key, status, previous_lineage_json, current_lineage_json,
      missing_event_ids_json, recoverable_event_ids_json, unrecoverable_event_ids_json, tombstoned_event_ids_json,
      detected_at, resolved_at, resolution, ${hasLastError ? 'last_error' : 'NULL'}
    FROM memory_reconcile_state;
    DROP TABLE memory_reconcile_state;
    ALTER TABLE memory_reconcile_state_v25 RENAME TO memory_reconcile_state;
  `);
}
