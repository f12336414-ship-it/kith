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

CREATE TABLE IF NOT EXISTS identities (
  identity_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  merged_into_id TEXT,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  external_refs_json TEXT NOT NULL DEFAULT '[]',
  extensions_json TEXT,
  critical_extensions_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE INDEX IF NOT EXISTS idx_cognition_proposals_owner ON cognition_proposals(owner_id, status, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_digests_owner ON memory_digests(owner_id, category, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_identities_owner_kind ON identities(owner_id, kind, status);
CREATE INDEX IF NOT EXISTS idx_identities_owner_name ON identities(owner_id, canonical_name);
`;

function ensureColumn(db: DatabaseSync, table: string, cols: readonly string[], name: string, defSql: string): void {
  if (!cols.includes(name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${defSql};`);
  }
}

export function applySchemaMigrations(db: DatabaseSync): void {
  const evCols = (db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).map((c) => c.name);
  ensureColumn(db, 'events', evCols, 'is_directive', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'events', evCols, 'sensitivity', "TEXT NOT NULL DEFAULT 'private'");
  ensureColumn(db, 'events', evCols, 'extensions_json', 'TEXT');
  ensureColumn(db, 'events', evCols, 'critical_extensions_json', 'TEXT');

  const cstCols = (db.prepare('PRAGMA table_info(constraints)').all() as Array<{ name: string }>).map((c) => c.name);
  ensureColumn(db, 'constraints', cstCols, 'action_category', "TEXT NOT NULL DEFAULT 'general'");
  ensureColumn(db, 'constraints', cstCols, 'enforcement', "TEXT NOT NULL DEFAULT 'forbid'");
  ensureColumn(db, 'constraints', cstCols, 'excluded_scopes_json', "TEXT NOT NULL DEFAULT '[]'");

  const memCols = (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name);
  ensureColumn(db, 'memories', memCols, 'metadata_json', 'TEXT');
  ensureColumn(db, 'memories', memCols, 'sensitivity', "TEXT NOT NULL DEFAULT 'private'");
  ensureColumn(db, 'memories', memCols, 'extensions_json', 'TEXT');
  ensureColumn(db, 'memories', memCols, 'critical_extensions_json', 'TEXT');
  if (!memCols.includes('recorded_to')) {
    db.exec('ALTER TABLE memories ADD COLUMN recorded_to TEXT;');
    db.exec(`
      UPDATE memories SET recorded_to = (
        SELECT m2.recorded_at FROM memories m2
        WHERE m2.owner_id = memories.owner_id
          AND m2.memory_id = memories.memory_id
          AND m2.revision = memories.revision + 1
          AND m2.valid_from = memories.valid_from
      )
      WHERE status = 'superseded' AND recorded_to IS NULL AND EXISTS (
        SELECT 1 FROM memories m2
        WHERE m2.owner_id = memories.owner_id
          AND m2.memory_id = memories.memory_id
          AND m2.revision = memories.revision + 1
          AND m2.valid_from = memories.valid_from
      );
    `);
  }

  const artCols = (db.prepare('PRAGMA table_info(artifacts)').all() as Array<{ name: string }>).map((c) => c.name);
  ensureColumn(db, 'artifacts', artCols, 'sensitivity', "TEXT NOT NULL DEFAULT 'private'");
  ensureColumn(db, 'artifacts', artCols, 'extensions_json', 'TEXT');
  ensureColumn(db, 'artifacts', artCols, 'critical_extensions_json', 'TEXT');

  db.exec(COGNITION_TABLES_SQL);
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_owner_directive ON events(owner_id, is_directive, seq DESC);');
}
