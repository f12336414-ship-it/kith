import type { DatabaseSync } from 'node:sqlite';
import type { CircuitReason, PendingWorkAction, StepSettlementCommit, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import { resolveEventOpsInTx } from './sqlite-event-store.js';
import { clearWakeWhenInTx, saveNoticeInTx, setWakeWhenInTx } from './sqlite-proactive-store.js';
import { settleHumanCheckTasksInTx, upsertTaskVerificationInTx } from './sqlite-verification-store.js';
import { updateWorkstreamControlInTx } from './sqlite-workstream-store.js';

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

  commitStepSettlement(input: StepSettlementCommit): boolean | 'conflict' {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const claim = this.db.prepare('UPDATE workstream_runs SET applied = 1 WHERE task_id = ? AND applied = 0').run(input.taskId);
      if (claim.changes === 0) {
        this.db.exec('COMMIT;');
        return false;
      }
      const guardSlug = input.controlPatch?.slug ?? input.clearCircuitSlug ?? input.settleHumanCheckTasks?.slug;
      if (input.expectedControlRevision !== undefined && guardSlug) {
        const wsRow = this.db.prepare('SELECT control_revision FROM workstreams WHERE lower(slug) = lower(?)').get(guardSlug) as { control_revision?: unknown } | undefined;
        if (wsRow && Number(wsRow.control_revision ?? 1) !== input.expectedControlRevision) {
          this.db.exec('ROLLBACK;');
          return 'conflict';
        }
      }
      for (const ver of input.recordVerifications ?? []) upsertTaskVerificationInTx(this.db, ver, now);
      if (input.settleHumanCheckTasks) settleHumanCheckTasksInTx(this.db, input.settleHumanCheckTasks, now);
      if (input.eventOps?.length) resolveEventOpsInTx(this.db, input.eventOps, now);
      if (input.enqueue) this.enqueueAction(input.enqueue.action, input.enqueue.source);
      if (input.clearCircuitSlug) this.clearCircuit(input.clearCircuitSlug);
      if (input.openCircuit) this.openCircuit(input.openCircuit.slug, input.openCircuit.taskId, input.openCircuit.reason, input.openCircuit.detail);
      if (input.controlPatch) {
        const { slug, ...patch } = input.controlPatch;
        updateWorkstreamControlInTx(this.db, slug, patch, now);
      }
      if (input.wakeUp) {
        if ('clear' in input.wakeUp) clearWakeWhenInTx(this.db, input.wakeUp.topicKey);
        else setWakeWhenInTx(this.db, input.wakeUp.topicKey, input.wakeUp.note, input.wakeUp.wakeAtIso, now);
      }
      if (input.controlPatch?.waitFor === 'time') {
        const wakeRow = this.db.prepare("SELECT wake_when FROM seen_signals WHERE signal_key = ? AND wake_when IS NOT NULL")
          .get(`topic:ws:${input.controlPatch.slug}`);
        if (!wakeRow) throw new Error('wait_for=time requires a persisted wakeup timer in seen_signals');
      }
      for (const n of input.notices ?? []) {
        saveNoticeInTx(this.db, n.dedupeKey ? { ...n.job, dedupeKey: n.dedupeKey } : n.job);
      }
      this.db.exec('COMMIT;');
      return true;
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

  openCircuit(slug: string, taskId: string, reason: CircuitReason, detail?: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare('INSERT OR REPLACE INTO workstream_circuits (slug, task_id, reason, detail, opened_at) VALUES (?, ?, ?, ?, ?)')
      .run(slug, taskId, reason, detail ?? null, now);
  }

  getCircuit(slug: string) {
    const row = this.db.prepare('SELECT task_id, reason, detail, opened_at FROM workstream_circuits WHERE lower(slug) = lower(?)').get(slug);
    if (!row) return null;
    return {
      taskId: String(row.task_id),
      reason: String(row.reason) as CircuitReason,
      ...(typeof row.detail === 'string' && row.detail ? { detail: row.detail } : {}),
      ...(typeof row.opened_at === 'string' && row.opened_at ? { openedAt: row.opened_at } : {}),
    };
  }

  clearCircuit(slug: string): void {
    this.db.prepare('DELETE FROM workstream_circuits WHERE lower(slug) = lower(?)').run(slug);
  }
}
