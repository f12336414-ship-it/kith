import type { DatabaseSync } from 'node:sqlite';

function tableCols(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name?: unknown }>).map((c) => String(c.name)),
  );
}

export function applyReliabilityV17Migration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS notice_dedupe_ledger (
      dedupe_key TEXT PRIMARY KEY,
      notice_id TEXT NOT NULL,
      status TEXT NOT NULL,
      recipient TEXT,
      settled_at TEXT NOT NULL
    );
  `);

  const delCols = tableCols(db, 'discovery_deliveries');
  if (!delCols.has('attempt')) {
    db.exec('ALTER TABLE discovery_deliveries ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1;');
  }
}
