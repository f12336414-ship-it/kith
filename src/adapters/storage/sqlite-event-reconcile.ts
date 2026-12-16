import type { DatabaseSync } from 'node:sqlite';

const COUNT_KEY_RE = /^(.+):count:(\d+)$/;

/**
 * Deterministically settle older lower-count `needs_check` rows for the same post
 * once a higher monotonic `:count:N` event on that post has already been verified.
 */
export function supersedeStaleCountEventsInTx(db: DatabaseSync, now = new Date().toISOString()): number {
  const rows = db.prepare(
    `SELECT id, target_slug, business_key, status FROM event_inbox
     WHERE target_slug IS NOT NULL AND business_key LIKE '%:count:%' AND status IN ('verified', 'needs_check')`
  ).all() as Array<{ id: string; target_slug: string; business_key: string; status: string }>;

  const maxVerified = new Map<string, number>();
  const staleCandidates: Array<{ id: string; groupKey: string; count: number }> = [];
  for (const row of rows) {
    const match = COUNT_KEY_RE.exec(row.business_key);
    if (!match) continue;
    const count = Number.parseInt(match[2], 10);
    const groupKey = `${row.target_slug}\0${match[1]}`;
    if (row.status === 'verified') {
      const prev = maxVerified.get(groupKey) ?? -1;
      if (count > prev) maxVerified.set(groupKey, count);
    } else {
      staleCandidates.push({ id: row.id, groupKey, count });
    }
  }
  if (staleCandidates.length === 0) return 0;

  const stmt = db.prepare(
    `UPDATE event_inbox
     SET status = 'verified', settlement_reason = 'superseded_by_newer_verified_count',
         resolved_at = COALESCE(resolved_at, ?), updated_at = ?
     WHERE id = ? AND status = 'needs_check'`
  );
  let updated = 0;
  for (const cand of staleCandidates) {
    const verifiedMax = maxVerified.get(cand.groupKey);
    if (verifiedMax !== undefined && cand.count < verifiedMax) {
      updated += Number(stmt.run(now, now, cand.id).changes);
    }
  }
  return updated;
}
