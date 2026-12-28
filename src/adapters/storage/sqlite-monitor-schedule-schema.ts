import type { DatabaseSync } from 'node:sqlite';

/** Applied inside the host schema migration transaction. Legacy interval schedules are unchanged. */
export function applyMonitorLocalScheduleMigration(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('monitor_plans') WHERE name='schedule_local_time'").get()) db.exec('ALTER TABLE monitor_plans ADD COLUMN schedule_local_time TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('monitor_plans') WHERE name='schedule_time_zone'").get()) db.exec('ALTER TABLE monitor_plans ADD COLUMN schedule_time_zone TEXT');
  db.exec(`CREATE TRIGGER IF NOT EXISTS scheduled_occurrence_delete AFTER DELETE ON monitor_plans BEGIN
             UPDATE event_inbox SET status='failed',settlement_reason='schedule_cancelled',last_error='定时计划已删除',resolved_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
             WHERE source='scheduled_task' AND plan_id=OLD.id AND status='queued';
           END;
           CREATE TRIGGER IF NOT EXISTS scheduled_occurrence_change AFTER UPDATE OF plan_revision ON monitor_plans
           WHEN NEW.status='disabled' OR NEW.kind!=OLD.kind OR NEW.target!=OLD.target OR NEW.platform!=OLD.platform
             OR NEW.event_type!=OLD.event_type OR NEW.interval_sec!=OLD.interval_sec
             OR NEW.schedule_local_time IS NOT OLD.schedule_local_time OR NEW.schedule_time_zone IS NOT OLD.schedule_time_zone
           BEGIN
             UPDATE event_inbox SET status='failed',settlement_reason='schedule_changed',last_error='定时计划配置已修改或禁用',resolved_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
             WHERE source='scheduled_task' AND plan_id=OLD.id AND status='queued';
           END;`);
}
