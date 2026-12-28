import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  LocalExecutionConstraint,
  LocalExecutionConstraintEffect,
  LocalExecutionConstraintInput,
  LocalExecutionConstraintRepo,
} from '../../contracts/memory-constraints.js';

function mapRow(r: Record<string, unknown>): LocalExecutionConstraint {
  const effect: LocalExecutionConstraintEffect = r.effect === 'forbid' ? 'forbid' : 'ask';
  return {
    id: String(r.id),
    scopeKey: String(r.scope_key),
    actionKey: String(r.action_key),
    effect,
    sourceText: String(r.source_text),
    ...(r.source_message_id ? { sourceMessageId: String(r.source_message_id) } : {}),
    ...(r.mail_target_json ? { mailTarget: JSON.parse(String(r.mail_target_json)) } : {}),
    createdAt: String(r.created_at),
    ...(typeof r.revoked_at === 'string' && r.revoked_at ? { revokedAt: r.revoked_at } : {}),
  };
}

export class SqliteLocalConstraints implements LocalExecutionConstraintRepo {
  constructor(private readonly db: DatabaseSync) {}

  upsert(input: LocalExecutionConstraintInput): LocalExecutionConstraint {
    const scopeKey = input.scopeKey.trim() || 'global';
    const actionKey = input.actionKey.trim() || 'general';
    const effect: LocalExecutionConstraintEffect = input.effect === 'forbid' ? 'forbid' : 'ask';
    const sourceText = input.sourceText.trim();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const mailTarget = input.mailTarget ? JSON.stringify(input.mailTarget) : null;

    // A retry of a previously revoked chat turn cannot reinstate its constraint.
    if (input.sourceMessageId) {
      const original = this.db.prepare(
        'SELECT * FROM local_execution_constraints WHERE source_message_id = ? AND scope_key = ? AND action_key = ? AND effect = ? AND mail_target_json IS ?'
      ).get(input.sourceMessageId, scopeKey, actionKey, effect, mailTarget) as Record<string, unknown> | undefined;
      if (original) return mapRow(original);
    }
    if (!input.id) {
      const dup = this.db.prepare(
        `SELECT * FROM local_execution_constraints
         WHERE revoked_at IS NULL AND scope_key = ? AND action_key = ? AND effect = ? AND source_text = ? AND mail_target_json IS ?
         ORDER BY created_at DESC LIMIT 1`
      ).get(scopeKey, actionKey, effect, sourceText, mailTarget) as Record<string, unknown> | undefined;
      if (dup) return mapRow(dup);
    }

    const id = input.id?.trim() || `lec_${randomUUID()}`;
    this.db.prepare(
      `INSERT INTO local_execution_constraints (id, scope_key, action_key, effect, source_text, created_at, source_message_id, mail_target_json, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         scope_key = excluded.scope_key,
         action_key = excluded.action_key,
         effect = CASE WHEN local_execution_constraints.effect = 'forbid' THEN 'forbid' ELSE excluded.effect END,
         source_text = excluded.source_text,
         mail_target_json = excluded.mail_target_json,
         revoked_at = NULL`
    ).run(id, scopeKey, actionKey, effect, sourceText, createdAt, input.sourceMessageId ?? null, mailTarget);

    const row = this.db.prepare('SELECT * FROM local_execution_constraints WHERE id = ?').get(id) as Record<string, unknown>;
    return mapRow(row);
  }

  listActive(): LocalExecutionConstraint[] {
    const rows = this.db.prepare(
      'SELECT * FROM local_execution_constraints WHERE revoked_at IS NULL ORDER BY created_at DESC, rowid DESC'
    ).all() as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  listAll(includeRevoked = true): LocalExecutionConstraint[] {
    if (!includeRevoked) return this.listActive();
    const rows = this.db.prepare(
      'SELECT * FROM local_execution_constraints ORDER BY created_at DESC, rowid DESC'
    ).all() as Array<Record<string, unknown>>;
    return rows.map(mapRow);
  }

  revoke(id: string, revokedAt = new Date().toISOString()): boolean {
    const res = this.db.prepare(
      'UPDATE local_execution_constraints SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
    ).run(revokedAt, id);
    return Number(res.changes ?? 0) > 0;
  }
}
