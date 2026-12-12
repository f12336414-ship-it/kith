import type { DatabaseSync } from 'node:sqlite';
import type { CircuitReason, PendingWorkAction, WorkstreamScheduleRepo } from '../../contracts/ports.js';

export class SqliteWorkstreamSchedule implements WorkstreamScheduleRepo {
  constructor(private readonly db: DatabaseSync) {}

  enqueueAction(action: PendingWorkAction, source: string): void {
    this.db.prepare(`INSERT INTO workstream_actions(slug, action_key, source, due_at, payload_json)
      VALUES (?,?,?,?,?) ON CONFLICT(slug, action_key) DO NOTHING`)
      .run(action.slug, action.key, source, action.dueAt, action.payloadJson);
  }

  pendingActions(): PendingWorkAction[] {
    return this.db.prepare(`SELECT slug, action_key, due_at, payload_json FROM workstream_actions
      WHERE payload_json IS NOT NULL ORDER BY due_at, rowid`).all().map(row => ({
      slug: String(row.slug), key: String(row.action_key), dueAt: Number(row.due_at), payloadJson: String(row.payload_json),
    }));
  }

  finishAction(slug: string, key: string): void {
    this.db.prepare('UPDATE workstream_actions SET payload_json=NULL WHERE slug=? AND action_key=?').run(slug, key);
  }

  cancelActions(slug?: string, source?: string): void {
    this.db.prepare(`UPDATE workstream_actions SET payload_json=NULL WHERE payload_json IS NOT NULL
      AND (? IS NULL OR slug=?) AND (? IS NULL OR source=?)`).run(slug ?? null, slug ?? null, source ?? null, source ?? null);
  }

  openCircuit(slug: string, taskId: string, reason: CircuitReason): void {
    this.db.prepare('INSERT OR REPLACE INTO workstream_circuits (slug, task_id, reason) VALUES (?, ?, ?)').run(slug, taskId, reason);
  }

  getCircuit(slug: string) {
    const row = this.db.prepare('SELECT task_id, reason FROM workstream_circuits WHERE slug = ?').get(slug);
    return row ? { taskId: String(row.task_id), reason: row.reason as CircuitReason } : null;
  }

  clearCircuit(slug: string): void {
    this.db.prepare('DELETE FROM workstream_circuits WHERE slug = ?').run(slug);
  }
}
