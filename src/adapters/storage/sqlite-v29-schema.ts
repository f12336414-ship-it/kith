import type { DatabaseSync } from 'node:sqlite';

export function applyExactPolicyConstraintMigration(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('local_execution_constraints') WHERE name='exact_target_json'").get()) {
    db.exec('ALTER TABLE local_execution_constraints ADD COLUMN exact_target_json TEXT');
  }
}
