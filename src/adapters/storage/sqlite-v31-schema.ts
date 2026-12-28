import type { DatabaseSync } from 'node:sqlite';
import { applyMonitorLocalScheduleMigration } from './sqlite-monitor-schedule-schema.js';

export function applyWorkerProfilesMigration(db: DatabaseSync): void {
  applyMonitorLocalScheduleMigration(db);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('tasks') WHERE name='worker_assignment_json'").get()) {
    db.exec('ALTER TABLE tasks ADD COLUMN worker_assignment_json TEXT');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS worker_profiles (
      id TEXT PRIMARY KEY, profile_json TEXT NOT NULL, revision INTEGER NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS worker_runs (
      id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_profiles(id),
      task_id TEXT NOT NULL, scope_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
      slot INTEGER NOT NULL, assignment_json TEXT NOT NULL, assigned_at TEXT NOT NULL, finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_worker_runs_history ON worker_runs(worker_id, assigned_at DESC);
    CREATE INDEX IF NOT EXISTS idx_worker_runs_task ON worker_runs(task_id, finished_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_open_slot ON worker_runs(worker_id,slot) WHERE finished_at IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_open_task ON worker_runs(task_id) WHERE finished_at IS NULL;
    CREATE TRIGGER IF NOT EXISTS worker_run_task_status AFTER UPDATE OF status ON tasks
    WHEN new.status <> old.status BEGIN
      UPDATE worker_runs SET status=CASE WHEN new.status='queued' THEN 'interrupted' ELSE new.status END,
        finished_at=CASE WHEN new.status IN ('running','waiting_approval') THEN NULL ELSE new.updated_at END
      WHERE task_id=new.id AND finished_at IS NULL;
    END;
  `);
  const now = new Date().toISOString();
  db.prepare('INSERT OR IGNORE INTO worker_profiles VALUES (?,?,?,?,?)').run('default',JSON.stringify({
    name:'默认执行者',role:'通用执行',enabled:true,maxConcurrency:7,mode:'general'
  }),1,now,now);
}
