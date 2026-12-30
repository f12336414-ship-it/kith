import type { DatabaseSync } from 'node:sqlite';
import { TRUSTED_EVIDENCE_SOURCES } from '../../contracts/external-action-types.js';

export const TRUSTED_EVIDENCE_SOURCES_SQL = TRUSTED_EVIDENCE_SOURCES.map((s) => `'${s}'`).join(', ');

const UNTRUSTED_FAILED_SAFE_SQL =
  `status = 'failed_safe' AND (evidence_source IS NULL OR evidence_source NOT IN (${TRUSTED_EVIDENCE_SOURCES_SQL}))`;

export const BLOCKING_EXTERNAL_ACTION_SQL =
  `(status IN ('reserved', 'uncertain', 'confirmed') OR (${UNTRUSTED_FAILED_SAFE_SQL}))`;

export const UNVERIFIED_EXTERNAL_ACTION_SQL =
  `(status IN ('reserved', 'uncertain') OR (status IN ('confirmed', 'failed_safe') AND (evidence_source IS NULL OR evidence_source NOT IN (${TRUSTED_EVIDENCE_SOURCES_SQL}))))`;

const BLOCKING_PRIORITY_ORDER_SQL =
  `CASE WHEN status IN ('reserved', 'uncertain', 'confirmed') THEN 0 ELSE 1 END ASC, updated_at DESC, rowid DESC`;

export type ExternalActionLockKind = 'content_hash' | 'target_key' | 'publish_intent_id';

export interface ExternalActionLockTarget {
  id: string;
  platform: string;
  account: string;
  actionType: string;
  contentHash: string;
  targetKey?: string;
  publishIntentId?: string;
}

const LOCK_COLUMN_BY_KIND: Record<ExternalActionLockKind, 'content_hash' | 'target_key' | 'publish_intent_id'> = {
  content_hash: 'content_hash',
  target_key: 'target_key',
  publish_intent_id: 'publish_intent_id',
};

export function collectActionLockKeys(
  target: Pick<ExternalActionLockTarget, 'contentHash' | 'targetKey' | 'publishIntentId'>,
): Array<{ kind: ExternalActionLockKind; key: string }> {
  const keys: Array<{ kind: ExternalActionLockKind; key: string }> = [];
  if (target.publishIntentId) keys.push({ kind: 'publish_intent_id', key: target.publishIntentId });
  if (target.targetKey) keys.push({ kind: 'target_key', key: target.targetKey });
  if (target.contentHash) keys.push({ kind: 'content_hash', key: target.contentHash });
  return keys;
}

export function findLockedActionRowInTx(
  db: DatabaseSync,
  target: Pick<ExternalActionLockTarget, 'platform' | 'account' | 'actionType' | 'contentHash' | 'targetKey' | 'publishIntentId'>,
): Record<string, unknown> | undefined {
  const stmt = db.prepare(
    `SELECT external_actions.*
     FROM external_action_locks l
     JOIN external_actions ON external_actions.id = l.action_id
     WHERE l.platform = ? AND l.account = ? AND l.action_type = ? AND l.lock_kind = ? AND l.lock_key = ?
     LIMIT 1`,
  );
  for (const { kind, key } of collectActionLockKeys(target)) {
    const row = stmt.get(target.platform, target.account, target.actionType, kind, key) as Record<string, unknown> | undefined;
    if (row) return row;
  }
  return undefined;
}

export function insertActionLocksInTx(
  db: DatabaseSync,
  target: ExternalActionLockTarget,
  now: string,
): void {
  const stmt = db.prepare(
    `INSERT INTO external_action_locks
     (platform, account, action_type, lock_kind, lock_key, action_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const { kind, key } of collectActionLockKeys(target)) {
    stmt.run(target.platform, target.account, target.actionType, kind, key, target.id, now);
  }
}

export function ensureActionLocksInTx(
  db: DatabaseSync,
  target: ExternalActionLockTarget,
  now: string,
): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO external_action_locks
     (platform, account, action_type, lock_kind, lock_key, action_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const { kind, key } of collectActionLockKeys(target)) {
    stmt.run(target.platform, target.account, target.actionType, kind, key, target.id, now);
  }
}

function backfillSingleLockInTx(
  db: DatabaseSync,
  scope: Pick<ExternalActionLockTarget, 'platform' | 'account' | 'actionType'>,
  kind: ExternalActionLockKind,
  key: string,
  now: string,
): void {
  const col = LOCK_COLUMN_BY_KIND[kind];
  const candidate = db.prepare(
    `SELECT id FROM external_actions
     WHERE platform = ? AND account = ? AND action_type = ? AND ${col} = ?
       AND ${BLOCKING_EXTERNAL_ACTION_SQL}
     ORDER BY ${BLOCKING_PRIORITY_ORDER_SQL}
     LIMIT 1`,
  ).get(scope.platform, scope.account, scope.actionType, key) as { id: string } | undefined;
  if (!candidate) return;
  db.prepare(
    `INSERT OR IGNORE INTO external_action_locks
     (platform, account, action_type, lock_kind, lock_key, action_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(scope.platform, scope.account, scope.actionType, kind, key, candidate.id, now);
}

export function releaseAndBackfillActionLocksInTx(
  db: DatabaseSync,
  action: ExternalActionLockTarget,
  now: string,
): void {
  const held = db.prepare(
    `SELECT lock_kind, lock_key FROM external_action_locks WHERE action_id = ?`,
  ).all(action.id) as Array<{ lock_kind: ExternalActionLockKind; lock_key: string }>;
  if (held.length === 0) return;
  db.prepare(`DELETE FROM external_action_locks WHERE action_id = ?`).run(action.id);
  for (const row of held) {
    if (!(row.lock_kind in LOCK_COLUMN_BY_KIND)) continue;
    backfillSingleLockInTx(db, action, row.lock_kind, row.lock_key, now);
  }
}

export function applyTrustedExternalActionDedupMigration(db: DatabaseSync): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_external_actions_active;
    DROP INDEX IF EXISTS idx_external_actions_target_key;
    DROP INDEX IF EXISTS idx_external_actions_publish_intent;
    CREATE TABLE IF NOT EXISTS external_action_locks (
      platform TEXT NOT NULL,
      account TEXT NOT NULL,
      action_type TEXT NOT NULL,
      lock_kind TEXT NOT NULL CHECK (lock_kind IN ('content_hash', 'target_key', 'publish_intent_id')),
      lock_key TEXT NOT NULL,
      action_id TEXT NOT NULL REFERENCES external_actions(id),
      created_at TEXT NOT NULL,
      PRIMARY KEY (platform, account, action_type, lock_kind, lock_key)
    );
    CREATE INDEX IF NOT EXISTS idx_external_action_locks_action ON external_action_locks(action_id);
    CREATE INDEX IF NOT EXISTS idx_external_actions_scope_unverified
      ON external_actions(scope_id, updated_at DESC)
      WHERE ${UNVERIFIED_EXTERNAL_ACTION_SQL};
  `);
  const blockingRows = db.prepare(
    `SELECT id, platform, account, action_type, content_hash, target_key, publish_intent_id, created_at
     FROM external_actions
     WHERE ${BLOCKING_EXTERNAL_ACTION_SQL}
     ORDER BY ${BLOCKING_PRIORITY_ORDER_SQL}`,
  ).all() as Array<Record<string, unknown>>;
  for (const row of blockingRows) {
    ensureActionLocksInTx(
      db,
      {
        id: String(row.id),
        platform: String(row.platform),
        account: String(row.account),
        actionType: String(row.action_type),
        contentHash: String(row.content_hash),
        targetKey: typeof row.target_key === 'string' ? row.target_key : undefined,
        publishIntentId: typeof row.publish_intent_id === 'string' ? row.publish_intent_id : undefined,
      },
      String(row.created_at),
    );
  }
}
