import {
  createCleanReconciliationState, extractLineageFields, hasAnyLineage,
  isForeignDatasetSwitch, isOutboundPausedStatus, lineagesDiffer, MemoryReconciliationError,
  toReconciliationReport, type MemoryCheckEventItem, type MemoryLineageFields,
  type MemoryOutboxRepo, type MemoryReconcileActionResult, type MemoryReconciliationPauseReason,
  type MemoryReconciliationReport, type MemoryReconciliationResolution, type MemoryReconciliationState,
  type MemoryServiceClientPort,
} from '../../contracts/memory-service-ports.js';
import type { ArtifactStorePort } from '../../contracts/repo-ports.js';
import { flushBackfillBatch } from './memory-sync-batch.js';
import type { MemorySyncLineageTracker } from './memory-sync-lineage.js';

const CHECK_EVENTS_CHUNK_SIZE = 500;

export interface MemoryReconciliationOptions {
  outbox: MemoryOutboxRepo;
  client: MemoryServiceClientPort;
  artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>;
  lineage: MemorySyncLineageTracker;
  sourceId: string;
  cursorKey: string;
  batchSize: number;
  now: () => number;
  nextRetryIso: (attempts: number) => { iso: string; permanent: boolean };
  onError?: (err: unknown) => void;
}

export interface ReconcileExecutionHooks {
  adoptBaseline: (lineage: MemoryLineageFields) => Promise<MemoryLineageFields>;
  onForeignDataset: (prev: MemoryLineageFields, next: MemoryLineageFields) => Promise<void>;
  onSameDatasetDivergence: (prev: MemoryLineageFields, next: MemoryLineageFields) => Promise<void>;
}

export class MemoryReconciliationCoordinator {
  private fallbackState: MemoryReconciliationState = createCleanReconciliationState();

  constructor(private readonly opts: MemoryReconciliationOptions) {}

  readState(): MemoryReconciliationState {
    if (this.opts.outbox.getReconciliationState) {
      const persisted = this.opts.outbox.getReconciliationState(this.opts.cursorKey);
      this.fallbackState = persisted;
      return persisted;
    }
    return {
      ...this.fallbackState,
      missingEventIds: [...this.fallbackState.missingEventIds],
      recoverableEventIds: [...this.fallbackState.recoverableEventIds],
      unrecoverableEventIds: [...this.fallbackState.unrecoverableEventIds],
      tombstonedEventIds: [...this.fallbackState.tombstonedEventIds],
    };
  }

  private writeState(state: MemoryReconciliationState): MemoryReconciliationState {
    const normalized: MemoryReconciliationState = {
      ...state,
      missingEventIds: [...new Set(state.missingEventIds)],
      recoverableEventIds: [...new Set(state.recoverableEventIds)],
      unrecoverableEventIds: [...new Set(state.unrecoverableEventIds)],
      tombstonedEventIds: [...new Set(state.tombstonedEventIds)],
    };
    this.fallbackState = normalized;
    this.opts.outbox.setReconciliationState?.(normalized, this.opts.cursorKey);
    return normalized;
  }

  getReport(): MemoryReconciliationReport { return toReconciliationReport(this.readState()); }
  isOutboundPaused(): boolean { return isOutboundPausedStatus(this.readState().status); }

  getPauseReason(): MemoryReconciliationPauseReason | null {
    const st = this.readState().status;
    return isOutboundPausedStatus(st) ? (st as MemoryReconciliationPauseReason) : null;
  }

  recordCheckPending(
    previousLineage: MemoryLineageFields,
    currentLineage: MemoryLineageFields,
    nowIso: string,
    lastError?: string,
  ): MemoryReconciliationReport {
    const prevState = this.readState();
    const errText = lastError?.trim() ? lastError.trim().slice(0, 500) : undefined;
    return toReconciliationReport(this.writeState({
      status: 'check_pending',
      previousLineage: extractLineageFields(previousLineage),
      currentLineage: extractLineageFields(currentLineage),
      missingEventIds: [], recoverableEventIds: [], unrecoverableEventIds: [], tombstonedEventIds: [],
      detectedAt: prevState.status === 'check_pending' && prevState.detectedAt ? prevState.detectedAt : nowIso,
      resolvedAt: undefined, resolution: null, lastError: errText,
    }));
  }

  recordDatasetMismatch(
    previousLineage: MemoryLineageFields,
    foreignLineage: MemoryLineageFields,
    nowIso: string,
  ): MemoryReconciliationReport {
    return toReconciliationReport(this.writeState({
      status: 'dataset_mismatch',
      previousLineage: extractLineageFields(previousLineage),
      currentLineage: extractLineageFields(foreignLineage),
      missingEventIds: [], recoverableEventIds: [], unrecoverableEventIds: [], tombstonedEventIds: [],
      detectedAt: nowIso, resolvedAt: undefined, resolution: null, lastError: undefined,
    }));
  }

  private clearPendingToClean(
    previousLineage: MemoryLineageFields,
    currentLineage: MemoryLineageFields,
    nowIso: string,
  ): MemoryReconciliationReport {
    if (this.readState().status !== 'check_pending') return this.getReport();
    return toReconciliationReport(this.writeState({
      status: 'clean', previousLineage: extractLineageFields(previousLineage),
      currentLineage: extractLineageFields(currentLineage),
      missingEventIds: [], recoverableEventIds: [], unrecoverableEventIds: [], tombstonedEventIds: [],
      detectedAt: undefined, resolvedAt: nowIso, resolution: null, lastError: undefined,
    }));
  }

  async detectRestoreGaps(
    previousLineage: MemoryLineageFields,
    currentLineage: MemoryLineageFields,
    nowIso: string,
  ): Promise<{ report: MemoryReconciliationReport; foreignLineage?: MemoryLineageFields }> {
    const listAcked = this.opts.outbox.listAckedForReconcile;
    const checkEvents = this.opts.client.checkEvents;
    if (!listAcked || !checkEvents) return { report: this.clearPendingToClean(previousLineage, currentLineage, nowIso) };

    const missing = new Set<string>();
    const tombstoned = new Set<string>();
    let afterId = 0;
    let totalChecked = 0;
    let supported = true;

    while (true) {
      const chunk = listAcked.call(this.opts.outbox, CHECK_EVENTS_CHUNK_SIZE, afterId);
      if (chunk.length === 0) break;
      afterId = chunk[chunk.length - 1].id;
      totalChecked += chunk.length;
      const items: MemoryCheckEventItem[] = chunk.map((c) => ({
        sourceEventId: c.sourceEventId,
        ...(c.kind ? { kind: c.kind } : {}), ...(c.actor ? { actor: c.actor } : {}),
        ...(c.body !== undefined ? { body: c.body } : {}), ...(c.occurredAt ? { occurredAt: c.occurredAt } : {}),
        ...(c.conversationId ? { conversationId: c.conversationId } : {}),
        ...(c.turnId ? { turnId: c.turnId } : {}),
        ...(c.originMessageId ? { originMessageId: c.originMessageId } : {}),
      }));
      const res = await checkEvents.call(this.opts.client, { sourceId: this.opts.sourceId, items }, { role: 'sync' });
      if (res === null) { supported = false; break; }
      const resLineage = extractLineageFields(res);
      if (isForeignDatasetSwitch(previousLineage, resLineage) || isForeignDatasetSwitch(currentLineage, resLineage)) {
        return { report: this.recordDatasetMismatch(previousLineage, resLineage, nowIso), foreignLineage: resLineage };
      }
      for (const id of res.missing) missing.add(id);
      for (const id of res.tombstoned) tombstoned.add(id);
      if (chunk.length < CHECK_EVENTS_CHUNK_SIZE) break;
    }

    if (totalChecked === 0 || !supported) return { report: this.clearPendingToClean(previousLineage, currentLineage, nowIso) };
    const missingIds = [...missing];
    const tombstonedIds = [...tombstoned];
    if (missingIds.length === 0) {
      return {
        report: toReconciliationReport(this.writeState({
          status: 'clean', previousLineage: extractLineageFields(previousLineage),
          currentLineage: extractLineageFields(currentLineage),
          missingEventIds: [], recoverableEventIds: [], unrecoverableEventIds: [], tombstonedEventIds: tombstonedIds,
          detectedAt: undefined, resolvedAt: nowIso, resolution: null, lastError: undefined,
        })),
      };
    }
    const classified = this.opts.outbox.classifyMissingSourceIds
      ? this.opts.outbox.classifyMissingSourceIds(missingIds)
      : { recoverable: [], unrecoverable: missingIds };
    return {
      report: toReconciliationReport(this.writeState({
        status: 'gap_detected', previousLineage: extractLineageFields(previousLineage),
        currentLineage: extractLineageFields(currentLineage),
        missingEventIds: missingIds, recoverableEventIds: classified.recoverable,
        unrecoverableEventIds: classified.unrecoverable, tombstonedEventIds: tombstonedIds,
        detectedAt: nowIso, resolvedAt: undefined, resolution: null, lastError: undefined,
      })),
    };
  }

  async reconcile(action: MemoryReconciliationResolution, hooks: ReconcileExecutionHooks): Promise<MemoryReconcileActionResult> {
    const nowIso = new Date(this.opts.now()).toISOString();
    const state = this.readState();
    if (action === 'accept_rollback') return this.acceptRollback(state, nowIso, hooks);
    if (state.status === 'dataset_mismatch') {
      throw new MemoryReconciliationError(
        'Refusing catchup replay into a foreign dataset. Verify the Memory server URL or explicitly accept the dataset switch via accept_rollback.',
        409, 'DATASET_MISMATCH_CATCHUP_FORBIDDEN',
      );
    }
    if (state.status === 'check_pending') {
      throw new MemoryReconciliationError(
        'Gap detection check is still pending. Retry sync after Memory server recovers, or accept rollback explicitly.',
        409, 'RECONCILE_CHECK_PENDING',
      );
    }
    if (state.status === 'clean') {
      return { ok: true, action, replayedCount: 0, tombstonedCount: 0, failedCount: 0, unrecoverableEventIds: [], state: this.getReport() };
    }
    return this.executeCatchup(state, nowIso, hooks);
  }

  private async acceptRollback(
    state: MemoryReconciliationState,
    nowIso: string,
    hooks: ReconcileExecutionHooks,
  ): Promise<MemoryReconcileActionResult> {
    if (state.status === 'clean') {
      return { ok: true, action: 'accept_rollback', replayedCount: 0, tombstonedCount: 0, failedCount: 0, unrecoverableEventIds: [], state: this.getReport() };
    }
    if (state.missingEventIds.length > 0) {
      this.opts.outbox.discardBackfillEvents?.(state.missingEventIds, nowIso);
    }
    let baseline = extractLineageFields(this.opts.lineage.readState());
    const needsAdopt = state.currentLineage && hasAnyLineage(state.currentLineage)
      && (state.status === 'dataset_mismatch' || lineagesDiffer(baseline, state.currentLineage));
    if (needsAdopt) baseline = await hooks.adoptBaseline(state.currentLineage!);
    const saved = this.writeState({
      status: 'clean', previousLineage: state.previousLineage, currentLineage: baseline,
      missingEventIds: [], recoverableEventIds: [], unrecoverableEventIds: [],
      tombstonedEventIds: state.status === 'dataset_mismatch' ? [] : state.tombstonedEventIds,
      detectedAt: state.detectedAt, resolvedAt: nowIso, resolution: 'accept_rollback', lastError: undefined,
    });
    return {
      ok: true, action: 'accept_rollback', replayedCount: 0, tombstonedCount: 0, failedCount: 0,
      unrecoverableEventIds: [], state: toReconciliationReport(saved),
    };
  }

  private async executeCatchup(
    state: MemoryReconciliationState,
    nowIso: string,
    hooks: ReconcileExecutionHooks,
  ): Promise<MemoryReconcileActionResult> {
    const requeueRes = this.opts.outbox.requeueBackfillEvents && this.opts.outbox.claimBySourceIds
      ? this.opts.outbox.requeueBackfillEvents(state.missingEventIds)
      : { requeued: [] as string[], unrecoverable: [...state.missingEventIds] };
    const tombstonedSet = new Set<string>(state.tombstonedEventIds);
    const failedIds: string[] = [];
    let replayedCount = 0;
    let tombstonedCount = 0;

    for (let offset = 0; offset < requeueRes.requeued.length; offset += this.opts.batchSize) {
      const slice = requeueRes.requeued.slice(offset, offset + this.opts.batchSize);
      const claimed = this.opts.outbox.claimBySourceIds!(slice, nowIso);
      if (claimed.length === 0) continue;
      const batch = await flushBackfillBatch(this.opts, claimed, nowIso, hooks);
      replayedCount += batch.replayed;
      tombstonedCount += batch.tombstoned.length;
      for (const id of batch.tombstoned) tombstonedSet.add(id);
      for (const id of batch.failed) failedIds.push(id);
      if (batch.aborted) {
        const remaining = Math.max(0, requeueRes.requeued.length - (offset + slice.length));
        return {
          ok: false, action: 'catchup', replayedCount, tombstonedCount,
          failedCount: failedIds.length + remaining, unrecoverableEventIds: requeueRes.unrecoverable, state: this.getReport(),
        };
      }
    }

    const finalTombstoned = [...tombstonedSet];
    const currentLineage = extractLineageFields(this.opts.lineage.readState());
    if (failedIds.length > 0) {
      const uniqueFailed = [...new Set(failedIds)];
      const saved = this.writeState({
        status: 'gap_detected', previousLineage: state.previousLineage, currentLineage,
        missingEventIds: [...uniqueFailed, ...requeueRes.unrecoverable], recoverableEventIds: uniqueFailed,
        unrecoverableEventIds: requeueRes.unrecoverable, tombstonedEventIds: finalTombstoned,
        detectedAt: state.detectedAt ?? nowIso, resolvedAt: undefined, resolution: null,
      });
      return {
        ok: false, action: 'catchup', replayedCount, tombstonedCount, failedCount: uniqueFailed.length,
        unrecoverableEventIds: requeueRes.unrecoverable, state: toReconciliationReport(saved),
      };
    }
    const hasUnrec = requeueRes.unrecoverable.length > 0;
    const saved = this.writeState({
      status: hasUnrec ? 'gaps_remaining' : 'clean', previousLineage: state.previousLineage, currentLineage,
      missingEventIds: hasUnrec ? requeueRes.unrecoverable : [], recoverableEventIds: [],
      unrecoverableEventIds: requeueRes.unrecoverable, tombstonedEventIds: finalTombstoned,
      detectedAt: state.detectedAt ?? nowIso, resolvedAt: nowIso, resolution: 'catchup',
    });
    return {
      ok: true, action: 'catchup', replayedCount, tombstonedCount, failedCount: 0,
      unrecoverableEventIds: requeueRes.unrecoverable, state: toReconciliationReport(saved),
    };
  }
}
