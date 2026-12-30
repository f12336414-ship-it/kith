import type { DatabaseSync } from 'node:sqlite';
import type { SchedulerControlRepo, SchedulerControlState } from '../../contracts/task-control-types.js';

function mapControlRow(row: Record<string, unknown> | undefined): SchedulerControlState {
  if (!row) {
    return { state: 'running', stopGeneration: 0, updatedAt: new Date().toISOString() };
  }
  return {
    state: row.state === 'stopped' ? 'stopped' : 'running',
    stopGeneration: Number(row.stop_generation ?? 0),
    actor: typeof row.actor === 'string' && row.actor ? row.actor : undefined,
    reason: typeof row.reason === 'string' && row.reason ? row.reason : undefined,
    updatedAt: String(row.updated_at),
  };
}

export class SqliteSchedulerControlStore implements SchedulerControlRepo {
  constructor(private readonly db: DatabaseSync) {}

  getControlState(): SchedulerControlState {
    const row = this.db.prepare('SELECT * FROM scheduler_control WHERE id = 1').get() as Record<string, unknown> | undefined;
    return mapControlRow(row);
  }

  stopAll(actor = 'user', reason = 'User stopped all tasks.'): SchedulerControlState {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const current = this.getControlState();
      if (current.state === 'stopped') {
        this.db.prepare(`UPDATE scheduler_control SET actor = ?, reason = ?, updated_at = ? WHERE id = 1`)
          .run(actor, reason.slice(0, 240), now);
      } else {
        this.db.prepare(
          `UPDATE scheduler_control
           SET state = 'stopped', stop_generation = stop_generation + 1, actor = ?, reason = ?, updated_at = ?
           WHERE id = 1`
        ).run(actor, reason.slice(0, 240), now);
      }
      const next = this.getControlState();
      this.db.exec('COMMIT;');
      return next;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  resumeAll(actor = 'user'): SchedulerControlState {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const current = this.getControlState();
      if (current.state === 'running') {
        this.db.exec('COMMIT;');
        return current;
      }
      this.db.prepare(
        `UPDATE scheduler_control
         SET state = 'running', stop_generation = stop_generation + 1, actor = ?, reason = NULL, updated_at = ?
         WHERE id = 1`
      ).run(actor, now);
      const next = this.getControlState();
      this.db.exec('COMMIT;');
      return next;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }
}
