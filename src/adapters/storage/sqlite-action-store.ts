import type { DatabaseSync } from 'node:sqlite';
import { isTrustedEvidenceSource, isTrustedVerificationEvidence } from '../../contracts/external-action-types.js';
import type {
  ExternalActionFinishInput,
  ExternalActionListQuery,
  ExternalActionRecord,
  ExternalActionRepo,
  ExternalActionReserveResult,
  ExternalActionStatus,
} from '../../contracts/ports.js';
import {
  ensureActionLocksInTx,
  findLockedActionRowInTx,
  insertActionLocksInTx,
  releaseAndBackfillActionLocksInTx,
  UNVERIFIED_EXTERNAL_ACTION_SQL,
} from './sqlite-v32-schema.js';

const ACTION_ROWS = `SELECT external_actions.*, (SELECT CASE external_actions.status
  WHEN 'reserved' THEN CASE WHEN r.started_at IS NULL THEN 'reserved' ELSE 'sending' END
  WHEN 'uncertain' THEN 'unknown' ELSE external_actions.status END FROM mail_reservations r
  WHERE r.action_id=external_actions.id) AS dispatch_phase FROM external_actions`;

function mapActionRow(row: Record<string, unknown>): ExternalActionRecord {
  return {
    id: String(row.id),
    taskId: typeof row.task_id === 'string' ? row.task_id : undefined,
    attemptId: typeof row.attempt_id === 'string' && row.attempt_id ? row.attempt_id : undefined,
    scopeId: String(row.scope_id ?? 'main'),
    platform: String(row.platform),
    account: String(row.account),
    actionType: String(row.action_type),
    contentHash: String(row.content_hash),
    title: typeof row.title === 'string' ? row.title : undefined,
    targetHint: typeof row.target_hint === 'string' ? row.target_hint : undefined,
    targetKey: typeof row.target_key === 'string' ? row.target_key : undefined,
    publishIntentId: typeof row.publish_intent_id === 'string' ? row.publish_intent_id : undefined,
    evidenceSource: typeof row.evidence_source === 'string' ? row.evidence_source : undefined,
    status: String(row.status) as ExternalActionStatus,
    ...(typeof row.dispatch_phase === 'string' ? { dispatchPhase: row.dispatch_phase as ExternalActionRecord['dispatchPhase'] } : {}),
    externalId: typeof row.external_id === 'string' ? row.external_id : undefined,
    externalUrl: typeof row.external_url === 'string' ? row.external_url : undefined,
    note: typeof row.note === 'string' ? row.note : undefined,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function buildBlockedReason(existing: ExternalActionRecord): string {
  if (existing.status === 'confirmed') {
    const loc = existing.externalUrl || existing.externalId || 'no URL recorded';
    return `Already published/confirmed (${loc}); duplicate submit blocked.`;
  }
  if (existing.status === 'reserved') {
    return `Action is currently reserved/in-flight (id=${existing.id}); do not submit concurrently.`;
  }
  if (existing.status === 'failed_safe') {
    return `Previous submit reported failed_safe without trusted verification (id=${existing.id}); duplicate lock remains active until verified.`;
  }
  return `Previous submit ended with uncertain outcome (id=${existing.id}); verify on platform and reconcile before retrying.`;
}

export class SqliteActionStore implements ExternalActionRepo {
  constructor(private readonly db: DatabaseSync) {}

  reserve(
    entry: Omit<ExternalActionRecord, 'status' | 'externalId' | 'externalUrl' | 'note' | 'createdAt' | 'updatedAt'>,
    recordInTx?: (actionId: string) => void,
  ): ExternalActionReserveResult {
    const now = new Date().toISOString();
    const insStmt = this.db.prepare(
      `INSERT INTO external_actions
       (id, task_id, attempt_id, scope_id, platform, account, action_type, content_hash, title, target_hint, target_key, publish_intent_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
    );

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const active = findLockedActionRowInTx(this.db, entry);
      if (active) {
        this.db.exec('COMMIT;');
        const existing = mapActionRow(active);
        return {
          allowed: false,
          actionId: existing.id,
          status: existing.status,
          existing,
          reason: buildBlockedReason(existing),
        };
      }
      insStmt.run(
        entry.id,
        entry.taskId ?? null,
        entry.attemptId ?? null,
        entry.scopeId || 'main',
        entry.platform,
        entry.account,
        entry.actionType,
        entry.contentHash,
        entry.title ?? null,
        entry.targetHint ?? null,
        entry.targetKey ?? null,
        entry.publishIntentId ?? null,
        now,
        now,
      );
      insertActionLocksInTx(this.db, entry, now);
      recordInTx?.(entry.id);
      this.db.exec('COMMIT;');
      return { allowed: true, actionId: entry.id, status: 'reserved' };
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  finish(
    input: ExternalActionFinishInput,
    owner: { taskId: string; scopeId: string },
    expected: 'reserved' | 'uncertain',
    evidenceSource?: string,
  ): ExternalActionRecord | null {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const updated = this.finishInTx(input, owner, expected, evidenceSource);
      this.db.exec('COMMIT;');
      return updated;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  private finishInTx(
    input: ExternalActionFinishInput,
    owner: { taskId: string; scopeId: string },
    expected: 'reserved' | 'uncertain',
    evidenceSource?: string,
  ): ExternalActionRecord | null {
    const previous = this.getById(input.actionId);
    if (!previous || previous.scopeId !== owner.scopeId || !owner.taskId) return null;
    const trustedSource = isTrustedEvidenceSource(evidenceSource);
    if (previous.platform === 'email' && previous.actionType === 'send' && !trustedSource) return null;
    if (isTrustedVerificationEvidence(previous)) {
      const sameExtId = !input.externalId || input.externalId === previous.externalId;
      const sameExtUrl = !input.externalUrl || input.externalUrl === previous.externalUrl;
      if (trustedSource && input.status === previous.status && previous.taskId === owner.taskId && sameExtId && sameExtUrl) {
        return previous;
      }
      return null;
    }
    if (expected === 'reserved') {
      if (previous.status !== 'reserved' || previous.taskId !== owner.taskId) return null;
    } else {
      if (!input.note?.trim() || input.status === 'uncertain') return null;
      const canReconcile = previous.status === 'uncertain'
        || (trustedSource && (previous.status === 'confirmed' || previous.status === 'failed_safe'));
      if (!canReconcile) return null;
    }
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE external_actions
         SET status = ?, external_id = COALESCE(?, external_id), external_url = COALESCE(?, external_url),
             note = COALESCE(?, note), evidence_source = ?, updated_at = ?
         WHERE id = ? AND status = ? AND task_id IS ? AND scope_id = ? AND updated_at = ?`,
      )
      .run(
        input.status,
        input.externalId ?? null,
        input.externalUrl ?? null,
        input.note ?? null,
        evidenceSource ?? null,
        now,
        input.actionId,
        previous.status,
        previous.taskId ?? null,
        owner.scopeId,
        previous.updatedAt,
      );
    if (res.changes === 0) return null;
    const updated = this.getById(input.actionId);
    if (!updated) return null;
    if (updated.status === 'failed_safe' && trustedSource) {
      releaseAndBackfillActionLocksInTx(this.db, updated, now);
    } else {
      ensureActionLocksInTx(this.db, updated, now);
    }
    return updated;
  }

  getById(actionId: string): ExternalActionRecord | null {
    const row = this.db.prepare(`${ACTION_ROWS} WHERE id = ?`).get(actionId) as Record<string, unknown> | undefined;
    return row ? mapActionRow(row) : null;
  }

  listRecent(query: ExternalActionListQuery = {}): ExternalActionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const filters: Array<[string, string | undefined]> = [
      ['task_id = ?', query.taskId],
      ['scope_id = ?', query.scopeId],
      ['platform = ?', query.platform?.trim().toLowerCase()],
      ['account = ?', query.account?.trim().toLowerCase()],
      ['status = ?', query.status],
    ];
    for (const [clause, val] of filters) {
      if (!val) continue;
      clauses.push(clause);
      params.push(val);
    }
    if (query.statuses?.length) {
      clauses.push(`status IN (${query.statuses.map(() => '?').join(', ')})`);
      params.push(...query.statuses);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(Math.min(100, Math.max(1, query.limit ?? 30)));
    return this.db
      .prepare(`${ACTION_ROWS} ${where} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...params)
      .map((r) => mapActionRow(r as Record<string, unknown>));
  }

  listByTask(taskId: string): ExternalActionRecord[] {
    return this.db
      .prepare(`${ACTION_ROWS} WHERE task_id = ? ORDER BY created_at ASC, rowid ASC`)
      .all(taskId)
      .map((r) => mapActionRow(r as Record<string, unknown>));
  }

  listUnverifiedByScope(scopeId: string): ExternalActionRecord[] {
    return this.db
      .prepare(`${ACTION_ROWS} WHERE scope_id = ? AND ${UNVERIFIED_EXTERNAL_ACTION_SQL} ORDER BY updated_at DESC, rowid DESC`)
      .all(scopeId)
      .map((r) => mapActionRow(r as Record<string, unknown>));
  }

  markTaskReservedUncertain(taskId: string, note: string): ExternalActionRecord[] {
    return this.transitionReserved("WHERE task_id = ? AND status = 'reserved'", [taskId], note);
  }

  markAllReservedUncertain(note: string): ExternalActionRecord[] {
    return this.transitionReserved("WHERE status = 'reserved'", [], note);
  }

  private transitionReserved(whereSql: string, params: string[], note: string): ExternalActionRecord[] {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // A reserved-but-not-dispatched controlled email provably never crossed the SMTP boundary.
      const safeMailWhere = `${whereSql} AND EXISTS (SELECT 1 FROM mail_reservations r WHERE r.action_id=external_actions.id AND r.started_at IS NULL)`;
      const safeMailRows = this.db
        .prepare(`SELECT * FROM external_actions ${safeMailWhere}`)
        .all(...params) as Array<Record<string, unknown>>;
      if (safeMailRows.length > 0) {
        this.db
          .prepare(`UPDATE external_actions SET status='failed_safe', evidence_source='adapter', note='Mail not committed to SMTP', updated_at=? ${safeMailWhere}`)
          .run(now, ...params);
        for (const row of safeMailRows) {
          releaseAndBackfillActionLocksInTx(this.db, mapActionRow(row), now);
        }
      }
      const rows = this.db.prepare(`SELECT * FROM external_actions ${whereSql}`).all(...params) as Array<Record<string, unknown>>;
      if (rows.length === 0) {
        this.db.exec('COMMIT;');
        return [];
      }
      this.db
        .prepare(`UPDATE external_actions SET status = 'uncertain', note = COALESCE(note, ?), updated_at = ? ${whereSql}`)
        .run(note, now, ...params);
      const ids = rows.map((r) => String(r.id));
      const placeholders = ids.map(() => '?').join(', ');
      const updated = this.db
        .prepare(`SELECT * FROM external_actions WHERE id IN (${placeholders})`)
        .all(...ids)
        .map((r) => mapActionRow(r as Record<string, unknown>));
      this.db.exec('COMMIT;');
      return updated;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }
}
