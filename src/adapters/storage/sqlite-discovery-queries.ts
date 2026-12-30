import type { DatabaseSync } from 'node:sqlite';
import type { DiscoveryRoundBucket, DiscoveryRoundRecord } from '../../contracts/discovery-types.js';

type Row = Record<string, unknown>;

function parseBuckets(raw: unknown): DiscoveryRoundBucket[] {
  if (typeof raw !== 'string') return [];
  try {
    const val = JSON.parse(raw);
    return Array.isArray(val)
      ? val.filter((b): b is DiscoveryRoundBucket => b === 'known' || b === 'followLeads' || b === 'serendipity')
      : [];
  } catch {
    return [];
  }
}

function mapRoundRow(r: Row): DiscoveryRoundRecord {
  return {
    id: String(r.id),
    dayKey: String(r.day_key),
    timezone: String(r.timezone ?? 'Asia/Shanghai'),
    startedAt: String(r.started_at),
    deadlineAt: String(r.deadline_at),
    usedCount: Number(r.used_count ?? 0),
    buckets: parseBuckets(r.buckets_json),
    status: String(r.status ?? 'active') as DiscoveryRoundRecord['status'],
    updatedAt: String(r.updated_at),
  };
}

export function listRoundsByDayQuery(db: DatabaseSync, dayKey: string): DiscoveryRoundRecord[] {
  return db
    .prepare(`SELECT * FROM discovery_rounds WHERE day_key = ? ORDER BY started_at ASC`)
    .all(dayKey)
    .map((r) => mapRoundRow(r as Row));
}

export function upsertRoundQuery(db: DatabaseSync, round: DiscoveryRoundRecord): DiscoveryRoundRecord {
  db.prepare(
    `INSERT INTO discovery_rounds (
       id, day_key, timezone, started_at, deadline_at, used_count, buckets_json, status, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       day_key = excluded.day_key, timezone = excluded.timezone, started_at = excluded.started_at,
       deadline_at = excluded.deadline_at, used_count = excluded.used_count,
       buckets_json = excluded.buckets_json, status = excluded.status, updated_at = excluded.updated_at`,
  ).run(
    round.id, round.dayKey, round.timezone, round.startedAt, round.deadlineAt,
    round.usedCount, JSON.stringify(round.buckets), round.status, round.updatedAt,
  );
  return mapRoundRow(db.prepare(`SELECT * FROM discovery_rounds WHERE id = ?`).get(round.id) as Row);
}

export function listBlockedSourceKeysQuery(db: DatabaseSync): string[] {
  return (
    db.prepare(
      `SELECT DISTINCT source_key FROM discovery_feedback
       WHERE scope IN ('user', 'kith') AND kind = 'block_source' AND source_key IS NOT NULL AND source_key != ''`,
    ).all() as Array<{ source_key?: unknown }>
  )
    .map((r) => String(r.source_key ?? '').trim())
    .filter(Boolean);
}

export function listShareCandidateIdsQuery(
  db: DatabaseSync,
  opts: { minScore?: number; limit?: number } = {},
): string[] {
  const minScore = opts.minScore ?? 35;
  const limit = Math.min(200, Math.max(1, opts.limit ?? 30));
  return (
    db.prepare(
      `SELECT r.id
       FROM discovery_records r
       WHERE r.status IN ('candidate', 'researching', 'ready', 'shared')
         AND r.score >= ?
         AND EXISTS (SELECT 1 FROM discovery_items i WHERE i.discovery_id = r.id)
         AND NOT EXISTS (
           SELECT 1 FROM discovery_deliveries d
           WHERE d.discovery_id = r.id AND d.destination_kind = 'main_chat'
             AND d.revision = r.revision AND d.status != 'failed'
         )
         AND (
           r.share_eligible = 1
           OR r.source_count >= 2
           OR (r.facts_json != '[]' AND r.facts_json != '')
           OR (r.kith_take IS NOT NULL AND trim(r.kith_take) != '')
         )
         AND NOT (
           EXISTS (SELECT 1 FROM discovery_items i WHERE i.discovery_id = r.id)
           AND NOT EXISTS (
             SELECT 1 FROM discovery_items i
             WHERE i.discovery_id = r.id
               AND COALESCE(i.source_key, i.source || ':' || i.account_scope) NOT IN (
                 SELECT source_key FROM discovery_feedback
                 WHERE scope IN ('user', 'kith') AND kind = 'block_source' AND source_key IS NOT NULL
               )
           )
         )
       ORDER BY r.score DESC, r.updated_at DESC
       LIMIT ?`,
    ).all(minScore, limit) as Array<{ id?: unknown }>
  ).map((r) => String(r.id));
}

export function listCreationCandidateIdsQuery(
  db: DatabaseSync,
  opts: { targetSlug: string; minScore?: number; limit?: number },
): string[] {
  const minScore = opts.minScore ?? 50;
  const limit = Math.min(200, Math.max(1, opts.limit ?? 20));
  return (
    db.prepare(
      `SELECT r.id
       FROM discovery_records r
       WHERE r.status IN ('candidate', 'researching', 'ready', 'shared')
         AND r.score >= ?
         AND EXISTS (SELECT 1 FROM discovery_items i WHERE i.discovery_id = r.id)
         AND NOT EXISTS (
           SELECT 1 FROM discovery_deliveries d
           WHERE d.discovery_id = r.id AND d.destination_kind = 'workstream_creation'
             AND d.destination_target = ? AND COALESCE(d.angle_key, 'default') = 'default'
         )
         AND (
           r.creation_eligible = 1
           OR (r.source_count >= 2 AND ((r.facts_json != '[]' AND r.facts_json != '') OR (r.kith_take IS NOT NULL AND trim(r.kith_take) != '')))
         )
       ORDER BY r.score DESC, r.updated_at DESC
       LIMIT ?`,
    ).all(minScore, opts.targetSlug, limit) as Array<{ id?: unknown }>
  ).map((r) => String(r.id));
}

export function releaseExpiredResearchQuery(db: DatabaseSync, nowIso: string): number {
  const res = db.prepare(
    `UPDATE discovery_records
     SET status = 'candidate', research_deadline_at = NULL, updated_at = ?
     WHERE status = 'researching'
       AND research_deadline_at IS NOT NULL
       AND research_deadline_at <= ?
       AND (facts_json = '[]' OR facts_json = '')
       AND (kith_take IS NULL OR trim(kith_take) = '')`,
  ).run(nowIso, nowIso);
  return Number(res.changes ?? 0);
}
