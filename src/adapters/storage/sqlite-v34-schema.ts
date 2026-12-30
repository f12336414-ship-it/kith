import type { DatabaseSync } from 'node:sqlite';

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const exists = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

export function applyDurableApprovalsV34Migration(db: DatabaseSync): void {
  addColumnIfMissing(db, 'approvals', 'attempt_id', 'TEXT');
  addColumnIfMissing(db, 'approvals', 'action_digest', 'TEXT');
  addColumnIfMissing(db, 'approvals', 'rule', 'TEXT');
  addColumnIfMissing(db, 'approvals', 'target_key', 'TEXT');
  addColumnIfMissing(db, 'approvals', 'explanation_json', 'TEXT');
  addColumnIfMissing(db, 'approvals', 'expires_at', 'TEXT');
  addColumnIfMissing(db, 'approvals', 'consumed_at', 'TEXT');
  addColumnIfMissing(db, 'approvals', 'consumed_attempt_id', 'TEXT');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_approvals_task_created
      ON approvals(task_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_approvals_task_digest
      ON approvals(task_id, tool_name, action_digest)
      WHERE status = 'approved' AND consumed_at IS NULL;
  `);
}
