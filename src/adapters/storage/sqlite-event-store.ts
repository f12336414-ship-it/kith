import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  EventInboxRecord,
  EventInboxRepo,
  EventInboxStatus,
  EventPriority,
  IngestEventInput,
} from '../../contracts/ports.js';

export function mapEventRow(row: Record<string, unknown>): EventInboxRecord {
  return {
    id: String(row.id),
    source: String(row.source),
    sourceAccount: String(row.source_account),
    eventType: String(row.event_type),
    platform: typeof row.platform === 'string' ? row.platform : undefined,
    rawEventId: String(row.raw_event_id),
    businessKey: typeof row.business_key === 'string' ? row.business_key : undefined,
    targetSlug: typeof row.target_slug === 'string' ? row.target_slug : undefined,
    planId: typeof row.plan_id === 'string' ? row.plan_id : undefined,
    priority: Number(row.priority ?? 1) as EventPriority,
    title: String(row.title),
    summary: String(row.summary),
    payloadJson: String(row.payload_json),
    status: String(row.status) as EventInboxStatus,
    taskId: typeof row.task_id === 'string' ? row.task_id : undefined,
    externalActionId: typeof row.external_action_id === 'string' ? row.external_action_id : undefined,
    attempts: Number(row.attempts ?? 0),
    lastError: typeof row.last_error === 'string' ? row.last_error : undefined,
    discoveredAt: String(row.discovered_at),
    dispatchedAt: typeof row.dispatched_at === 'string' ? row.dispatched_at : undefined,
    resolvedAt: typeof row.resolved_at === 'string' ? row.resolved_at : undefined,
    updatedAt: String(row.updated_at),
  };
}

export function ingestEventInTx(
  db: DatabaseSync,
  input: IngestEventInput,
  now = new Date().toISOString()
): { record: EventInboxRecord; deduplicated: boolean } {
  const targetSlug = input.targetSlug?.trim() || undefined;
  const rawHit = db.prepare(
    `SELECT * FROM event_inbox WHERE source = ? AND source_account = ? AND raw_event_id = ? AND COALESCE(target_slug, '') = ? LIMIT 1`
  ).get(input.source, input.sourceAccount, input.rawEventId, targetSlug ?? '') as Record<string, unknown> | undefined;
  if (rawHit) return { record: mapEventRow(rawHit), deduplicated: true };

  const bizKey = input.businessKey?.trim() || undefined;
  const bizDup = bizKey && targetSlug
    ? db.prepare(
        `SELECT * FROM event_inbox
         WHERE target_slug = ? AND business_key = ?
           AND status IN ('discovered', 'queued', 'dispatched', 'verified', 'needs_check')
         LIMIT 1`
      ).get(targetSlug, bizKey) as Record<string, unknown> | undefined
    : undefined;

  const id = `evt_${randomUUID().slice(0, 12)}`;
  const status: EventInboxStatus = bizDup ? 'deduplicated' : targetSlug ? 'queued' : 'discovered';
  const payloadJson = JSON.stringify(input.payload ?? {});
  db.prepare(
    `INSERT INTO event_inbox (
      id, source, source_account, event_type, platform, raw_event_id, business_key,
      target_slug, plan_id, priority, title, summary, payload_json, status,
      attempts, discovered_at, resolved_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).run(
    id, input.source, input.sourceAccount, input.eventType, input.platform ?? null,
    input.rawEventId, bizKey ?? null, targetSlug ?? null, input.planId ?? null,
    input.priority ?? 1, input.title.slice(0, 200), input.summary.slice(0, 600),
    payloadJson, status, now, bizDup ? now : null, now
  );
  const created = db.prepare(`SELECT * FROM event_inbox WHERE id = ?`).get(id) as Record<string, unknown>;
  return { record: mapEventRow(created), deduplicated: Boolean(bizDup) };
}

export class SqliteEventStore implements EventInboxRepo {
  constructor(private readonly db: DatabaseSync) {}

  ingest(input: IngestEventInput): { record: EventInboxRecord; deduplicated: boolean } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const res = ingestEventInTx(this.db, input);
      this.db.exec('COMMIT;');
      return res;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  listBySlug(slug: string, opts: { status?: EventInboxStatus; limit?: number } = {}): EventInboxRecord[] {
    const limit = Math.min(100, Math.max(1, opts.limit ?? 30));
    if (opts.status) {
      return this.db.prepare(
        `SELECT * FROM event_inbox WHERE target_slug = ? AND status = ?
         ORDER BY priority ASC, discovered_at DESC LIMIT ?`
      ).all(slug, opts.status, limit).map((r) => mapEventRow(r as Record<string, unknown>));
    }
    return this.db.prepare(
      `SELECT * FROM event_inbox WHERE target_slug = ?
       ORDER BY discovered_at DESC LIMIT ?`
    ).all(slug, limit).map((r) => mapEventRow(r as Record<string, unknown>));
  }

  listPendingBySlug(slug: string): EventInboxRecord[] {
    return this.db.prepare(
      `SELECT * FROM event_inbox
       WHERE target_slug = ? AND status IN ('queued', 'dispatched', 'needs_check')
       ORDER BY priority ASC, discovered_at ASC`
    ).all(slug).map((r) => mapEventRow(r as Record<string, unknown>));
  }

  listDispatchedByTask(taskId: string): EventInboxRecord[] {
    return this.db.prepare(
      `SELECT * FROM event_inbox WHERE task_id = ? AND status = 'dispatched' ORDER BY priority ASC, discovered_at ASC`
    ).all(taskId).map((r) => mapEventRow(r as Record<string, unknown>));
  }

  listByTask(taskId: string): EventInboxRecord[] {
    return this.db.prepare(
      `SELECT * FROM event_inbox WHERE task_id = ? ORDER BY priority ASC, discovered_at ASC`
    ).all(taskId).map((r) => mapEventRow(r as Record<string, unknown>));
  }

  countPendingByPlatform(slug: string): Array<{ platform: string; count: number; oldestAt: string }> {
    return this.db.prepare(
      `SELECT COALESCE(NULLIF(TRIM(platform), ''), 'general') AS platform,
              COUNT(*) AS cnt, MIN(discovered_at) AS oldest_at
       FROM event_inbox
       WHERE target_slug = ? AND status IN ('queued', 'dispatched', 'needs_check')
       GROUP BY platform`
    ).all(slug).map((r) => ({
      platform: String(r.platform),
      count: Number(r.cnt),
      oldestAt: String(r.oldest_at),
    }));
  }

  markDispatched(eventIds: string[], taskId: string): void {
    if (!eventIds.length) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE event_inbox
       SET status = 'dispatched', task_id = ?, attempts = attempts + 1, dispatched_at = ?, updated_at = ?
       WHERE id = ? AND status = 'queued'`
    );
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const id of eventIds) stmt.run(taskId, now, now, id);
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  resolveByIds(
    eventIds: string[],
    status: 'verified' | 'needs_check' | 'queued' | 'failed',
    error?: string,
    externalActionId?: string
  ): number {
    if (!eventIds.length) return 0;
    const now = new Date().toISOString();
    const resolvedAt = status === 'verified' || status === 'failed' ? now : null;
    const stmt = this.db.prepare(
      `UPDATE event_inbox
       SET status = ?,
           task_id = CASE WHEN ? = 'queued' THEN NULL ELSE task_id END,
           last_error = COALESCE(?, last_error),
           external_action_id = COALESCE(?, external_action_id),
           resolved_at = COALESCE(?, resolved_at), updated_at = ?
       WHERE id = ? AND status = 'dispatched'`
    );
    this.db.exec('BEGIN IMMEDIATE;');
    let updated = 0;
    try {
      for (const id of eventIds) {
        updated += Number(stmt.run(status, status, error ?? null, externalActionId ?? null, resolvedAt, now, id).changes);
      }
      this.db.exec('COMMIT;');
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
    return updated;
  }

  resolveByTask(
    taskId: string,
    status: 'verified' | 'needs_check' | 'queued' | 'failed',
    error?: string,
    externalActionId?: string
  ): number {
    const now = new Date().toISOString();
    const resolvedAt = status === 'verified' || status === 'failed' ? now : null;
    const res = this.db.prepare(
      `UPDATE event_inbox
       SET status = ?,
           task_id = CASE WHEN ? = 'queued' THEN NULL ELSE task_id END,
           last_error = COALESCE(?, last_error),
           external_action_id = COALESCE(?, external_action_id),
           resolved_at = COALESCE(?, resolved_at), updated_at = ?
       WHERE task_id = ? AND status = 'dispatched'`
    ).run(status, status, error ?? null, externalActionId ?? null, resolvedAt, now, taskId);
    return Number(res.changes);
  }

  recoverOrphanedDispatched(isTaskActive: (taskId: string) => boolean): number {
    const rows = this.db.prepare(
      `SELECT DISTINCT task_id FROM event_inbox WHERE status = 'dispatched' AND task_id IS NOT NULL`
    ).all() as Array<{ task_id: string }>;
    const now = new Date().toISOString();
    const reset = this.db.prepare(
      `UPDATE event_inbox SET status = 'queued', task_id = NULL, updated_at = ?
       WHERE task_id = ? AND status = 'dispatched'`
    );
    let recovered = 0;
    for (const r of rows) {
      if (isTaskActive(r.task_id)) continue;
      recovered += Number(reset.run(now, r.task_id).changes);
    }
    return recovered;
  }
}
