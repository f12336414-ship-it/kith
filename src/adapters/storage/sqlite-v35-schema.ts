import type { DatabaseSync } from 'node:sqlite';

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const exists = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

/**
 * PR4: Converge circuit state solely onto `workstream_circuits` (adding `detail` and `opened_at`)
 * and eliminate duplicate `workstreams.wait_for = 'circuit_open'` rows.
 */
export function applyWorkstreamConvergenceV35Migration(db: DatabaseSync): void {
  addColumnIfMissing(db, 'workstream_circuits', 'detail', 'TEXT');
  addColumnIfMissing(db, 'workstream_circuits', 'opened_at', 'TEXT');

  const now = new Date().toISOString();
  db.exec(`
    UPDATE workstream_circuits
    SET detail = COALESCE(
      detail,
      (SELECT w.wait_reason FROM workstreams w WHERE lower(w.slug) = lower(workstream_circuits.slug) AND w.wait_for = 'circuit_open')
    ),
    opened_at = COALESCE(opened_at, '${now}');
  `);

  db.exec(`
    UPDATE workstreams
    SET wait_for = NULL,
        wait_reason = NULL
    WHERE wait_for = 'circuit_open';
  `);
}
