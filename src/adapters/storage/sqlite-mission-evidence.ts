import type { DatabaseSync } from 'node:sqlite';
import type { TaskRecord } from '../../contracts/types.js';
import type { AttemptAction } from '../../contracts/mission-evidence.js';
import { mapTaskRow } from './sqlite-schema.js';

export function readMissionAttemptInTx(db: DatabaseSync, taskId: string): {task: TaskRecord | null; actions: AttemptAction[]} {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  const actions = db.prepare('SELECT status FROM external_actions WHERE task_id = ?').all(taskId) as AttemptAction[];
  return { task: row ? mapTaskRow(row) : null, actions };
}
