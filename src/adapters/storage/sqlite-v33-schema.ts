import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { applyTrustedExternalActionDedupMigration } from './sqlite-v32-schema.js';

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const exists = db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column);
  if (!exists) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

const WORKER_RUNS_V33_COLUMNS = `
  id TEXT PRIMARY KEY,
  worker_id TEXT REFERENCES worker_profiles(id),
  task_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  title TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL,
  slot INTEGER,
  assignment_json TEXT,
  assigned_at TEXT NOT NULL,
  finished_at TEXT,
  receipt_json TEXT,
  error_message TEXT
`;

const WORKER_RUNS_V33_INDEXES_SQL = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_task_attempt ON worker_runs(task_id, attempt_no);
  CREATE INDEX IF NOT EXISTS idx_worker_runs_history ON worker_runs(worker_id, assigned_at DESC) WHERE worker_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_worker_runs_task ON worker_runs(task_id, finished_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_open_slot
    ON worker_runs(worker_id, slot)
    WHERE finished_at IS NULL AND worker_id IS NOT NULL AND slot IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_runs_open_task
    ON worker_runs(task_id)
    WHERE finished_at IS NULL;
`;

export function applyTaskLifecycleV33Migration(db: DatabaseSync): void {
  // Production DBs on 7a74fe9 (v32) may lack external_action_locks; reconcile idempotently first.
  applyTrustedExternalActionDedupMigration(db);

  addColumnIfMissing(db, 'tasks', 'state_version', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'tasks', 'active_attempt_id', 'TEXT');
  addColumnIfMissing(db, 'tasks', 'attempt_seq', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'external_actions', 'attempt_id', 'TEXT');
  addColumnIfMissing(db, 'pending_task_deliveries', 'attempt_id', 'TEXT');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_external_actions_attempt
      ON external_actions(task_id, attempt_id)
      WHERE attempt_id IS NOT NULL;
    DROP TRIGGER IF EXISTS worker_run_task_status;
  `);

  const wrCols = db.prepare("PRAGMA table_info('worker_runs')").all() as Array<Record<string, unknown>>;
  if (wrCols.length === 0) {
    db.exec(`CREATE TABLE worker_runs (${WORKER_RUNS_V33_COLUMNS});`);
  } else {
    const hasAttemptNo = wrCols.some((c) => String(c.name) === 'attempt_no');
    const workerIdNullable = wrCols.some((c) => String(c.name) === 'worker_id' && Number(c.notnull) === 0);
    if (!hasAttemptNo || !workerIdNullable) {
      db.exec(`
        DROP TABLE IF EXISTS worker_runs_v33;
        CREATE TABLE worker_runs_v33 (${WORKER_RUNS_V33_COLUMNS});
      `);
      if (hasAttemptNo) {
        db.exec(`
          INSERT INTO worker_runs_v33
            (id, worker_id, task_id, scope_id, title, attempt_no, mode, status, slot, assignment_json, assigned_at, finished_at, receipt_json, error_message)
          SELECT
            id, worker_id, task_id, scope_id, title, attempt_no, mode, status, slot, assignment_json, assigned_at, finished_at, receipt_json, error_message
          FROM worker_runs;
        `);
      } else {
        db.exec(`
          INSERT INTO worker_runs_v33
            (id, worker_id, task_id, scope_id, title, attempt_no, mode, status, slot, assignment_json, assigned_at, finished_at, receipt_json, error_message)
          SELECT
            id,
            worker_id,
            task_id,
            scope_id,
            title,
            ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY assigned_at ASC, rowid ASC),
            'normal',
            status,
            slot,
            assignment_json,
            assigned_at,
            finished_at,
            NULL,
            NULL
          FROM worker_runs;
        `);
      }
      db.exec(`
        DROP TABLE worker_runs;
        ALTER TABLE worker_runs_v33 RENAME TO worker_runs;
      `);
    }
  }

  db.exec(WORKER_RUNS_V33_INDEXES_SQL);

  const now = new Date().toISOString();
  const orphans = db.prepare(
    `SELECT t.id, t.scope_id, t.title, t.status, t.updated_at, t.created_at,
            COALESCE((SELECT MAX(attempt_no) FROM worker_runs WHERE task_id = t.id), 0) AS max_no
     FROM tasks t
     WHERE t.status IN ('running', 'waiting_approval')
       AND NOT EXISTS (SELECT 1 FROM worker_runs wr WHERE wr.task_id = t.id AND wr.finished_at IS NULL)`
  ).all() as Array<Record<string, unknown>>;

  const insOrphan = db.prepare(
    `INSERT INTO worker_runs
       (id, worker_id, task_id, scope_id, title, attempt_no, mode, status, slot, assignment_json, assigned_at, finished_at, receipt_json, error_message)
     VALUES (?, NULL, ?, ?, ?, ?, 'normal', ?, NULL, NULL, ?, NULL, NULL, NULL)`
  );
  for (const row of orphans) {
    const taskId = String(row.id);
    const attemptNo = Number(row.max_no ?? 0) + 1;
    const assignedAt = (typeof row.updated_at === 'string' && row.updated_at)
      || (typeof row.created_at === 'string' && row.created_at)
      || now;
    insOrphan.run(
      `run_${randomUUID()}`,
      taskId,
      String(row.scope_id ?? 'main'),
      String(row.title),
      attemptNo,
      String(row.status),
      assignedAt,
    );
  }

  db.exec(`
    UPDATE tasks
    SET attempt_seq = COALESCE((SELECT MAX(attempt_no) FROM worker_runs WHERE task_id = tasks.id), 0),
        active_attempt_id = CASE
          WHEN status IN ('running', 'waiting_approval')
            THEN (SELECT id FROM worker_runs WHERE task_id = tasks.id AND finished_at IS NULL ORDER BY attempt_no DESC, rowid DESC LIMIT 1)
          ELSE NULL
        END;
  `);
}
