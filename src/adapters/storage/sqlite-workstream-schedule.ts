import type { DatabaseSync } from 'node:sqlite';
import type { CircuitReason, PendingWorkAction, StepSettlementCommit, WorkstreamScheduleRepo } from '../../contracts/ports.js';

export class SqliteWorkstreamSchedule implements WorkstreamScheduleRepo {
  constructor(private readonly db: DatabaseSync) {}

  canApplyStep(slug: string, id: string): boolean {
    // Task row order is stable across completion, clock changes and receipt replay.
    const row = this.db.prepare(`SELECT t.id, r.applied FROM tasks t JOIN workstream_runs r ON t.id=r.task_id
      WHERE t.scope_id=? AND t.kind='workstream-step' ORDER BY t.rowid DESC LIMIT 1`).get('ws:' + slug);
    return row?.id === id && !row.applied;
  }

  markStepApplied(id: string): void {
    this.db.prepare('UPDATE workstream_runs SET applied=1 WHERE task_id=?').run(id);
  }

  commitStepSettlement(input: StepSettlementCommit): void {
    const now = new Date().toISOString();
    const resolveStmt = this.db.prepare(
      `UPDATE event_inbox
       SET status = ?,
           task_id = CASE WHEN ? = 'queued' THEN NULL ELSE task_id END,
           last_error = COALESCE(?, last_error),
           external_action_id = COALESCE(?, external_action_id),
           resolved_at = COALESCE(?, resolved_at), updated_at = ?
       WHERE id = ? AND status = 'dispatched'`
    );
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const op of input.eventOps ?? []) {
        const resolvedAt = op.status === 'verified' || op.status === 'failed' ? now : null;
        for (const id of op.eventIds) {
          resolveStmt.run(op.status, op.status, op.error ?? null, op.externalActionId ?? null, resolvedAt, now, id);
        }
      }
      if (input.enqueue) this.enqueueAction(input.enqueue.action, input.enqueue.source);
      if (input.openCircuit) this.openCircuit(input.openCircuit.slug, input.openCircuit.taskId, input.openCircuit.reason);
      this.markStepApplied(input.taskId);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  enqueueAction(action: PendingWorkAction, source: string): void {
    if (action.key.startsWith('evt:')) {
      this.db.prepare("UPDATE workstream_actions SET payload_json=NULL WHERE slug=? AND action_key LIKE 'evt:%' AND action_key != ? AND payload_json IS NOT NULL")
        .run(action.slug, action.key);
      this.db.prepare(`INSERT INTO workstream_actions(slug, action_key, source, due_at, priority, payload_json)
        VALUES (?,?,?,?,?,?)
        ON CONFLICT(slug, action_key) DO UPDATE SET
          source=excluded.source,
          due_at=MIN(workstream_actions.due_at, excluded.due_at),
          priority=MIN(workstream_actions.priority, excluded.priority),
          payload_json=excluded.payload_json`)
        .run(action.slug, action.key, source, action.dueAt, action.priority ?? 2, action.payloadJson);
      return;
    }
    this.db.prepare(`INSERT INTO workstream_actions(slug, action_key, source, due_at, priority, payload_json)
      VALUES (?,?,?,?,?,?) ON CONFLICT(slug, action_key) DO NOTHING`)
      .run(action.slug, action.key, source, action.dueAt, action.priority ?? 2, action.payloadJson);
  }

  pendingActions(): PendingWorkAction[] {
    return this.db.prepare(`SELECT slug, action_key, due_at, priority, payload_json FROM workstream_actions
      WHERE payload_json IS NOT NULL ORDER BY priority ASC, due_at ASC, rowid ASC`).all().map(row => ({
      slug: String(row.slug), key: String(row.action_key), dueAt: Number(row.due_at),
      priority: Number(row.priority ?? 2), payloadJson: String(row.payload_json),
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
