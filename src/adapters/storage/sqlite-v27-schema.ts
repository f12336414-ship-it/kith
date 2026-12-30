import type { DatabaseSync } from 'node:sqlite';

/** Mail policies, grants and debits live beside the existing external action ledger. */
export function applyMailMandateMigration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_mandates (
      id TEXT PRIMARY KEY, spec_json TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
      source_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, revoked_at TEXT, revoke_source_id TEXT
    );
    CREATE TABLE IF NOT EXISTS mail_task_grants (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      mandate_id TEXT NOT NULL REFERENCES mail_mandates(id), mandate_version INTEGER NOT NULL,
      recipients_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mail_reservations (
      action_id TEXT PRIMARY KEY REFERENCES external_actions(id), intent_digest TEXT NOT NULL,
      mandate_id TEXT REFERENCES mail_mandates(id), quota_day TEXT, consent TEXT NOT NULL, started_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_single_consent ON mail_reservations(consent) WHERE consent != 'mandate';
    CREATE INDEX IF NOT EXISTS idx_mail_quota ON mail_reservations(mandate_id, quota_day);
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('local_execution_constraints') WHERE name='source_message_id'").get()) {
    db.exec('ALTER TABLE local_execution_constraints ADD COLUMN source_message_id TEXT');
  }
}
