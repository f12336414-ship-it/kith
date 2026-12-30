import type { DatabaseSync } from 'node:sqlite';

export function applyExactMailConstraintMigration(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('local_execution_constraints') WHERE name='mail_target_json'").get()) {
    db.exec('ALTER TABLE local_execution_constraints ADD COLUMN mail_target_json TEXT');
  }
}
