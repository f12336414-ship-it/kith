import type { DatabaseSync } from 'node:sqlite';
import type { TaskRepo } from '../../contracts/ports.js';
import type { TaskRecord, TaskStatus } from '../../contracts/types.js';
import { mapTaskRow } from './sqlite-schema.js';

export class SqliteTaskStore implements TaskRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(task: TaskRecord): void {
    this.insertTaskRow(task);
  }

  createWithWorkstreamLink(task: TaskRecord, workstreamSlug?: string): void {
    const cleanSlug = workstreamSlug?.trim().toLowerCase();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.insertTaskRow(task);
      if (cleanSlug) {
        this.db
          .prepare('INSERT OR IGNORE INTO workstream_runs (workstream_slug, task_id, created_at) VALUES (?, ?, ?)')
          .run(cleanSlug, task.id, task.createdAt);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  private insertTaskRow(task: TaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO tasks (id, kind, title, queue_profile, status, idempotency_key, side_effect, payload_json, resource_keys_json, checkpoint_json, receipt_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        task.id,
        task.kind,
        task.title,
        task.queueProfile,
        task.status,
        task.idempotencyKey,
        task.sideEffect ? 1 : 0,
        task.payloadJson,
        task.resourceKeys ? JSON.stringify(task.resourceKeys) : null,
        task.checkpointJson ?? null,
        task.receipt ? JSON.stringify(task.receipt) : null,
        task.createdAt,
        task.updatedAt
      );
  }

  getById(id: string): TaskRecord | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : null;
  }

  listByIds(ids: string[]): TaskRecord[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE id IN (${placeholders}) ORDER BY updated_at DESC`)
      .all(...ids) as Array<Record<string, unknown>>;
    return rows.map(mapTaskRow);
  }

  findByActiveIdempotencyKey(key: string): TaskRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE idempotency_key = ?
           AND status IN ('queued', 'running', 'waiting_approval', 'needs_human_check', 'done')
         LIMIT 1`
      )
      .get(key) as Record<string, unknown> | undefined;
    return row ? mapTaskRow(row) : null;
  }

  list(limit = 50): TaskRecord[] {
    const rows = this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapTaskRow);
  }

  listActive(): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE status IN ('queued', 'running', 'waiting_approval', 'needs_human_check')
         ORDER BY updated_at DESC`
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapTaskRow);
  }

  updateStatus(id: string, status: TaskStatus, receiptJson?: string): void {
    const now = new Date().toISOString();
    if (receiptJson !== undefined) {
      this.db
        .prepare('UPDATE tasks SET status = ?, receipt_json = ?, updated_at = ? WHERE id = ?')
        .run(status, receiptJson, now, id);
    } else {
      this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
    }
  }

  updateCheckpoint(id: string, checkpointJson: string): void {
    this.db
      .prepare('UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ?')
      .run(checkpointJson, new Date().toISOString(), id);
  }
}
