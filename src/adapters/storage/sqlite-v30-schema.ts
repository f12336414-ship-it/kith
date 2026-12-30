import type { DatabaseSync } from 'node:sqlite';

export function applyPlanAcceptanceCriteriaMigration(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('mission_nodes') WHERE name='acceptance_criteria_json'").get()) {
    db.exec("ALTER TABLE mission_nodes ADD COLUMN acceptance_criteria_json TEXT");
  }
}
