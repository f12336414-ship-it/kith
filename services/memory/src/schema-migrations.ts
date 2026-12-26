import type { DatabaseSync } from 'node:sqlite';

export const COGNITION_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS cognition_proposals (
  proposal_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  value TEXT NOT NULL,
  applies_to TEXT NOT NULL,
  basis TEXT NOT NULL,
  generator_version TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  conflict_memory_id TEXT,
  metadata_json TEXT,
  recorded_at TEXT NOT NULL,
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE TABLE IF NOT EXISTS memory_digests (
  digest_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  category TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  memory_ids_json TEXT NOT NULL,
  source_event_ids_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_id, category, scope_key),
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE INDEX IF NOT EXISTS idx_cognition_proposals_owner ON cognition_proposals(owner_id, status, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_digests_owner ON memory_digests(owner_id, category, updated_at DESC);
`;

export function applySchemaMigrations(db: DatabaseSync): void {
  const evCols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!evCols.includes('is_directive')) {
    db.exec('ALTER TABLE events ADD COLUMN is_directive INTEGER NOT NULL DEFAULT 0;');
  }
  const cstCols = (db.prepare('PRAGMA table_info(constraints)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!cstCols.includes('action_category')) {
    db.exec("ALTER TABLE constraints ADD COLUMN action_category TEXT NOT NULL DEFAULT 'general';");
  }
  if (!cstCols.includes('enforcement')) {
    db.exec("ALTER TABLE constraints ADD COLUMN enforcement TEXT NOT NULL DEFAULT 'forbid';");
  }
  if (!cstCols.includes('excluded_scopes_json')) {
    db.exec("ALTER TABLE constraints ADD COLUMN excluded_scopes_json TEXT NOT NULL DEFAULT '[]';");
  }
  const memCols = (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!memCols.includes('metadata_json')) {
    db.exec('ALTER TABLE memories ADD COLUMN metadata_json TEXT;');
  }
  db.exec(COGNITION_TABLES_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_owner_directive ON events(owner_id, is_directive, seq DESC);');
}
