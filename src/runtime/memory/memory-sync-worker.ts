import {
  extractLineageFields, hasAnyLineage, isEpochMismatchError, isForeignDatasetSwitch,
  lineagesDiffer, MemoryReconciliationError, type MemoryDatasetLineage, type MemoryLineageFields,
  type MemoryReconcileActionResult, type MemoryReconciliationReport,
  type MemoryReconciliationResolution, type MemorySyncLineageState,
} from '../../contracts/memory-service-ports.js';
import { MemoryReconciliationCoordinator } from './memory-reconciliation.js';
import {
  checkForeignDatasetBeforeBlobUpload, EMPTY_MEMORY_DRAIN, isCommittedSeqRegressed, markSendableBackoff,
  prepareSendableBatch, requeueSendable, uploadAndSyncBatch,
  type MemoryDrainResult, type MemoryPollResult, type MemorySyncWorkerOptions, type MemorySyncWorkerStatus,
} from './memory-sync-batch.js';
import { applySyncBatchResults, MemorySyncLineageTracker } from './memory-sync-lineage.js';

export type { MemoryDrainResult, MemoryPollResult, MemorySyncWorkerOptions, MemorySyncWorkerStatus };

export class MemorySyncWorker {
  private readonly batchSize: number; private readonly changeLimit: number;
  private readonly baseBackoffMs: number; private readonly maxBackoffMs: number;
  private readonly maxAttempts: number; private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly lineage: MemorySyncLineageTracker;
  private readonly reconciler: MemoryReconciliationCoordinator;
  private timer: NodeJS.Timeout | null = null;
  private running = false; private reconciling = false; private constraintsBootstrapped = false;

  constructor(private readonly opts: MemorySyncWorkerOptions) {
    this.batchSize = Math.max(1, Math.min(200, opts.batchSize ?? 50));
    this.changeLimit = Math.max(1, Math.min(500, opts.changeLimit ?? 100));
    this.baseBackoffMs = Math.max(100, opts.baseBackoffMs ?? 1000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 300_000);
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 8);
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? 5000);
    this.now = opts.now ?? (() => Date.now());
    const cursorKey = opts.cursorKey ?? 'changes_seq';
    this.lineage = new MemorySyncLineageTracker(opts.outbox, cursorKey);
    this.reconciler = new MemoryReconciliationCoordinator({
      outbox: opts.outbox, client: opts.client, artifacts: opts.artifacts, lineage: this.lineage,
      sourceId: opts.sourceId, cursorKey, batchSize: this.batchSize, now: this.now,
      nextRetryIso: (n) => this.nextRetryIso(n), onError: opts.onError,
    });
  }

  getLineageState(): MemorySyncLineageState { return this.lineage.readState(); }
  getReconciliationState(): MemoryReconciliationReport { return this.reconciler.getReport(); }

  getStatus(): MemorySyncWorkerStatus {
    const reconciliation = this.reconciler.getReport();
    const lineage = this.lineage.readState();
    const outbox = this.opts.outbox.getStats
      ? this.opts.outbox.getStats()
      : { pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: lineage.cursorSeq };
    return {
      enabled: this.enabled(), running: this.running, outboundPaused: reconciliation.outboundPaused,
      pauseReason: reconciliation.pauseReason, lineage, outbox, reconciliation,
    };
  }

  async reconcile(action: MemoryReconciliationResolution): Promise<MemoryReconcileActionResult> {
    if (this.reconciling) throw new MemoryReconciliationError('Memory reconciliation is already in progress.', 409, 'RECONCILE_IN_PROGRESS');
    this.reconciling = true;
    try {
      return await this.reconciler.reconcile(action, {
        adoptBaseline: async (nextLineage) => {
          const adopted = this.lineage.resetForGeneration(nextLineage);
          this.constraintsBootstrapped = false;
          await this.opts.onGenerationChange?.(adopted);
          return adopted;
        },
        onForeignDataset: async (prev, next) => { await this.handleDatasetMismatch(prev, next); },
        onSameDatasetDivergence: async (prev, next) => { await this.handleSameDatasetDivergence(prev, next); },
      });
    } finally { this.reconciling = false; }
  }

  acceptDatasetSwitch(): Promise<MemoryReconcileActionResult> { return this.reconcile('accept_rollback'); }
  private enabled(): boolean { return this.opts.isEnabled ? Boolean(this.opts.isEnabled()) : true; }

  private nextRetryIso(attempts: number): { iso: string; permanent: boolean } {
    const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.min(attempts, 12)));
    return { iso: new Date(this.now() + delay).toISOString(), permanent: attempts + 1 >= this.maxAttempts };
  }

  private async handleDatasetMismatch(prev: MemoryLineageFields, next: MemoryLineageFields): Promise<void> {
    this.lineage.bumpVersion();
    this.constraintsBootstrapped = false;
    this.reconciler.recordDatasetMismatch(prev, next, new Date(this.now()).toISOString());
    await this.opts.onDatasetMismatch?.({ previousLineage: prev, currentLineage: next });
    this.opts.onError?.(new Error(
      `Memory dataset mismatch: persisted datasetId=${prev.datasetId ?? 'unknown'}, server returned datasetId=${next.datasetId ?? 'unknown'}. Outbound sync paused until explicit reconciliation.`
    ));
  }

  private async runGapDetection(prev: MemoryLineageFields, next: MemoryLineageFields): Promise<boolean> {
    const nowIso = new Date(this.now()).toISOString();
    try {
      const gapRes = await this.reconciler.detectRestoreGaps(prev, next, nowIso);
      if (gapRes.foreignLineage) await this.handleDatasetMismatch(prev, gapRes.foreignLineage);
      else if (gapRes.report.status === 'gap_detected') {
        this.opts.onError?.(new Error(
          `Memory restore gap detected: ${gapRes.report.missingCount} confirmed event(s) missing (${gapRes.report.recoverableCount} recoverable, ${gapRes.report.unrecoverableCount} unrecoverable). Outbound sync paused pending /api/memory/reconcile.`
        ));
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.reconciler.recordCheckPending(prev, next, nowIso, msg);
      this.opts.onError?.(err);
      return false;
    }
  }

  private async ensurePendingCheckResolved(): Promise<boolean> {
    const state = this.reconciler.readState();
    if (state.status !== 'check_pending') return true;
    const prev = state.previousLineage ?? {};
    const next = state.currentLineage ?? extractLineageFields(this.lineage.readState());
    return this.runGapDetection(prev, next);
  }

  private async handleSameDatasetDivergence(prev: MemoryLineageFields, next: MemoryLineageFields): Promise<MemoryDatasetLineage> {
    const nowIso = new Date(this.now()).toISOString();
    this.reconciler.recordCheckPending(prev, next, nowIso);
    const adopted = this.lineage.resetForGeneration(next);
    this.constraintsBootstrapped = false;
    await this.opts.onGenerationChange?.(adopted);
    await this.runGapDetection(prev, adopted);
    return adopted;
  }

  private async handleLineageDivergence(
    prev: MemoryLineageFields,
    next: MemoryLineageFields,
  ): Promise<{ kind: 'dataset_mismatch' } | { kind: 'generation_changed'; lineage: MemoryDatasetLineage }> {
    if (isForeignDatasetSwitch(prev, next)) {
      await this.handleDatasetMismatch(prev, next);
      return { kind: 'dataset_mismatch' };
    }
    return { kind: 'generation_changed', lineage: await this.handleSameDatasetDivergence(prev, next) };
  }

  async drainOnce(): Promise<MemoryDrainResult> {
    if (!this.enabled()) return { ...EMPTY_MEMORY_DRAIN };
    if (!await this.ensurePendingCheckResolved()) return { ...EMPTY_MEMORY_DRAIN, paused: true, pauseReason: 'check_pending' };
    const pauseReason = this.reconciler.getPauseReason();
    if (pauseReason) return { ...EMPTY_MEMORY_DRAIN, paused: true, pauseReason, datasetMismatch: pauseReason === 'dataset_mismatch' };
    const items = this.opts.outbox.claimPending(this.batchSize, new Date(this.now()).toISOString());
    if (items.length === 0) return { ...EMPTY_MEMORY_DRAIN };

    const { sendable, uniqueBlobs, attachmentFailedIds } = prepareSendableBatch(
      items, this.opts.artifacts, this.opts.outbox, (n) => this.nextRetryIso(n),
    );
    let retried = attachmentFailedIds.length;
    if (sendable.length === 0) return { ...EMPTY_MEMORY_DRAIN, claimed: items.length, retried };

    const startSnap = this.lineage.capture();
    let uploadedBlobs = 0;
    try {
      if (uniqueBlobs.size > 0) {
        const foreign = await checkForeignDatasetBeforeBlobUpload(this.opts.client, startSnap.lineage);
        if (foreign) {
          await this.handleDatasetMismatch(startSnap.lineage, foreign);
          retried += requeueSendable(this.opts.outbox, sendable, 'Dataset mismatch; outbound sync paused', new Date(this.now()).toISOString());
          return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs: 0, generationChanged: false, datasetMismatch: true };
        }
      }
      const allBackfill = sendable.every(({ item }) => item.payload.ingestMode === 'backfill');
      const syncRes = await uploadAndSyncBatch(this.opts.client, this.opts.sourceId, sendable, uniqueBlobs, {
        expectedGenerationId: startSnap.lineage.generationId, ...(allBackfill ? { ingestMode: 'backfill' } : {}),
      });
      uploadedBlobs = syncRes.uploadedBlobs;
      const resLineage = extractLineageFields(syncRes.response);
      if (this.lineage.isStale(startSnap.version)) {
        retried += requeueSendable(this.opts.outbox, sendable, 'Stale write ack discarded after generation change', new Date(this.now()).toISOString());
        return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs, generationChanged: false };
      }
      if (lineagesDiffer(startSnap.lineage, resLineage) || isCommittedSeqRegressed(syncRes.response.committedSeq, startSnap.state.cursorSeq)) {
        const div = await this.handleLineageDivergence(startSnap.lineage, resLineage);
        const reason = div.kind === 'dataset_mismatch' ? 'Dataset mismatch; outbound sync paused' : 'Write ack generation mismatch; retrying on new generation';
        retried += requeueSendable(this.opts.outbox, sendable, reason, new Date(this.now()).toISOString());
        return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs, generationChanged: div.kind === 'generation_changed', datasetMismatch: div.kind === 'dataset_mismatch' };
      }
      if (hasAnyLineage(resLineage)) this.lineage.adoptLineageKeepingCursor(resLineage, startSnap.version);
      const settled = applySyncBatchResults(this.opts.outbox, sendable, syncRes.response.results, (n) => this.nextRetryIso(n), new Date(this.now()).toISOString());
      return { claimed: items.length, acked: settled.acked, conflicts: settled.conflicts, retried: retried + settled.retried, uploadedBlobs, generationChanged: false };
    } catch (err) {
      if (isEpochMismatchError(err)) {
        const current = this.lineage.readState();
        const shouldSwitch = !this.lineage.isStale(startSnap.version) || lineagesDiffer(current, err.lineage);
        const div = shouldSwitch ? await this.handleLineageDivergence(extractLineageFields(current), err.lineage) : null;
        retried += requeueSendable(this.opts.outbox, sendable, err.message, new Date(this.now()).toISOString());
        return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs, generationChanged: div?.kind === 'generation_changed', datasetMismatch: div?.kind === 'dataset_mismatch' };
      }
      retried += markSendableBackoff(this.opts.outbox, sendable, err instanceof Error ? err.message : String(err), (n) => this.nextRetryIso(n)).length;
      this.opts.onError?.(err);
      return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs };
    }
  }

  private stalePollResult(committedSeq: number): MemoryPollResult {
    const current = this.lineage.readState();
    return { received: 0, cursorSeq: current.cursorSeq, committedSeq, generationChanged: false, lineage: extractLineageFields(current) };
  }

  private async pollDivergence(prev: MemoryLineageFields, next: MemoryLineageFields, prevCursor: number, committedSeq: number): Promise<MemoryPollResult> {
    const div = await this.handleLineageDivergence(prev, next);
    return div.kind === 'dataset_mismatch'
      ? { received: 0, cursorSeq: prevCursor, committedSeq, generationChanged: false, datasetMismatch: true, lineage: next }
      : { received: 0, cursorSeq: 0, committedSeq, generationChanged: true, lineage: div.lineage };
  }

  async pollChangesOnce(): Promise<MemoryPollResult> {
    if (!this.enabled()) return { received: 0, cursorSeq: this.lineage.readState().cursorSeq, committedSeq: 0 };
    if (this.reconciler.readState().status === 'check_pending') await this.ensurePendingCheckResolved();
    if (this.reconciler.readState().status === 'dataset_mismatch') {
      return { received: 0, cursorSeq: this.lineage.readState().cursorSeq, committedSeq: 0, generationChanged: false, datasetMismatch: true };
    }
    const startSnap = this.lineage.capture();
    let res;
    try {
      res = await this.opts.client.listChanges(
        startSnap.state.cursorSeq, this.changeLimit, { role: 'sync' },
        hasAnyLineage(startSnap.lineage) ? startSnap.lineage : undefined,
      );
    } catch (err) {
      if (isEpochMismatchError(err)) {
        const current = this.lineage.readState();
        if (this.lineage.isStale(startSnap.version) && !lineagesDiffer(current, err.lineage)) return this.stalePollResult(err.committedSeq);
        return this.pollDivergence(extractLineageFields(current), err.lineage, current.cursorSeq, err.committedSeq);
      }
      throw err;
    }
    const resLineage = extractLineageFields(res);
    if (this.lineage.isStale(startSnap.version)) return this.stalePollResult(res.committedSeq);
    if (lineagesDiffer(startSnap.lineage, resLineage) || isCommittedSeqRegressed(res.committedSeq, startSnap.state.cursorSeq)) {
      return this.pollDivergence(startSnap.lineage, resLineage, startSnap.state.cursorSeq, res.committedSeq);
    }
    if (res.changes.length === 0) {
      if (hasAnyLineage(resLineage)) this.lineage.adoptLineageKeepingCursor(resLineage, startSnap.version);
      return { received: 0, cursorSeq: startSnap.state.cursorSeq, committedSeq: res.committedSeq, generationChanged: false, lineage: resLineage };
    }
    await this.opts.onRemoteChange?.(res.changes, res.committedSeq);
    if (this.lineage.isStale(startSnap.version)) return this.stalePollResult(res.committedSeq);
    const maxSeq = res.changes.reduce((acc, ch) => Math.max(acc, ch.seq), startSnap.state.cursorSeq);
    this.lineage.advanceCursor(maxSeq, resLineage, startSnap.version);
    return { received: res.changes.length, cursorSeq: maxSeq, committedSeq: res.committedSeq, generationChanged: false, lineage: resLineage };
  }

  async syncActiveConstraintsOnce(): Promise<number> {
    if (!this.enabled() || !this.opts.client.listActiveConstraints || this.reconciler.readState().status === 'dataset_mismatch') return 0;
    const startSnap = this.lineage.capture();
    const res = await this.opts.client.listActiveConstraints({ role: 'sync' });
    const resLineage = extractLineageFields(res);
    if (this.lineage.isStale(startSnap.version)) {
      const current = this.lineage.readState();
      if (!hasAnyLineage(resLineage) || lineagesDiffer(current, resLineage)) return 0;
    } else if (lineagesDiffer(startSnap.lineage, resLineage) || isCommittedSeqRegressed(res.committedSeq, startSnap.state.cursorSeq)) {
      const div = await this.handleLineageDivergence(startSnap.lineage, resLineage);
      if (div.kind === 'dataset_mismatch') return 0;
    } else if (hasAnyLineage(resLineage)) {
      this.lineage.adoptLineageKeepingCursor(resLineage, startSnap.version);
    }
    this.opts.onConstraintsSynced?.(res.constraints, res.committedSeq, hasAnyLineage(resLineage) ? resLineage : undefined);
    this.constraintsBootstrapped = true;
    return res.constraints.length;
  }

  async tick(): Promise<{ drain: MemoryDrainResult; poll: MemoryPollResult | null }> {
    if (this.running || !this.enabled()) return { drain: { ...EMPTY_MEMORY_DRAIN }, poll: null };
    this.running = true;
    try {
      const drain = await this.drainOnce();
      let poll: MemoryPollResult | null = null;
      let shouldRefreshConstraints = !this.constraintsBootstrapped || drain.acked > 0 || Boolean(drain.generationChanged);
      try {
        const curBefore = this.lineage.readState().cursorSeq;
        poll = await this.pollChangesOnce();
        if (poll && (poll.cursorSeq > curBefore || poll.generationChanged)) shouldRefreshConstraints = true;
      } catch (err) { this.opts.onError?.(err); }
      if (shouldRefreshConstraints && this.reconciler.readState().status !== 'dataset_mismatch') {
        try { await this.syncActiveConstraintsOnce(); } catch (err) { this.opts.onError?.(err); }
      }
      return { drain, poll };
    } finally { this.running = false; }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }
}
