import type { DatabaseSync } from 'node:sqlite';

export function applyCsdnMandatesV36Migration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS csdn_mandates (
      id TEXT PRIMARY KEY,
      spec_json TEXT NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      source_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      revoke_source_id TEXT
    );
    CREATE TABLE IF NOT EXISTS csdn_task_grants (
      task_id TEXT PRIMARY KEY,
      mandate_id TEXT NOT NULL,
      mandate_version INTEGER NOT NULL,
      operations_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS csdn_reservations (
      action_id TEXT PRIMARY KEY,
      intent_digest TEXT NOT NULL,
      mandate_id TEXT,
      quota_day TEXT,
      consent TEXT NOT NULL,
      started_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_csdn_reservations_quota
      ON csdn_reservations(mandate_id, quota_day)
      WHERE mandate_id IS NOT NULL;
  `);
}
