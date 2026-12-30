import type { DatabaseSync } from 'node:sqlite';
import type { ApprovalRepo, ResourceLockRepo } from '../../contracts/ports.js';
import type {
  ApprovalRecord,
  ApprovalStatus,
  LockAcquireResult,
  ResourceLockRecord,
} from '../../contracts/runtime-types.js';

function mapApproval(r: Record<string, unknown>): ApprovalRecord {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    attemptId: typeof r.attempt_id === 'string' ? r.attempt_id : undefined,
    toolName: String(r.tool_name),
    title: String(r.title),
    rawInputJson: typeof r.raw_input_json === 'string' ? r.raw_input_json : undefined,
    actionDigest: typeof r.action_digest === 'string' ? r.action_digest : undefined,
    rule: typeof r.rule === 'string' ? r.rule : undefined,
    targetKey: typeof r.target_key === 'string' ? r.target_key : undefined,
    explanationJson: typeof r.explanation_json === 'string' ? r.explanation_json : undefined,
    expiresAt: typeof r.expires_at === 'string' ? r.expires_at : undefined,
    consumedAt: typeof r.consumed_at === 'string' ? r.consumed_at : undefined,
    consumedAttemptId: typeof r.consumed_attempt_id === 'string' ? r.consumed_attempt_id : undefined,
    status: String(r.status) as ApprovalStatus,
    decisionReason: typeof r.decision_reason === 'string' ? r.decision_reason : undefined,
    createdAt: String(r.created_at),
    resolvedAt: typeof r.resolved_at === 'string' ? r.resolved_at : undefined,
  };
}

export class SqliteRuntimeStore implements ApprovalRepo, ResourceLockRepo {
  constructor(private readonly db: DatabaseSync) {}

  create(record: ApprovalRecord): void {
    this.db
      .prepare(
        `INSERT INTO approvals
           (id, task_id, attempt_id, tool_name, title, raw_input_json, action_digest, rule, target_key,
            explanation_json, expires_at, consumed_at, consumed_attempt_id, status, decision_reason, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.taskId,
        record.attemptId ?? null,
        record.toolName,
        record.title,
        record.rawInputJson ?? null,
        record.actionDigest ?? null,
        record.rule ?? null,
        record.targetKey ?? null,
        record.explanationJson ?? null,
        record.expiresAt ?? null,
        record.consumedAt ?? null,
        record.consumedAttemptId ?? null,
        record.status,
        record.decisionReason ?? null,
        record.createdAt,
        record.resolvedAt ?? null
      );
  }

  getById(id: string): ApprovalRecord | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapApproval(row) : null;
  }

  listByTask(taskId: string): ApprovalRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map(mapApproval);
  }

  listPending(): ApprovalRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapApproval);
  }

  listAll(limit = 50): ApprovalRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapApproval);
  }

  resolve(id: string, status: ApprovalStatus, reason?: string): ApprovalRecord | null {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE approvals SET status = ?, decision_reason = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, reason ?? null, now, id);
    return this.getById(id);
  }

  findUnconsumedApproved(taskId: string, toolName: string, actionDigest: string, nowIso = new Date().toISOString()): ApprovalRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE task_id = ? AND tool_name = ? AND action_digest = ?
           AND status = 'approved' AND consumed_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY resolved_at DESC, created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(taskId, toolName, actionDigest, nowIso) as Record<string, unknown> | undefined;
    return row ? mapApproval(row) : null;
  }

  consumeApproved(id: string, taskId: string, attemptId: string, nowIso = new Date().toISOString()): boolean {
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET consumed_at = ?, consumed_attempt_id = ?
         WHERE id = ? AND task_id = ? AND status = 'approved' AND consumed_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)`
      )
      .run(nowIso, attemptId, id, taskId, nowIso);
    return Number(res.changes) === 1;
  }

  markConsumed(id: string, attemptId?: string, nowIso = new Date().toISOString()): boolean {
    const res = this.db
      .prepare('UPDATE approvals SET consumed_at = ?, consumed_attempt_id = COALESCE(?, consumed_attempt_id) WHERE id = ? AND consumed_at IS NULL')
      .run(nowIso, attemptId ?? null, id);
    return Number(res.changes) === 1;
  }

  acquireBatch(taskId: string, sortedKeys: string[], ttlMs: number): LockAcquireResult {
    if (sortedKeys.length === 0) return { acquired: true };
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + ttlMs).toISOString();

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.prepare('DELETE FROM resource_locks WHERE lease_expires_at <= ?').run(nowIso);
      const checkStmt = this.db.prepare('SELECT owner_task_id FROM resource_locks WHERE resource_key = ?');
      for (const key of sortedKeys) {
        const row = checkStmt.get(key) as Record<string, unknown> | undefined;
        if (row && String(row.owner_task_id) !== taskId) {
          this.db.exec('ROLLBACK;');
          return { acquired: false, blockedBy: { resourceKey: key, ownerTaskId: String(row.owner_task_id) } };
        }
      }
      const upsertStmt = this.db.prepare(
        `INSERT INTO resource_locks (resource_key, owner_task_id, lease_expires_at, acquired_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(resource_key) DO UPDATE SET
           owner_task_id = excluded.owner_task_id,
           lease_expires_at = excluded.lease_expires_at,
           acquired_at = excluded.acquired_at`
      );
      for (const key of sortedKeys) {
        upsertStmt.run(key, taskId, expiresIso, nowIso);
      }
      this.db.exec('COMMIT;');
      return { acquired: true };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  renewTaskLocks(taskId: string, ttlMs: number): number {
    const expiresIso = new Date(Date.now() + ttlMs).toISOString();
    const res = this.db
      .prepare('UPDATE resource_locks SET lease_expires_at = ? WHERE owner_task_id = ?')
      .run(expiresIso, taskId);
    return Number(res.changes);
  }

  releaseTaskLocks(taskId: string): number {
    const res = this.db.prepare('DELETE FROM resource_locks WHERE owner_task_id = ?').run(taskId);
    return Number(res.changes);
  }

  listActive(): ResourceLockRecord[] {
    this.purgeExpired();
    const rows = this.db
      .prepare('SELECT * FROM resource_locks ORDER BY acquired_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      resourceKey: String(r.resource_key),
      ownerTaskId: String(r.owner_task_id),
      leaseExpiresAt: String(r.lease_expires_at),
      acquiredAt: String(r.acquired_at),
    }));
  }

  purgeExpired(): number {
    const res = this.db.prepare('DELETE FROM resource_locks WHERE lease_expires_at <= ?').run(new Date().toISOString());
    return Number(res.changes);
  }
}
