import type { DatabaseSync } from 'node:sqlite';

/** Applied inside the host schema migration transaction. Legacy interval schedules are unchanged. */
export function applyMonitorLocalScheduleMigration(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('monitor_plans') WHERE name='schedule_local_time'").get()) db.exec('ALTER TABLE monitor_plans ADD COLUMN schedule_local_time TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('monitor_plans') WHERE name='schedule_time_zone'").get()) db.exec('ALTER TABLE monitor_plans ADD COLUMN schedule_time_zone TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('monitor_plans') WHERE name='schedule_generation'").get()) db.exec('ALTER TABLE monitor_plans ADD COLUMN schedule_generation TEXT');
  db.exec(`UPDATE monitor_plans SET schedule_generation=lower(hex(randomblob(16))) WHERE schedule_generation IS NULL;
           CREATE TRIGGER IF NOT EXISTS monitor_schedule_generation_insert AFTER INSERT ON monitor_plans
           WHEN NEW.schedule_generation IS NULL BEGIN
             UPDATE monitor_plans SET schedule_generation=lower(hex(randomblob(16))) WHERE id=NEW.id;
           END;
           DROP TRIGGER IF EXISTS scheduled_occurrence_delete;
           DROP TRIGGER IF EXISTS scheduled_occurrence_change;
           CREATE TRIGGER scheduled_occurrence_delete AFTER DELETE ON monitor_plans BEGIN
             UPDATE event_inbox SET status='failed',settlement_reason='schedule_cancelled',last_error='定时计划已删除',resolved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE source='scheduled_task' AND plan_id=OLD.id AND (status='queued' OR (status='dispatched' AND task_id IN (SELECT id FROM tasks WHERE status='queued')));
           END;
           CREATE TRIGGER scheduled_occurrence_change AFTER UPDATE OF plan_revision ON monitor_plans
           WHEN NEW.status='disabled' OR NEW.kind!=OLD.kind OR NEW.target!=OLD.target OR NEW.platform!=OLD.platform
             OR NEW.event_type!=OLD.event_type OR NEW.interval_sec!=OLD.interval_sec
             OR NEW.schedule_local_time IS NOT OLD.schedule_local_time OR NEW.schedule_time_zone IS NOT OLD.schedule_time_zone
             OR NEW.priority!=OLD.priority OR NEW.allow_network!=OLD.allow_network OR NEW.config_json IS NOT OLD.config_json
           BEGIN
             UPDATE monitor_plans SET schedule_generation=lower(hex(randomblob(16))) WHERE id=NEW.id;
             UPDATE event_inbox SET status='failed',settlement_reason='schedule_changed',last_error='定时计划配置已修改或禁用',resolved_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE source='scheduled_task' AND plan_id=OLD.id AND (status='queued' OR (status='dispatched' AND task_id IN (SELECT id FROM tasks WHERE status='queued')));
           END;`);
}
