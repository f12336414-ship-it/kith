import type { DatabaseSync } from 'node:sqlite';
import type { TaskRecord } from '../../contracts/types.js';
import type { AttemptAction } from '../../contracts/mission-evidence.js';
import { mapTaskRow } from './sqlite-schema.js';

export function readMissionAttemptInTx(db: DatabaseSync, taskId: string): {task: TaskRecord | null; actions: AttemptAction[]} {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  const actions = db.prepare('SELECT id,task_id,scope_id,platform,account,action_type,content_hash,status,evidence_source FROM external_actions WHERE task_id = ?').all(taskId).map(row => ({
    id: typeof row.id === 'string' ? row.id : '',
    taskId: typeof row.task_id === 'string' ? row.task_id : undefined,
    scopeId: typeof row.scope_id === 'string' ? row.scope_id : '',
    platform: typeof row.platform === 'string' ? row.platform : '',
    account: typeof row.account === 'string' ? row.account : '',
    actionType: typeof row.action_type === 'string' ? row.action_type : '',
    contentHash: typeof row.content_hash === 'string' ? row.content_hash : '',
    status: row.status as AttemptAction['status'],
    evidenceSource: typeof row.evidence_source === 'string' ? row.evidence_source : undefined,
  }));
  return { task: row ? mapTaskRow(row) : null, actions };
}
