import type { DatabaseSync } from 'node:sqlite';

export function applyReliabilityV26Migration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_verifications (
      task_id TEXT NOT NULL,
      operation_key TEXT NOT NULL DEFAULT '__task__',
      scope_id TEXT NOT NULL,
      status TEXT NOT NULL,
      evidence_source TEXT NOT NULL,
      evidence_ref TEXT,
      verified_by TEXT,
      note TEXT,
      verified_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (task_id, operation_key)
    );
    CREATE INDEX IF NOT EXISTS idx_task_verifications_scope
      ON task_verifications(scope_id, status);
  `);
}
