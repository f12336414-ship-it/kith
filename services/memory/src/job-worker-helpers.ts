import type { SidecarEngineAdapter, SidecarIngestItem } from './sidecar.js';
import type { MemoryCoreStore } from './store.js';

export interface JobRow {
  job_id: string;
  owner_id: string;
  target_kind: 'event' | 'memory' | 'artifact';
  target_id: string;
  revision: number | null;
  action: string;
  state: string;
  attempts: number;
  next_run_at: string;
  lease_until: string | null;
  updated_at: string;
}

export function claimJobBatch(
  store: MemoryCoreStore,
  nowIso: string,
  leaseMs: number,
  batchSize: number
): JobRow[] {
  const leaseUntil = new Date(Date.now() + leaseMs).toISOString();
  return store.tx(() => {
    const rows = store.db.prepare(
      `SELECT j.* FROM jobs j LEFT JOIN engine_state es ON es.owner_id = j.owner_id
       WHERE j.state IN ('pending', 'failed', 'running')
         AND j.action != 'cognition_extract'
         AND (j.state != 'running' OR j.lease_until IS NULL OR j.lease_until <= ?)
         AND j.next_run_at <= ? AND COALESCE(es.engine_status, 'ok') != 'quarantined'
       ORDER BY CASE WHEN j.action IN ('remove_memory', 'regenerate_memory') THEN 0 WHEN j.action = 'remove_event' THEN 1 ELSE 2 END, j.updated_at ASC, j.rowid ASC LIMIT ?`
    ).all(nowIso, nowIso, batchSize) as unknown as JobRow[];
    const stmt = store.db.prepare(
      `UPDATE jobs SET state = 'running', attempts = attempts + 1, lease_until = ?, updated_at = ? WHERE job_id = ?`
    );
    for (const row of rows) {
      stmt.run(leaseUntil, nowIso, row.job_id);
      row.attempts += 1;
    }
    return rows;
  });
}

export function claimCognitionJobBatch(
  store: MemoryCoreStore,
  nowIso: string,
  leaseMs: number,
  batchSize: number
): JobRow[] {
  const leaseUntil = new Date(Date.now() + leaseMs).toISOString();
  return store.tx(() => {
    const rows = store.db.prepare(
      `SELECT * FROM jobs
       WHERE state IN ('pending', 'failed', 'running')
         AND action = 'cognition_extract'
         AND (state != 'running' OR lease_until IS NULL OR lease_until <= ?)
         AND next_run_at <= ?
       ORDER BY updated_at ASC, rowid ASC LIMIT ?`
    ).all(nowIso, nowIso, batchSize) as unknown as JobRow[];
    const stmt = store.db.prepare(
      `UPDATE jobs SET state = 'running', attempts = attempts + 1, lease_until = ?, updated_at = ? WHERE job_id = ?`
    );
    for (const row of rows) {
      stmt.run(leaseUntil, nowIso, row.job_id);
      row.attempts += 1;
    }
    return rows;
  });
}

export function markJobFailedRecord(
  store: MemoryCoreStore,
  job: JobRow,
  isDead: boolean,
  error: string,
  baseBackoffMs: number,
  maxBackoffMs: number
): void {
  const nowMs = Date.now();
  const backoff = Math.min(maxBackoffMs, baseBackoffMs * (2 ** Math.max(0, job.attempts - 1)));
  const nextRunAt = new Date(nowMs + backoff).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  store.db.prepare(`UPDATE jobs SET state = ?, next_run_at = ?, lease_until = NULL, updated_at = ? WHERE job_id = ?`)
    .run(isDead ? 'dead' : 'failed', nextRunAt, nowIso, job.job_id);
  if (isDead) {
    store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(
        job.owner_id,
        'job_dead',
        JSON.stringify({ jobId: job.job_id, action: job.action, targetId: job.target_id, attempts: job.attempts, error }),
        nowIso
      );
  }
}

export async function processSidecarJob(
  store: MemoryCoreStore,
  sidecar: SidecarEngineAdapter,
  job: JobRow
): Promise<'done' | 'defer' | 'quarantine'> {
  const ownerId = job.owner_id;
  if (job.action === 'remove_event' || job.action === 'remove_memory') {
    const kind = job.action === 'remove_memory' ? 'memory' : 'event';
    await sidecar.remove(ownerId, kind, job.target_id, job.revision ?? undefined);
    if (job.action === 'remove_event') {
      const pendingSib = store.db.prepare(
        `SELECT 1 FROM jobs WHERE owner_id = ? AND action IN ('remove_memory', 'regenerate_memory') AND state IN ('pending', 'running', 'failed') LIMIT 1`
      ).get(ownerId);
      if (pendingSib) return 'defer';
    }
    const check = await sidecar.verifyRemoval(ownerId, kind, job.target_id, job.revision ?? undefined);
    if (!check.clean) {
      store.setEngineState(ownerId, { engineStatus: 'quarantined' });
      store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
        .run(
          ownerId,
          'sidecar_quarantined',
          JSON.stringify({ jobId: job.job_id, targetKind: kind, targetId: job.target_id, residualIds: check.residualIds, detail: check.detail ?? null }),
          new Date().toISOString()
        );
      return 'quarantine';
    }
    return 'done';
  }
  if (job.action === 'index_event') {
    const ev = store.getEventById(ownerId, job.target_id);
    if (!ev || ev.deletedAt || !ev.body) {
      await sidecar.remove(ownerId, 'event', job.target_id);
      return 'done';
    }
    await sidecar.ingest(ownerId, {
      targetKind: 'event',
      targetId: ev.eventId,
      text: ev.body,
      occurredAt: ev.occurredAt,
      workId: ev.context?.workId,
      metadata: { kind: ev.kind, actor: ev.actor, seq: ev.seq },
    });
    return 'done';
  }
  if (job.action === 'index_memory' || job.action === 'regenerate_memory') {
    const mem = store.getMemoryById(ownerId, job.target_id, job.revision ?? undefined);
    if (!mem || mem.status === 'withdrawn') {
      await sidecar.remove(ownerId, 'memory', job.target_id, job.revision ?? undefined);
      return 'done';
    }
    if (job.action === 'regenerate_memory') {
      await sidecar.remove(ownerId, 'memory', mem.memoryId, mem.revision);
    }
    await sidecar.ingest(ownerId, {
      targetKind: 'memory',
      targetId: mem.memoryId,
      revision: mem.revision,
      text: `${mem.subject}: ${mem.value}`,
      occurredAt: mem.validFrom,
      workId: mem.appliesTo,
      metadata: { kind: mem.kind, basis: mem.basis, seq: mem.seq, source_event_ids: mem.sourceEventIds },
    });
  }
  return 'done';
}

export function collectRebuildItems(
  store: MemoryCoreStore,
  ownerId: string,
  snapshotSeq: number
): SidecarIngestItem[] {
  const items: SidecarIngestItem[] = [];
  const eventRows = store.db.prepare(
    `SELECT e.event_id, e.body, e.occurred_at, e.kind, e.actor, e.seq, c.work_id
     FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id
     WHERE e.owner_id = ? AND e.seq <= ? AND e.deleted_at IS NULL AND e.body IS NOT NULL
     ORDER BY e.seq ASC`
  ).all(ownerId, snapshotSeq) as Array<Record<string, unknown>>;
  for (const r of eventRows) {
    items.push({
      targetKind: 'event',
      targetId: String(r.event_id),
      text: String(r.body),
      occurredAt: String(r.occurred_at),
      workId: typeof r.work_id === 'string' ? r.work_id : undefined,
      metadata: { kind: String(r.kind), actor: String(r.actor), seq: Number(r.seq) },
    });
  }
  const memoryRows = store.db.prepare(
    `SELECT * FROM memories WHERE owner_id = ? AND seq <= ? AND status = 'active' ORDER BY seq ASC`
  ).all(ownerId, snapshotSeq) as Array<Record<string, unknown>>;
  for (const r of memoryRows) {
    items.push({
      targetKind: 'memory',
      targetId: String(r.memory_id),
      revision: Number(r.revision),
      text: `${r.subject}: ${r.value}`,
      occurredAt: String(r.valid_from),
      workId: String(r.applies_to),
      metadata: { kind: String(r.kind), basis: String(r.basis), seq: Number(r.seq), source_event_ids: JSON.parse(String(r.source_event_ids_json)) },
    });
  }
  return items;
}

export function finalizeRebuildState(
  store: MemoryCoreStore,
  ownerId: string,
  snapshotSeq: number,
  rebuiltCount: number,
  preRemoveIds: readonly string[]
): void {
  store.tx(() => {
    const doneAt = new Date().toISOString();
    store.db.prepare(
      `UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ?
       WHERE owner_id = ? AND state IN ('pending', 'failed', 'dead')
         AND action NOT IN ('remove_event', 'remove_memory', 'cognition_extract')
         AND (
           (target_kind = 'event' AND EXISTS (
             SELECT 1 FROM events e WHERE e.owner_id = jobs.owner_id AND e.event_id = jobs.target_id AND e.seq <= ?
           ))
           OR (target_kind = 'memory' AND EXISTS (
             SELECT 1 FROM memories m WHERE m.owner_id = jobs.owner_id AND m.memory_id = jobs.target_id AND (jobs.revision IS NULL OR m.revision = jobs.revision) AND m.seq <= ?
           ))
         )`
    ).run(doneAt, ownerId, snapshotSeq, snapshotSeq);
    if (preRemoveIds.length > 0) {
      const ph = preRemoveIds.map(() => '?').join(', ');
      store.db.prepare(
        `UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ? WHERE owner_id = ? AND job_id IN (${ph})`
      ).run(doneAt, ownerId, ...preRemoveIds);
    }
    store.setEngineState(ownerId, { engineStatus: 'ok', indexedThrough: snapshotSeq });
    store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, 'sidecar_rebuilt', JSON.stringify({ rebuiltCount, snapshotSeq }), doneAt);
  });
}
