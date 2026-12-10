import type { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from './sqlite-schema.js';

interface SqliteMigration {
  version: number;
  name: string;
  apply: (db: DatabaseSync) => void;
}

const MIGRATIONS: SqliteMigration[] = [
  {
    version: 1,
    name: 'initial_schema',
    apply: (db) => {
      db.exec(SCHEMA_SQL);
    },
  },
  {
    version: 2,
    name: 'scoped_chat_context_and_trigram_fts',
    apply: (db) => {
      const cols = db.prepare('PRAGMA table_info(messages);').all() as Array<Record<string, unknown>>;
      const hasScopeCol = cols.some((c) => String(c.name) === 'scope_id');
      if (!hasScopeCol) {
        db.exec("ALTER TABLE messages ADD COLUMN scope_id TEXT NOT NULL DEFAULT 'main';");
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_messages_scope_created ON messages(scope_id, created_at DESC);');
      db.exec(`
        CREATE TABLE IF NOT EXISTS scope_contexts (
          scope_id TEXT PRIMARY KEY,
          summary_text TEXT NOT NULL DEFAULT '',
          summary_up_to_msg_id TEXT,
          window_start_at TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          message_id UNINDEXED,
          scope_id UNINDEXED,
          content,
          tokenize = 'trigram'
        );
      `);
      db.exec(`
        INSERT INTO messages_fts(message_id, scope_id, content)
        SELECT id, scope_id, content FROM messages
        WHERE id NOT IN (SELECT message_id FROM messages_fts);
      `);
    },
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export function getSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version;').get() as Record<string, unknown> | undefined;
  return row ? Number(Object.values(row)[0] ?? 0) : 0;
}

export function runSqliteMigrations(db: DatabaseSync): number {
  let current = getSchemaVersion(db);
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.exec('BEGIN IMMEDIATE;');
    try {
      m.apply(db);
      db.exec(`PRAGMA user_version = ${m.version};`);
      db.exec('COMMIT;');
      current = m.version;
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }
  }
  return current;
}
