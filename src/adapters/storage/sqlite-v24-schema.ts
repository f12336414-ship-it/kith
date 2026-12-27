import type { DatabaseSync } from 'node:sqlite';

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table});`).all() as Array<Record<string, unknown>>;
  return cols.some((c) => String(c.name) === column);
}

export function applyMemoryV24Migration(db: DatabaseSync): void {
  if (!hasColumn(db, 'tasks', 'execution_lineage_json')) {
    db.exec('ALTER TABLE tasks ADD COLUMN execution_lineage_json TEXT;');
  }
}
