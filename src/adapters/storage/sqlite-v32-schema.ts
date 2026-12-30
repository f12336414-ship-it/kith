import type { DatabaseSync } from 'node:sqlite';
import { TRUSTED_EVIDENCE_SOURCES } from '../../contracts/external-action-types.js';

export const TRUSTED_EVIDENCE_SOURCES_SQL = TRUSTED_EVIDENCE_SOURCES.map((s) => `'${s}'`).join(', ');

const UNTRUSTED_FAILED_SAFE_SQL =
  `status = 'failed_safe' AND (evidence_source IS NULL OR evidence_source NOT IN (${TRUSTED_EVIDENCE_SOURCES_SQL}))`;

export const BLOCKING_EXTERNAL_ACTION_SQL =
  `(status IN ('reserved', 'uncertain', 'confirmed') OR (${UNTRUSTED_FAILED_SAFE_SQL}))`;

export const UNVERIFIED_EXTERNAL_ACTION_SQL =
  `(status IN ('reserved', 'uncertain') OR (status IN ('confirmed', 'failed_safe') AND (evidence_source IS NULL OR evidence_source NOT IN (${TRUSTED_EVIDENCE_SOURCES_SQL}))))`;

function dedupeUntrustedFailedSafeByColumn(
  db: DatabaseSync,
  column: 'content_hash' | 'target_key' | 'publish_intent_id',
  nullable: boolean,
): void {
  const selfNotNull = nullable ? `AND external_actions.${column} IS NOT NULL` : '';
  const otherNotNull = nullable ? `AND other.${column} IS NOT NULL` : '';
  db.exec(`
    DELETE FROM external_actions
    WHERE ${UNTRUSTED_FAILED_SAFE_SQL}
      ${selfNotNull}
      AND NOT EXISTS (SELECT 1 FROM mail_reservations r WHERE r.action_id = external_actions.id)
      AND EXISTS (
        SELECT 1 FROM external_actions other
        WHERE other.rowid != external_actions.rowid
          AND other.platform = external_actions.platform
          AND other.account = external_actions.account
          AND other.action_type = external_actions.action_type
          AND other.${column} = external_actions.${column}
          ${otherNotNull}
          AND (
            other.status IN ('reserved', 'uncertain', 'confirmed')
            OR (
              other.status = 'failed_safe'
              AND (other.evidence_source IS NULL OR other.evidence_source NOT IN (${TRUSTED_EVIDENCE_SOURCES_SQL}))
              AND (other.updated_at > external_actions.updated_at
                OR (other.updated_at = external_actions.updated_at AND other.rowid > external_actions.rowid))
            )
          )
      );
  `);
}

export function applyTrustedExternalActionDedupMigration(db: DatabaseSync): void {
  dedupeUntrustedFailedSafeByColumn(db, 'publish_intent_id', true);
  dedupeUntrustedFailedSafeByColumn(db, 'target_key', true);
  dedupeUntrustedFailedSafeByColumn(db, 'content_hash', false);
  db.exec(`
    DROP INDEX IF EXISTS idx_external_actions_active;
    DROP INDEX IF EXISTS idx_external_actions_target_key;
    DROP INDEX IF EXISTS idx_external_actions_publish_intent;
    CREATE UNIQUE INDEX idx_external_actions_active
      ON external_actions(platform, account, action_type, content_hash)
      WHERE ${BLOCKING_EXTERNAL_ACTION_SQL};
    CREATE UNIQUE INDEX idx_external_actions_target_key
      ON external_actions(platform, account, action_type, target_key)
      WHERE target_key IS NOT NULL AND ${BLOCKING_EXTERNAL_ACTION_SQL};
    CREATE UNIQUE INDEX idx_external_actions_publish_intent
      ON external_actions(platform, account, action_type, publish_intent_id)
      WHERE publish_intent_id IS NOT NULL AND ${BLOCKING_EXTERNAL_ACTION_SQL};
  `);
}
