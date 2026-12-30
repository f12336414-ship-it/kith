import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table});`).all() as Array<Record<string, unknown>>;
  return cols.some((c) => String(c.name) === column);
}

export function applyMemoryV20Migration(db: DatabaseSync): void {
  if (!hasColumn(db, 'messages', 'turn_id')) {
    db.exec('ALTER TABLE messages ADD COLUMN turn_id TEXT;');
  }
  if (!hasColumn(db, 'tasks', 'origin_message_id')) {
    db.exec('ALTER TABLE tasks ADD COLUMN origin_message_id TEXT;');
  }
  if (!hasColumn(db, 'workstreams', 'work_id')) {
    db.exec('ALTER TABLE workstreams ADD COLUMN work_id TEXT;');
  }
  const missingWorkIds = db
    .prepare("SELECT slug FROM workstreams WHERE work_id IS NULL OR trim(work_id) = ''")
    .all() as Array<{ slug: string }>;
  const setWorkId = db.prepare('UPDATE workstreams SET work_id = ? WHERE slug = ?');
  for (const row of missingWorkIds) {
    setWorkId.run(`work_${randomUUID()}`, String(row.slug));
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_workstreams_work_id ON workstreams(work_id);');

  if (!hasColumn(db, 'lessons', 'version')) {
    db.exec('ALTER TABLE lessons ADD COLUMN version INTEGER NOT NULL DEFAULT 1;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_event_id TEXT NOT NULL UNIQUE,
      entity_kind TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_retry_at TEXT,
      created_at TEXT NOT NULL,
      acked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_memory_outbox_status_retry ON memory_outbox(status, next_retry_at, id);
    CREATE INDEX IF NOT EXISTS idx_memory_outbox_entity_status ON memory_outbox(entity_kind, entity_id, status);

    CREATE TABLE IF NOT EXISTS memory_sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}
