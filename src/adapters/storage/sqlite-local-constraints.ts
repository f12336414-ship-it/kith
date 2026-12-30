import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { RULES } from '../../contracts/permissions.js';
import { normalizeScopeId } from '../../contracts/context-types.js';
import type {
  LocalExecutionConstraint,
  ExactConstraintTarget,
  LocalExecutionConstraintEffect,
  LocalExecutionConstraintInput,
  LocalExecutionConstraintRepo,
} from '../../contracts/memory-constraints.js';

// A malformed stored selector must not silently erase a restriction.
function parseExactTarget(raw: unknown, actionKey: unknown, scopeKey: unknown): ExactConstraintTarget | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new Error('Invalid stored execution policy target');
  const value = JSON.parse(raw) as Record<string, unknown> | null;
  const validSelector = (item: unknown, exclusion: boolean) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const row = item as Record<string, unknown>;
    return Object.keys(row).every(key => (exclusion ? ['scopeId','platform','account'] : ['rule','platform','account','excluded']).includes(key))
      && (!exclusion || typeof row.scopeId === 'string' && normalizeScopeId(row.scopeId) === row.scopeId && Boolean(row.scopeId))
      && (row.platform === undefined || typeof row.platform === 'string' && Boolean(row.platform))
      && (row.account === undefined || typeof row.account === 'string' && Boolean(row.account) && Boolean(row.platform));
  };
  const baseScope = scopeKey === 'global' ? undefined : scopeKey;
  const isNarrower = (row: Record<string, unknown>) => validSelector(row,true)
    && (!baseScope || row.scopeId === baseScope) && (!value?.platform || row.platform === value.platform)
    && (!value?.account || row.account === value.account)
    && (row.scopeId !== baseScope || row.platform !== value?.platform || row.account !== value?.account);
  if (!value || !validSelector(value,false) || typeof value.rule !== 'string' || value.rule !== actionKey
      || !Object.hasOwn(RULES,value.rule) || (baseScope !== undefined && (typeof baseScope !== 'string' || normalizeScopeId(baseScope) !== baseScope))
      || value.excluded !== undefined && (!Array.isArray(value.excluded) || !value.excluded.every(row => isNarrower(row)))) {
    throw new Error('Invalid stored execution policy target');
  }
  return value as unknown as ExactConstraintTarget;
}

function mapRow(r: Record<string, unknown>): LocalExecutionConstraint {
  const effect: LocalExecutionConstraintEffect = r.effect === 'forbid' ? 'forbid' : 'ask';
  const exactTarget = parseExactTarget(r.exact_target_json,r.action_key,r.scope_key);
  return {
    id: String(r.id),
    scopeKey: String(r.scope_key),
    actionKey: String(r.action_key),
    effect,
    sourceText: String(r.source_text),
    ...(r.source_message_id ? { sourceMessageId: String(r.source_message_id) } : {}),
    ...(r.mail_target_json ? { mailTarget: JSON.parse(String(r.mail_target_json)) } : {}),
    ...(exactTarget ? { exactTarget } : {}),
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
    const exactTarget = input.exactTarget ? JSON.stringify(input.exactTarget) : null;

    // A retry of a previously revoked chat turn cannot reinstate its constraint.
    if (input.sourceMessageId) {
      const original = this.db.prepare(
        'SELECT * FROM local_execution_constraints WHERE source_message_id = ? AND scope_key = ? AND action_key = ? AND effect = ? AND mail_target_json IS ? AND exact_target_json IS ?'
      ).get(input.sourceMessageId, scopeKey, actionKey, effect, mailTarget, exactTarget) as Record<string, unknown> | undefined;
      if (original) return mapRow(original);
    }
    if (!input.id) {
      const dup = this.db.prepare(
        `SELECT * FROM local_execution_constraints
         WHERE revoked_at IS NULL AND scope_key = ? AND action_key = ? AND effect = ? AND source_text = ? AND mail_target_json IS ? AND exact_target_json IS ?
         ORDER BY created_at DESC LIMIT 1`
      ).get(scopeKey, actionKey, effect, sourceText, mailTarget, exactTarget) as Record<string, unknown> | undefined;
      if (dup) return mapRow(dup);
    }

    const id = input.id?.trim() || `lec_${randomUUID()}`;
    this.db.prepare(
      `INSERT INTO local_execution_constraints (id, scope_key, action_key, effect, source_text, created_at, source_message_id, mail_target_json, exact_target_json, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         scope_key = excluded.scope_key,
         action_key = excluded.action_key,
         effect = CASE WHEN local_execution_constraints.effect = 'forbid' THEN 'forbid' ELSE excluded.effect END,
         source_text = excluded.source_text,
         mail_target_json = excluded.mail_target_json,
         exact_target_json = excluded.exact_target_json,
         revoked_at = NULL`
    ).run(id, scopeKey, actionKey, effect, sourceText, createdAt, input.sourceMessageId ?? null, mailTarget, exactTarget);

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
