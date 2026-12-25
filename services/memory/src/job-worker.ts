import { consolidateExtractedCandidates, type MemoryExtractorAdapter } from './extractor.js';
import type { SidecarEngineAdapter, SidecarIngestItem } from './sidecar.js';
import { mapEventRow, type MemoryCoreStore } from './store.js';
import { MemoryError } from './types.js';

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

export interface JobWorkerOptions {
  store: MemoryCoreStore;
  sidecar?: SidecarEngineAdapter;
  extractor?: MemoryExtractorAdapter;
  pollIntervalMs?: number;
  batchSize?: number;
  leaseMs?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface JobTickSummary {
  claimed: number;
  completed: number;
  retried: number;
  dead: number;
  quarantinedOwners: string[];
  extractedEvents?: number;
  memoriesCreated?: number;
  memoriesEvolved?: number;
}

export class MemoryJobWorker {
  private readonly store: MemoryCoreStore;
  private readonly sidecar?: SidecarEngineAdapter;
  private readonly extractor?: MemoryExtractorAdapter;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly extractRetry = new Map<string, { attempts: number; nextRunMs: number; deadSeq?: number }>();
  private timer: NodeJS.Timeout | null = null;
  private runningTick: Promise<JobTickSummary> | null = null;
  private rebuilding = false;
  private stopped = false;

  constructor(opts: JobWorkerOptions) {
    this.store = opts.store;
    this.sidecar = opts.sidecar;
    this.extractor = opts.extractor;
    this.pollIntervalMs = Math.max(20, opts.pollIntervalMs ?? 250);
    this.batchSize = Math.max(1, Math.min(100, opts.batchSize ?? 20));
    this.leaseMs = Math.max(1000, opts.leaseMs ?? 30_000);
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 5);
    this.baseBackoffMs = Math.max(10, opts.baseBackoffMs ?? 500);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 60_000);
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (!this.runningTick && !this.rebuilding && !this.stopped) {
        this.runningTick = this.tick().finally(() => { this.runningTick = null; });
      }
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.runningTick) await this.runningTick;
  }

  private claimBatch(nowIso: string): JobRow[] {
    const leaseUntil = new Date(Date.now() + this.leaseMs).toISOString();
    return this.store.tx(() => {
      const rows = this.store.db.prepare(
        `SELECT j.* FROM jobs j LEFT JOIN engine_state es ON es.owner_id = j.owner_id
         WHERE j.state IN ('pending', 'failed', 'running')
           AND (j.state != 'running' OR j.lease_until IS NULL OR j.lease_until <= ?)
           AND j.next_run_at <= ? AND COALESCE(es.engine_status, 'ok') != 'quarantined'
         ORDER BY CASE WHEN j.action IN ('remove_memory', 'regenerate_memory') THEN 0 WHEN j.action = 'remove_event' THEN 1 ELSE 2 END, j.updated_at ASC, j.rowid ASC LIMIT ?`
      ).all(nowIso, nowIso, this.batchSize) as unknown as JobRow[];
      const stmt = this.store.db.prepare(`UPDATE jobs SET state = 'running', attempts = attempts + 1, lease_until = ?, updated_at = ? WHERE job_id = ?`);
      for (const row of rows) { stmt.run(leaseUntil, nowIso, row.job_id); row.attempts += 1; }
      return rows;
    });
  }

  async extractPendingForOwner(
    ownerId: string,
    limit = this.batchSize,
    nowMs = Date.now()
  ): Promise<{ extractedEvents: number; memoriesCreated: number; memoriesEvolved: number; extractedThrough: number }> {
    const state = this.store.getEngineState(ownerId);
    if (!this.extractor) {
      return { extractedEvents: 0, memoriesCreated: 0, memoriesEvolved: 0, extractedThrough: state.extractedThrough };
    }
    const retry = this.extractRetry.get(ownerId);
    if (retry && retry.deadSeq !== undefined && retry.deadSeq > state.extractedThrough) {
      return { extractedEvents: 0, memoriesCreated: 0, memoriesEvolved: 0, extractedThrough: state.extractedThrough };
    }
    if (retry && retry.nextRunMs > nowMs) {
      return { extractedEvents: 0, memoriesCreated: 0, memoriesEvolved: 0, extractedThrough: state.extractedThrough };
    }

    const rows = this.store.db.prepare(
      `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
       FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id
       WHERE e.owner_id = ? AND e.seq > ? ORDER BY e.seq ASC LIMIT ?`
    ).all(ownerId, state.extractedThrough, Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;

    let extractedEvents = 0;
    let memoriesCreated = 0;
    let memoriesEvolved = 0;
    let curSeq = state.extractedThrough;

    for (const row of rows) {
      const ev = mapEventRow(row);
      if (ev.deletedAt || !ev.body) {
        curSeq = ev.seq;
        this.store.setEngineState(ownerId, { extractedThrough: curSeq });
        extractedEvents += 1;
        this.extractRetry.delete(ownerId);
        continue;
      }
      try {
        const candidates = await this.extractor.extract(ev, { store: this.store, ownerId });
        const stats = consolidateExtractedCandidates(this.store, ownerId, ev, candidates);
        this.store.setEngineState(ownerId, { extractedThrough: ev.seq });
        curSeq = ev.seq;
        extractedEvents += 1;
        memoriesCreated += stats.created;
        memoriesEvolved += stats.evolved;
        this.extractRetry.delete(ownerId);
      } catch (err) {
        const prevAttempts = this.extractRetry.get(ownerId)?.attempts ?? 0;
        const attempts = prevAttempts + 1;
        const isDead = attempts >= this.maxAttempts;
        const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.max(0, attempts - 1)));
        this.extractRetry.set(ownerId, {
          attempts,
          nextRunMs: nowMs + backoff,
          ...(isDead ? { deadSeq: ev.seq } : {}),
        });
        if (isDead) {
          this.store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
            .run(ownerId, 'extract_dead', JSON.stringify({ eventId: ev.eventId, seq: ev.seq, attempts, error: err instanceof Error ? err.message : String(err) }), new Date(nowMs).toISOString());
        }
        break;
      }
    }
    return { extractedEvents, memoriesCreated, memoriesEvolved, extractedThrough: curSeq };
  }

  async extractAllPending(nowMs = Date.now()): Promise<{ extractedEvents: number; memoriesCreated: number; memoriesEvolved: number }> {
    if (!this.extractor) return { extractedEvents: 0, memoriesCreated: 0, memoriesEvolved: 0 };
    const owners = this.store.db.prepare(
      `SELECT DISTINCT os.owner_id FROM owner_seq os
       LEFT JOIN engine_state es ON es.owner_id = os.owner_id
       WHERE os.last_seq > COALESCE(es.extracted_through, 0)`
    ).all() as Array<{ owner_id: string }>;
    let extractedEvents = 0;
    let memoriesCreated = 0;
    let memoriesEvolved = 0;
    for (const row of owners) {
      const r = await this.extractPendingForOwner(row.owner_id, this.batchSize, nowMs);
      extractedEvents += r.extractedEvents;
      memoriesCreated += r.memoriesCreated;
      memoriesEvolved += r.memoriesEvolved;
    }
    return { extractedEvents, memoriesCreated, memoriesEvolved };
  }

  async tick(nowIso = new Date().toISOString()): Promise<JobTickSummary> {
    const summary: JobTickSummary = { claimed: 0, completed: 0, retried: 0, dead: 0, quarantinedOwners: [] };
    if (this.extractor) {
      const parsedMs = Date.parse(nowIso);
      const ex = await this.extractAllPending(Number.isFinite(parsedMs) ? parsedMs : Date.now());
      summary.extractedEvents = ex.extractedEvents;
      summary.memoriesCreated = ex.memoriesCreated;
      summary.memoriesEvolved = ex.memoriesEvolved;
    }
    if (!this.sidecar) return summary;
    const claimed = this.claimBatch(nowIso);
    summary.claimed = claimed.length;
    const touchedOwners = new Set<string>();
    for (const job of claimed) {
      touchedOwners.add(job.owner_id);
      try {
        const outcome = await this.processJob(job);
        if (outcome === 'quarantine') {
          if (!summary.quarantinedOwners.includes(job.owner_id)) summary.quarantinedOwners.push(job.owner_id);
          this.markJobFailed(job, true, 'quarantined_residual_observation');
          summary.dead += 1;
          continue;
        }
        if (outcome === 'defer') {
          this.store.db.prepare(`UPDATE jobs SET state = 'pending', attempts = MAX(0, attempts - 1), lease_until = NULL WHERE job_id = ?`).run(job.job_id);
          continue;
        }
        this.store.db.prepare(`UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ? WHERE job_id = ?`).run(new Date().toISOString(), job.job_id);
        summary.completed += 1;
      } catch (err) {
        const isDead = job.attempts >= this.maxAttempts;
        this.markJobFailed(job, isDead, err instanceof Error ? err.message : String(err));
        if (isDead) summary.dead += 1; else summary.retried += 1;
      }
    }
    for (const ownerId of touchedOwners) this.advanceWatermarks(ownerId);
    return summary;
  }

  private markJobFailed(job: JobRow, isDead: boolean, error: string): void {
    const nowMs = Date.now();
    const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.max(0, job.attempts - 1)));
    const nextRunAt = new Date(nowMs + backoff).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    this.store.db.prepare(`UPDATE jobs SET state = ?, next_run_at = ?, lease_until = NULL, updated_at = ? WHERE job_id = ?`)
      .run(isDead ? 'dead' : 'failed', nextRunAt, nowIso, job.job_id);
    if (isDead) {
      this.store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
        .run(job.owner_id, 'job_dead', JSON.stringify({ jobId: job.job_id, action: job.action, targetId: job.target_id, attempts: job.attempts, error }), nowIso);
    }
  }

  private async processJob(job: JobRow): Promise<'done' | 'defer' | 'quarantine'> {
    if (!this.sidecar) return 'done';
    const ownerId = job.owner_id;
    if (job.action === 'remove_event' || job.action === 'remove_memory') {
      const kind = job.action === 'remove_memory' ? 'memory' : 'event';
      await this.sidecar.remove(ownerId, kind, job.target_id, job.revision ?? undefined);
      if (job.action === 'remove_event') {
        const pendingSib = this.store.db.prepare(
          `SELECT 1 FROM jobs WHERE owner_id = ? AND action IN ('remove_memory', 'regenerate_memory') AND state IN ('pending', 'running', 'failed') LIMIT 1`
        ).get(ownerId);
        if (pendingSib) return 'defer';
      }
      const check = await this.sidecar.verifyRemoval(ownerId, kind, job.target_id, job.revision ?? undefined);
      if (!check.clean) {
        this.store.setEngineState(ownerId, { engineStatus: 'quarantined' });
        this.store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
          .run(ownerId, 'sidecar_quarantined', JSON.stringify({ jobId: job.job_id, targetKind: kind, targetId: job.target_id, residualIds: check.residualIds, detail: check.detail ?? null }), new Date().toISOString());
        return 'quarantine';
      }
      return 'done';
    }
    if (job.action === 'index_event') {
      const ev = this.store.getEventById(ownerId, job.target_id);
      if (!ev || ev.deletedAt || !ev.body) { await this.sidecar.remove(ownerId, 'event', job.target_id); return 'done'; }
      await this.sidecar.ingest(ownerId, { targetKind: 'event', targetId: ev.eventId, text: ev.body, occurredAt: ev.occurredAt, workId: ev.context?.workId, metadata: { kind: ev.kind, actor: ev.actor, seq: ev.seq } });
      return 'done';
    }
    if (job.action === 'index_memory' || job.action === 'regenerate_memory') {
      const mem = this.store.getMemoryById(ownerId, job.target_id, job.revision ?? undefined);
      if (!mem || mem.status === 'withdrawn') { await this.sidecar.remove(ownerId, 'memory', job.target_id, job.revision ?? undefined); return 'done'; }
      if (job.action === 'regenerate_memory') await this.sidecar.remove(ownerId, 'memory', mem.memoryId, mem.revision);
      await this.sidecar.ingest(ownerId, {
        targetKind: 'memory', targetId: mem.memoryId, revision: mem.revision,
        text: `${mem.subject}: ${mem.value}`, occurredAt: mem.validFrom, workId: mem.appliesTo,
        metadata: { kind: mem.kind, basis: mem.basis, seq: mem.seq, source_event_ids: mem.sourceEventIds },
      });
    }
    return 'done';
  }

  advanceWatermarks(ownerId: string): void {
    const state = this.store.getEngineState(ownerId);
    if (!this.sidecar || state.engineStatus === 'quarantined') return;
    const committedSeq = this.store.currentSeq(ownerId);
    const unfinished = this.store.db.prepare(
      `SELECT MIN(COALESCE(e.seq, m.seq)) AS min_seq FROM jobs j
       LEFT JOIN events e ON j.target_kind = 'event' AND e.owner_id = j.owner_id AND e.event_id = j.target_id
       LEFT JOIN memories m ON j.target_kind = 'memory' AND m.owner_id = j.owner_id AND m.memory_id = j.target_id AND (j.revision IS NULL OR m.revision = j.revision)
       WHERE j.owner_id = ? AND j.state IN ('pending', 'running', 'failed', 'dead')`
    ).get(ownerId) as { min_seq: number | null };
    const safeCap = unfinished.min_seq !== null ? Math.max(0, Number(unfinished.min_seq) - 1) : committedSeq;
    const nextIndexed = Math.max(state.indexedThrough, Math.min(committedSeq, safeCap));
    if (nextIndexed !== state.indexedThrough) {
      this.store.setEngineState(ownerId, { indexedThrough: nextIndexed });
    }
  }

  async rebuildSidecarBank(ownerId: string): Promise<{ rebuiltCount: number; engineStatus: string }> {
    if (!this.sidecar) throw new MemoryError('SIDECAR_DISABLED', 'Sidecar adapter is not configured', 400);
    if (this.rebuilding) throw new MemoryError('REBUILD_IN_PROGRESS', 'Sidecar rebuild already in progress', 409);
    this.rebuilding = true;
    try {
      if (this.runningTick) await this.runningTick;
      const snapshotSeq = this.store.currentSeq(ownerId);
      const preRemoveIds = (this.store.db.prepare(
        `SELECT job_id FROM jobs WHERE owner_id = ? AND action IN ('remove_event', 'remove_memory') AND state IN ('pending', 'failed', 'dead')`
      ).all(ownerId) as Array<{ job_id: string }>).map((r) => r.job_id);
      const items: SidecarIngestItem[] = [];
      for (const r of this.store.db.prepare(`SELECT e.event_id, e.body, e.occurred_at, e.kind, e.actor, e.seq, c.work_id FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id WHERE e.owner_id = ? AND e.seq <= ? AND e.deleted_at IS NULL AND e.body IS NOT NULL ORDER BY e.seq ASC`).all(ownerId, snapshotSeq) as Array<Record<string, unknown>>) {
        items.push({ targetKind: 'event', targetId: String(r.event_id), text: String(r.body), occurredAt: String(r.occurred_at), workId: typeof r.work_id === 'string' ? r.work_id : undefined, metadata: { kind: String(r.kind), actor: String(r.actor), seq: Number(r.seq) } });
      }
      for (const r of this.store.db.prepare(`SELECT * FROM memories WHERE owner_id = ? AND seq <= ? AND status = 'active' ORDER BY seq ASC`).all(ownerId, snapshotSeq) as Array<Record<string, unknown>>) {
        items.push({ targetKind: 'memory', targetId: String(r.memory_id), revision: Number(r.revision), text: `${r.subject}: ${r.value}`, occurredAt: String(r.valid_from), workId: String(r.applies_to), metadata: { kind: String(r.kind), basis: String(r.basis), seq: Number(r.seq), source_event_ids: JSON.parse(String(r.source_event_ids_json)) } });
      }
      const { rebuiltCount } = await this.sidecar.rebuildBank(ownerId, items);
      this.store.tx(() => {
        const doneAt = new Date().toISOString();
        this.store.db.prepare(
          `UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ?
           WHERE owner_id = ? AND state IN ('pending', 'failed', 'dead')
             AND action NOT IN ('remove_event', 'remove_memory')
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
          this.store.db.prepare(
            `UPDATE jobs SET state = 'done', lease_until = NULL, updated_at = ? WHERE owner_id = ? AND job_id IN (${ph})`
          ).run(doneAt, ownerId, ...preRemoveIds);
        }
        this.store.setEngineState(ownerId, { engineStatus: 'ok', indexedThrough: snapshotSeq });
        this.store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)').run(ownerId, 'sidecar_rebuilt', JSON.stringify({ rebuiltCount, snapshotSeq }), doneAt);
      });
      return { rebuiltCount, engineStatus: 'ok' };
    } finally {
      this.rebuilding = false;
    }
  }
}
