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
