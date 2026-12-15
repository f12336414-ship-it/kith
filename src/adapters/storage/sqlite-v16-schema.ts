import type { DatabaseSync } from 'node:sqlite';

function tableCols(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table});`).all() as Array<{ name?: unknown }>).map((c) => String(c.name)),
  );
}

export function applyDiscoveryV16Migration(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS discovery_rounds (
      id TEXT PRIMARY KEY,
      day_key TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
      started_at TEXT NOT NULL,
      deadline_at TEXT NOT NULL,
      used_count INTEGER NOT NULL DEFAULT 0,
      buckets_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_discovery_rounds_day
      ON discovery_rounds(day_key, started_at DESC);
  `);

  const cursorCols = tableCols(db, 'discovery_source_cursors');
  for (const col of ['gaps_json', 'pagination_json', 'gap_reason']) {
    if (!cursorCols.has(col)) db.exec(`ALTER TABLE discovery_source_cursors ADD COLUMN ${col} TEXT;`);
  }

  const itemCols = tableCols(db, 'discovery_items');
  if (!itemCols.has('source_key')) {
    db.exec(`ALTER TABLE discovery_items ADD COLUMN source_key TEXT;`);
  }
  db.exec(`
    UPDATE discovery_items
    SET source_key = COALESCE(
      NULLIF(json_extract(raw_json, '$._sourceKey'), ''),
      source || ':' || account_scope
    )
    WHERE source_key IS NULL OR source_key = '';
  `);
  db.exec(`DROP INDEX IF EXISTS idx_discovery_items_raw;`);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_items_raw
      ON discovery_items(source, account_scope, COALESCE(source_key, ''), raw_item_id);
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_discovery_items_source_key ON discovery_items(source_key, fetched_at DESC);`);

  const recCols = tableCols(db, 'discovery_records');
  if (!recCols.has('research_deadline_at')) {
    db.exec(`ALTER TABLE discovery_records ADD COLUMN research_deadline_at TEXT;`);
  }

  const delCols = tableCols(db, 'discovery_deliveries');
  for (const col of ['client_key', 'preview_kind']) {
    if (!delCols.has(col)) db.exec(`ALTER TABLE discovery_deliveries ADD COLUMN ${col} TEXT;`);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_deliveries_client_key
      ON discovery_deliveries(client_key)
      WHERE client_key IS NOT NULL;
  `);
}
