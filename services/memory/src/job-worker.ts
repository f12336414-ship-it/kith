import { isEligibleForCognition, runPendingCognitionJobs } from './cognition-job-runner.js';
import type { OpenAICompatibleCognitionExtractor } from './cognition-llm.js';
import type { CognitionMode } from './cognition-types.js';
import type { EngineEgressPolicy } from './egress-policy.js';
import { commitEventExtractionInTx } from './extractor-consolidate.js';
import type { MemoryExtractorAdapter } from './extractor.js';
import { claimJobBatch, finalizeRebuildState, type JobRow, markJobFailedRecord, processSidecarJob, streamRebuildSidecar } from './job-worker-helpers.js';
import type { SidecarEngineAdapter } from './sidecar.js';
import { mapEventRow, type MemoryCoreStore } from './store.js';
import { MemoryError } from './types.js';

export type { JobRow };

export interface JobWorkerOptions {
  store: MemoryCoreStore;
  sidecar?: SidecarEngineAdapter;
  extractor?: MemoryExtractorAdapter;
  cognition?: { extractor: OpenAICompatibleCognitionExtractor; mode: CognitionMode; egressPolicy?: EngineEgressPolicy };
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
  proposalsDeferred?: number;
  cognitionCompleted?: number;
  cognitionFailed?: number;
}

export class MemoryJobWorker {
  private readonly store: MemoryCoreStore;
  private readonly sidecar?: SidecarEngineAdapter;
  private readonly extractor?: MemoryExtractorAdapter;
  private readonly cognition?: { extractor: OpenAICompatibleCognitionExtractor; mode: CognitionMode; egressPolicy?: EngineEgressPolicy };
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly extractRetry = new Map<string, { attempts: number; nextRunMs: number; deadSeq?: number }>();
  private timer: NodeJS.Timeout | null = null;
  private cognitionTimer: NodeJS.Timeout | null = null;
  private runningTick: Promise<JobTickSummary> | null = null;
  private runningCognition: Promise<{ claimed: number; completed: number; failed: number }> | null = null;
  private rebuilding = false;
  private stopped = false;

  constructor(opts: JobWorkerOptions) {
    this.store = opts.store;
    this.sidecar = opts.sidecar;
    this.extractor = opts.extractor;
    this.cognition = opts.cognition;
    this.pollIntervalMs = Math.max(20, opts.pollIntervalMs ?? 250);
    this.batchSize = Math.max(1, Math.min(100, opts.batchSize ?? 20));
    this.leaseMs = Math.max(1000, opts.leaseMs ?? 30_000);
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 5);
    this.baseBackoffMs = Math.max(10, opts.baseBackoffMs ?? 500);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 60_000);
  }

  start(): void {
    if (!this.timer) {
      this.stopped = false;
      this.timer = setInterval(() => {
        if (!this.runningTick && !this.rebuilding && !this.stopped) {
          this.runningTick = this.tick().finally(() => { this.runningTick = null; });
        }
      }, this.pollIntervalMs);
      this.timer.unref?.();
    }
    if (!this.cognitionTimer && this.cognition && this.cognition.mode !== 'rule_only') {
      this.cognitionTimer = setInterval(() => {
        if (!this.runningCognition && !this.stopped) {
          this.runningCognition = this.processPendingCognitionJobs().finally(() => { this.runningCognition = null; });
        }
      }, this.pollIntervalMs);
      this.cognitionTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.cognitionTimer) { clearInterval(this.cognitionTimer); this.cognitionTimer = null; }
    await Promise.all([this.runningTick, this.runningCognition]);
  }

  private claimBatch(nowIso: string): JobRow[] {
    return claimJobBatch(this.store, nowIso, this.leaseMs, this.batchSize);
  }

  async extractPendingForOwner(
    ownerId: string,
    limit = this.batchSize,
    nowMs = Date.now()
  ): Promise<{ extractedEvents: number; memoriesCreated: number; memoriesEvolved: number; proposalsDeferred: number; extractedThrough: number }> {
    const state = this.store.getEngineState(ownerId);
    if (!this.extractor) return { extractedEvents: 0, memoriesCreated: 0, memoriesEvolved: 0, proposalsDeferred: 0, extractedThrough: state.extractedThrough };
    const retry = this.extractRetry.get(ownerId);
    if ((retry?.deadSeq !== undefined && retry.deadSeq > state.extractedThrough) || (retry && retry.nextRunMs > nowMs)) {
      return { extractedEvents: 0, memoriesCreated: 0, memoriesEvolved: 0, proposalsDeferred: 0, extractedThrough: state.extractedThrough };
    }

    const rows = this.store.db.prepare(
      `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
       FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id WHERE e.owner_id = ? AND e.seq > ? ORDER BY e.seq ASC LIMIT ?`
    ).all(ownerId, state.extractedThrough, Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;

    let extractedEvents = 0;
    let memoriesCreated = 0;
    let memoriesEvolved = 0;
    let proposalsDeferred = 0;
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
        const llmErr = this.extractor.consumeFailure?.(ev.eventId);
        const shouldEnqueueCognition = Boolean(this.cognition && this.cognition.mode !== 'rule_only' && isEligibleForCognition(ev));
        const stats = commitEventExtractionInTx(this.store, ownerId, ev, candidates, {
          advanceCursor: true,
          afterCommitInTx: () => {
            if (llmErr) {
              this.store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
                .run(ownerId, 'cognition_llm_failed', JSON.stringify({ eventId: ev.eventId, error: llmErr }), new Date().toISOString());
            }
            if (shouldEnqueueCognition) this.store.enqueueJob(ownerId, 'event', ev.eventId, null, 'cognition_extract', new Date(nowMs).toISOString());
          },
        });
        curSeq = ev.seq;
        extractedEvents += 1;
        memoriesCreated += stats.created;
        memoriesEvolved += stats.evolved;
        proposalsDeferred += stats.deferred ?? 0;
        this.extractRetry.delete(ownerId);
      } catch (err) {
        const prevAttempts = this.extractRetry.get(ownerId)?.attempts ?? 0;
        const attempts = prevAttempts + 1;
        const isDead = attempts >= this.maxAttempts;
        const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.max(0, attempts - 1)));
        this.extractRetry.set(ownerId, { attempts, nextRunMs: nowMs + backoff, ...(isDead ? { deadSeq: ev.seq } : {}) });
        if (isDead) {
          this.store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
            .run(ownerId, 'extract_dead', JSON.stringify({ eventId: ev.eventId, seq: ev.seq, attempts, error: err instanceof Error ? err.message : String(err) }), new Date(nowMs).toISOString());
        }
        break;
      }
    }
    return { extractedEvents, memoriesCreated, memoriesEvolved, proposalsDeferred, extractedThrough: curSeq };
  }

  async extractAllPending(nowMs = Date.now()): Promise<{ extractedEvents: number; memoriesCreated: number; memoriesEvolved: number; proposalsDeferred: number }> {
    if (!this.extractor) return { extractedEvents: 0, memoriesCreated: 0, memoriesEvolved: 0, proposalsDeferred: 0 };
    const owners = this.store.db.prepare(
      `SELECT DISTINCT os.owner_id FROM owner_seq os
       LEFT JOIN engine_state es ON es.owner_id = os.owner_id
       WHERE os.last_seq > COALESCE(es.extracted_through, 0)`
    ).all() as Array<{ owner_id: string }>;
    let extractedEvents = 0;
    let memoriesCreated = 0;
    let memoriesEvolved = 0;
    let proposalsDeferred = 0;
    for (const row of owners) {
      const r = await this.extractPendingForOwner(row.owner_id, this.batchSize, nowMs);
      extractedEvents += r.extractedEvents;
      memoriesCreated += r.memoriesCreated;
      memoriesEvolved += r.memoriesEvolved;
      proposalsDeferred += r.proposalsDeferred;
    }
    return { extractedEvents, memoriesCreated, memoriesEvolved, proposalsDeferred };
  }

  async tick(nowIso = new Date().toISOString()): Promise<JobTickSummary> {
    const summary: JobTickSummary = { claimed: 0, completed: 0, retried: 0, dead: 0, quarantinedOwners: [] };
    if (this.extractor) {
      const parsedMs = Date.parse(nowIso);
      const ex = await this.extractAllPending(Number.isFinite(parsedMs) ? parsedMs : Date.now());
      summary.extractedEvents = ex.extractedEvents;
      summary.memoriesCreated = ex.memoriesCreated;
      summary.memoriesEvolved = ex.memoriesEvolved;
      summary.proposalsDeferred = ex.proposalsDeferred;
    }
    if (this.sidecar) {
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
    }
    return summary;
  }

  async processPendingCognitionJobs(nowIso = new Date().toISOString()): Promise<{ claimed: number; completed: number; failed: number }> {
    if (!this.cognition || this.cognition.mode === 'rule_only') return { claimed: 0, completed: 0, failed: 0 };
    return runPendingCognitionJobs(this.store, {
      extractor: this.cognition.extractor,
      mode: this.cognition.mode,
      egressPolicy: this.cognition.egressPolicy,
      leaseMs: this.leaseMs,
      batchSize: this.batchSize,
      maxAttempts: this.maxAttempts,
      baseBackoffMs: this.baseBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
    }, nowIso);
  }

  private markJobFailed(job: JobRow, isDead: boolean, error: string): void {
    markJobFailedRecord(this.store, job, isDead, error, this.baseBackoffMs, this.maxBackoffMs);
  }

  private async processJob(job: JobRow): Promise<'done' | 'defer' | 'quarantine'> {
    if (!this.sidecar) return 'done';
    return processSidecarJob(this.store, this.sidecar, job);
  }

  advanceWatermarks(ownerId: string): void {
    const state = this.store.getEngineState(ownerId);
    if (!this.sidecar || state.engineStatus === 'quarantined') return;
    const committedSeq = this.store.currentSeq(ownerId);
    const unfinished = this.store.db.prepare(
      `SELECT MIN(COALESCE(e.seq, m.seq)) AS min_seq FROM jobs j
       LEFT JOIN events e ON j.target_kind = 'event' AND e.owner_id = j.owner_id AND e.event_id = j.target_id
       LEFT JOIN memories m ON j.target_kind = 'memory' AND m.owner_id = j.owner_id AND m.memory_id = j.target_id AND (j.revision IS NULL OR m.revision = j.revision)
       WHERE j.owner_id = ? AND j.state IN ('pending', 'running', 'failed', 'dead') AND j.action != 'cognition_extract'`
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
      const { rebuiltCount } = await streamRebuildSidecar(this.store, this.sidecar, ownerId, snapshotSeq, this.batchSize);
      finalizeRebuildState(this.store, ownerId, snapshotSeq, rebuiltCount, preRemoveIds);
      return { rebuiltCount, engineStatus: 'ok' };
    } finally {
      this.rebuilding = false;
    }
  }
}
