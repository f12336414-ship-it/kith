import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initDatasetMeta } from './dataset-lineage.js';
import { applySchemaMigrations } from './schema-migrations.js';

export const SCHEMA_VERSION = 1;

export const CORE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS owners (
  owner_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  label TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE TABLE IF NOT EXISTS works (
  work_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  title TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (owner_id, alias),
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE TABLE IF NOT EXISTS owner_seq (
  owner_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  body TEXT,
  content_hash TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  occurred_tz TEXT,
  recorded_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  deleted_at TEXT,
  metadata_json TEXT,
  is_directive INTEGER NOT NULL DEFAULT 0,
  sensitivity TEXT NOT NULL DEFAULT 'private',
  extensions_json TEXT,
  critical_extensions_json TEXT,
  UNIQUE (owner_id, source_id, source_event_id),
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE TABLE IF NOT EXISTS event_context (
  event_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  conversation_id TEXT,
  turn_id TEXT,
  origin_scope TEXT,
  origin_message_id TEXT,
  work_id TEXT,
  task_id TEXT,
  parent_task_id TEXT,
  mission_id TEXT,
  node_id TEXT,
  attempt INTEGER,
  FOREIGN KEY (event_id) REFERENCES events(event_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS memories (
  memory_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  subject TEXT NOT NULL,
  value TEXT NOT NULL,
  applies_to TEXT NOT NULL,
  basis TEXT NOT NULL,
  status TEXT NOT NULL,
  generator_version TEXT NOT NULL,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  recorded_at TEXT NOT NULL,
  recorded_to TEXT,
  seq INTEGER NOT NULL,
  source_event_ids_json TEXT NOT NULL,
  artifact_ids_json TEXT NOT NULL,
  metadata_json TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'private',
  extensions_json TEXT,
  critical_extensions_json TEXT,
  PRIMARY KEY (memory_id, revision),
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE TABLE IF NOT EXISTS relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL,
  type TEXT NOT NULL,
  to_kind TEXT NOT NULL,
  to_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (owner_id, from_kind, from_id, type, to_kind, to_id)
);

CREATE TABLE IF NOT EXISTS pending_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  from_kind TEXT NOT NULL,
  from_id TEXT NOT NULL,
  type TEXT NOT NULL,
  target_source_id TEXT NOT NULL,
  target_source_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  media_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  deleted_at TEXT,
  sensitivity TEXT NOT NULL DEFAULT 'private',
  extensions_json TEXT,
  critical_extensions_json TEXT,
  UNIQUE (owner_id, digest),
  FOREIGN KEY (owner_id) REFERENCES owners(owner_id)
);

CREATE TABLE IF NOT EXISTS changes (
  owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  revision INTEGER,
  operation TEXT NOT NULL,
  tombstone_key_hash TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, seq)
);

CREATE TABLE IF NOT EXISTS tombstones (
  owner_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  operation_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, key_hash)
);

CREATE TABLE IF NOT EXISTS engine_state (
  owner_id TEXT PRIMARY KEY,
  indexed_through INTEGER NOT NULL DEFAULT 0,
  extracted_through INTEGER NOT NULL DEFAULT 0,
  engine_status TEXT NOT NULL DEFAULT 'ok',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS constraints (
  constraint_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  origin_work_id TEXT,
  applies_to TEXT NOT NULL,
  action_key TEXT NOT NULL,
  action_category TEXT NOT NULL DEFAULT 'general',
  polarity TEXT NOT NULL,
  enforcement TEXT NOT NULL DEFAULT 'forbid',
  excluded_scopes_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  version INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_events_owner_occurred ON events(owner_id, occurred_at, event_id);
CREATE INDEX IF NOT EXISTS idx_events_owner_seq ON events(owner_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_owner_source_key ON events(owner_id, source_id, source_event_id);
CREATE INDEX IF NOT EXISTS idx_memories_owner_status ON memories(owner_id, status, applies_to);
CREATE INDEX IF NOT EXISTS idx_memories_owner_subject ON memories(owner_id, subject_key, revision);
CREATE INDEX IF NOT EXISTS idx_constraints_owner_scope ON constraints(owner_id, status, applies_to, seq DESC);
CREATE INDEX IF NOT EXISTS idx_identities_owner_kind ON identities(owner_id, kind, status);
CREATE INDEX IF NOT EXISTS idx_identities_owner_name ON identities(owner_id, canonical_name);
CREATE INDEX IF NOT EXISTS idx_relations_from ON relations(owner_id, from_kind, from_id);
CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(owner_id, to_kind, to_id);
CREATE INDEX IF NOT EXISTS idx_pending_rel_target ON pending_relations(owner_id, status, target_source_id, target_source_event_id);
`;

export const REBUILDABLE_SQL = `
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  revision INTEGER,
  action TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT NOT NULL,
  lease_until TEXT,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  event_id UNINDEXED,
  owner_id UNINDEXED,
  work_id UNINDEXED,
  tokens,
  tokenize = 'unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  revision UNINDEXED,
  owner_id UNINDEXED,
  applies_to UNINDEXED,
  tokens,
  tokenize = 'unicode61'
);
`;

export function initDatabase(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  db.exec(CORE_TABLES_SQL);
  db.exec(REBUILDABLE_SQL);
  applySchemaMigrations(db);
  initDatasetMeta(db);
  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  return db;
}
