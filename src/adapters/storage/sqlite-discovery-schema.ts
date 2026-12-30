import type { DatabaseSync } from 'node:sqlite';

export const MIGRATION_V13_DISCOVERY_SQL = `
CREATE TABLE IF NOT EXISTS discovery_source_cursors (
  source_key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  account_scope TEXT NOT NULL DEFAULT 'public',
  enabled INTEGER NOT NULL DEFAULT 1,
  cursor TEXT,
  etag TEXT,
  config_json TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  next_run_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discovery_cursors_due
  ON discovery_source_cursors(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS discovery_records (
  id TEXT PRIMARY KEY,
  entity_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  facts_json TEXT NOT NULL DEFAULT '[]',
  claims_json TEXT NOT NULL DEFAULT '[]',
  kith_take TEXT,
  open_questions_json TEXT NOT NULL DEFAULT '[]',
  topics_json TEXT NOT NULL DEFAULT '[]',
  source_count INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  score INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'candidate',
  share_eligible INTEGER NOT NULL DEFAULT 0,
  creation_eligible INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discovery_records_status
  ON discovery_records(status, score DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS discovery_items (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  account_scope TEXT NOT NULL DEFAULT 'public',
  raw_item_id TEXT NOT NULL,
  canonical_url TEXT,
  entity_key TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT,
  summary TEXT NOT NULL,
  published_at TEXT,
  fetched_at TEXT NOT NULL,
  raw_json TEXT NOT NULL DEFAULT '{}',
  discovery_id TEXT NOT NULL REFERENCES discovery_records(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active'
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_items_raw
  ON discovery_items(source, account_scope, raw_item_id);

CREATE INDEX IF NOT EXISTS idx_discovery_items_discovery
  ON discovery_items(discovery_id, fetched_at DESC);

CREATE TABLE IF NOT EXISTS discovery_deliveries (
  id TEXT PRIMARY KEY,
  discovery_id TEXT NOT NULL REFERENCES discovery_records(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 1,
  destination_kind TEXT NOT NULL,
  destination_target TEXT NOT NULL,
  angle_key TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  message_id TEXT,
  task_id TEXT,
  external_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_deliveries_share
  ON discovery_deliveries(discovery_id, revision, destination_kind, destination_target)
  WHERE destination_kind != 'workstream_creation';

CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_deliveries_creation
  ON discovery_deliveries(discovery_id, destination_target, COALESCE(angle_key, 'default'))
  WHERE destination_kind = 'workstream_creation';

CREATE TABLE IF NOT EXISTS discovery_feedback (
  id TEXT PRIMARY KEY,
  discovery_id TEXT REFERENCES discovery_records(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  kind TEXT NOT NULL,
  value REAL NOT NULL DEFAULT 1,
  note TEXT,
  source_key TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discovery_feedback_scope
  ON discovery_feedback(scope, created_at DESC);
`;

export function applyDiscoveryV14Migration(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(discovery_deliveries);').all() as Array<{ name?: unknown }>).map((c) => String(c.name)),
  );
  for (const col of ['preview_path', 'preview_sha256', 'decision_status', 'decision_reason']) {
    if (!cols.has(col)) db.exec(`ALTER TABLE discovery_deliveries ADD COLUMN ${col} TEXT;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_discovery_deliveries_task ON discovery_deliveries(task_id);`);
}
