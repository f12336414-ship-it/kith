import type { DatabaseSync } from 'node:sqlite';
import type { HumanEventDecision } from '../../contracts/monitoring-types.js';
import { TRUSTED_EVIDENCE_SOURCES_SQL } from './sqlite-v32-schema.js';

const COUNT_KEY_RE = /^(.+):count:(\d+)$/;
const POST_COUNT_KEY_RE = /^([^:]+):post:([^:]+):count:(\d+)$/i;

function matchesPostRef(postId: string, ...values: Array<unknown>): boolean {
  const esc = postId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[/#?=&:])${esc}(?:$|[/#?=&:.])`);
  return values.some((v) => typeof v === 'string' && re.test(v));
}

function readCountDelta(payloadJson: string): number {
  try {
    const p = JSON.parse(payloadJson) as { previousCount?: unknown; feedbackCount?: unknown };
    return typeof p.previousCount === 'number' && typeof p.feedbackCount === 'number'
      ? Math.max(0, p.feedbackCount - p.previousCount) : 0;
  } catch {
    return 0;
  }
}

/**
 * Reconcile stuck post-count `needs_check` rows when a trusted confirmed reply
 * exists for the exact post after discovery OR accounts for a self-echo increment.
 */
function reconcilePostCountNeedsCheckInTx(db: DatabaseSync, now = new Date().toISOString()): number {
  const pending = db.prepare(
    `SELECT id, target_slug, platform, business_key, payload_json, discovered_at FROM event_inbox
     WHERE target_slug IS NOT NULL AND status = 'needs_check' AND business_key LIKE '%:post:%:count:%'`
  ).all() as Array<{ id: string; target_slug: string; platform: string | null; business_key: string; payload_json: string; discovered_at: string }>;
  if (pending.length === 0) return 0;

  const listActs = db.prepare(
    `SELECT id, target_hint, external_url, updated_at FROM external_actions
     WHERE scope_id = ? AND lower(platform) = lower(?) AND status = 'confirmed'
       AND evidence_source IN (${TRUSTED_EVIDENCE_SOURCES_SQL})
       AND action_type IN ('reply', 'comment_reply', 'reply_comment') AND external_url LIKE 'http%'
     ORDER BY updated_at DESC LIMIT 40`
  );
  const resolveStmt = db.prepare(
    `UPDATE event_inbox
     SET status = 'verified', external_action_id = ?, settlement_reason = ?,
         resolved_at = COALESCE(resolved_at, ?), updated_at = ?
     WHERE id = ? AND status = 'needs_check'`
  );

  let updated = 0;
  for (const ev of pending) {
    const post = POST_COUNT_KEY_RE.exec(ev.business_key);
    const plat = ev.platform || post?.[1];
    const postId = post?.[2];
    if (!plat || !postId) continue;
    const discMs = Date.parse(ev.discovered_at);
    const acts = listActs.all('ws:' + ev.target_slug, plat) as Array<{ id: string; target_hint: string | null; external_url: string | null; updated_at: string }>;
    const matched = acts.filter((a) => matchesPostRef(postId, a.external_url, a.target_hint));
    if (matched.length === 0) continue;

    const afterReply = matched.find((a) => Number.isFinite(discMs) && Date.parse(a.updated_at) >= discMs - 5_000);
    if (afterReply) {
      updated += Number(resolveStmt.run(afterReply.id, 'confirmed_reply_post_match', now, now, ev.id).changes);
      continue;
    }
    const delta = readCountDelta(ev.payload_json);
    const echoes = matched.filter((a) => {
      const at = Date.parse(a.updated_at);
      return Number.isFinite(at) && Number.isFinite(discMs) && at >= discMs - 15 * 60_000 && at <= discMs + 5_000;
    });
    if (delta > 0 && delta <= echoes.length) {
      updated += Number(resolveStmt.run(echoes[0].id, 'confirmed_self_echo', now, now, ev.id).changes);
    }
  }
  return updated;
}

/**
 * Deterministically settle older lower-count `needs_check` rows for the same post
 * once a higher monotonic `:count:N` event on that post has already been verified.
 */
export function supersedeStaleCountEventsInTx(db: DatabaseSync, now = new Date().toISOString()): number {
  let updated = reconcilePostCountNeedsCheckInTx(db, now);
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
  if (staleCandidates.length === 0) return updated;

  const stmt = db.prepare(
    `UPDATE event_inbox
     SET status = 'verified', settlement_reason = 'superseded_by_newer_verified_count',
         resolved_at = COALESCE(resolved_at, ?), updated_at = ?
     WHERE id = ? AND status = 'needs_check'`
  );
  for (const cand of staleCandidates) {
    const verifiedMax = maxVerified.get(cand.groupKey);
    if (verifiedMax !== undefined && cand.count < verifiedMax) {
      updated += Number(stmt.run(now, now, cand.id).changes);
    }
  }
  return updated;
}

export function resolveHumanCheckInTx(
  db: DatabaseSync,
  slug: string,
  eventId: string,
  decision: HumanEventDecision,
  note?: string,
  now = new Date().toISOString(),
): Record<string, unknown> | null {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const row = db.prepare(
      `SELECT id FROM event_inbox WHERE id = ? AND lower(target_slug) = lower(?) AND status = 'needs_check'`,
    ).get(eventId, slug) as { id?: string } | undefined;
    if (!row?.id) {
      db.exec('COMMIT;');
      return null;
    }
    const cleanNote = note?.trim().slice(0, 240) || undefined;
    if (decision === 'queued') {
      db.prepare(
        `UPDATE event_inbox
         SET status = 'queued', task_id = NULL, last_error = NULL, settlement_reason = 'human_requeued', resolved_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'needs_check'`,
      ).run(now, eventId);
    } else if (decision === 'verified') {
      db.prepare(
        `UPDATE event_inbox
         SET status = 'verified', last_error = NULL, settlement_reason = 'human_verified', resolved_at = ?, updated_at = ?
         WHERE id = ? AND status = 'needs_check'`,
      ).run(now, now, eventId);
      supersedeStaleCountEventsInTx(db, now);
    } else {
      db.prepare(
        `UPDATE event_inbox
         SET status = 'failed', last_error = ?, settlement_reason = 'human_dismissed', resolved_at = ?, updated_at = ?
         WHERE id = ? AND status = 'needs_check'`,
      ).run(cleanNote || '人工核实后忽略', now, now, eventId);
      supersedeStaleCountEventsInTx(db, now);
    }
    const updated = db.prepare(`SELECT * FROM event_inbox WHERE id = ?`).get(eventId) as Record<string, unknown> | undefined;
    db.exec('COMMIT;');
    return updated ?? null;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}
