import type { DatabaseSync } from 'node:sqlite';

export function applyMemoryV23Migration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_reconcile_state (
      key TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'clean'
        CHECK (status IN ('clean', 'dataset_mismatch', 'gap_detected', 'gaps_remaining')),
      previous_lineage_json TEXT,
      current_lineage_json TEXT,
      missing_event_ids_json TEXT NOT NULL DEFAULT '[]',
      recoverable_event_ids_json TEXT NOT NULL DEFAULT '[]',
      unrecoverable_event_ids_json TEXT NOT NULL DEFAULT '[]',
      tombstoned_event_ids_json TEXT NOT NULL DEFAULT '[]',
      detected_at TEXT,
      resolved_at TEXT,
      resolution TEXT CHECK (resolution IS NULL OR resolution IN ('catchup', 'accept_rollback'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_outbox_status_id
      ON memory_outbox(status, id);
  `);
}
