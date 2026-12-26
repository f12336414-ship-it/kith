import {
  extractLineageFields, hasAnyLineage, isEpochMismatchError, lineagesDiffer,
  type MemoryActiveConstraintDto, type MemoryChangeEvent, type MemoryDatasetLineage,
  type MemoryLineageFields, type MemoryOutboxArtifactRef, type MemoryOutboxItem,
  type MemoryOutboxRepo, type MemoryServiceClientPort, type MemorySyncLineageState,
} from '../../contracts/memory-service-ports.js';
import type { ArtifactStorePort } from '../../contracts/repo-ports.js';
import {
  applySyncBatchResults, MemorySyncLineageTracker, verifyOutboxItemAttachments,
} from './memory-sync-lineage.js';

export interface MemorySyncWorkerOptions {
  outbox: MemoryOutboxRepo;
  client: MemoryServiceClientPort;
  artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>;
  sourceId: string;
  isEnabled?: () => boolean;
  batchSize?: number;
  changeLimit?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxAttempts?: number;
  pollIntervalMs?: number;
  cursorKey?: string;
  now?: () => number;
  onRemoteChange?: (changes: MemoryChangeEvent[], committedSeq: number) => void | Promise<void>;
  onConstraintsSynced?: (constraints: MemoryActiveConstraintDto[], committedSeq: number, lineage?: MemoryLineageFields) => void;
  onGenerationChange?: (lineage: MemoryDatasetLineage) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export interface MemoryDrainResult {
  claimed: number;
  acked: number;
  conflicts: number;
  retried: number;
  uploadedBlobs: number;
  generationChanged?: boolean;
}

export interface MemoryPollResult {
  received: number;
  cursorSeq: number;
  committedSeq: number;
  generationChanged?: boolean;
  lineage?: MemoryLineageFields;
}

function isSeqRegressed(committedSeq: number, cursorSeq: number): boolean {
  return Number.isSafeInteger(committedSeq) && committedSeq >= 0 && committedSeq < cursorSeq;
}

export class MemorySyncWorker {
  private readonly batchSize: number;
  private readonly changeLimit: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly lineage: MemorySyncLineageTracker;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private constraintsBootstrapped = false;

  constructor(private readonly opts: MemorySyncWorkerOptions) {
    this.batchSize = Math.max(1, Math.min(200, opts.batchSize ?? 50));
    this.changeLimit = Math.max(1, Math.min(500, opts.changeLimit ?? 100));
    this.baseBackoffMs = Math.max(100, opts.baseBackoffMs ?? 1000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 300_000);
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 8);
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? 5000);
    this.now = opts.now ?? (() => Date.now());
    this.lineage = new MemorySyncLineageTracker(opts.outbox, opts.cursorKey ?? 'changes_seq');
  }

  getLineageState(): MemorySyncLineageState {
    return this.lineage.readState();
  }

  private enabled(): boolean {
    return this.opts.isEnabled ? Boolean(this.opts.isEnabled()) : true;
  }

  private nextRetryIso(attempts: number): { iso: string; permanent: boolean } {
    const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.min(attempts, 12)));
    return { iso: new Date(this.now() + delay).toISOString(), permanent: attempts + 1 >= this.maxAttempts };
  }

  private async handleGenerationChange(newLineage: MemoryLineageFields): Promise<MemoryDatasetLineage> {
    const adopted = this.lineage.resetForGeneration(newLineage);
    this.constraintsBootstrapped = false;
    await this.opts.onGenerationChange?.(adopted);
    return adopted;
  }

  private requeueForGenerationChange(sendable: ReadonlyArray<{ item: MemoryOutboxItem }>, msg: string): number {
    const retryNow = new Date(this.now()).toISOString();
    for (const { item } of sendable) this.opts.outbox.markRetry(item.id, msg, retryNow, false);
    return sendable.length;
  }

  async drainOnce(): Promise<MemoryDrainResult> {
    if (!this.enabled()) return { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 };
    const items = this.opts.outbox.claimPending(this.batchSize, new Date(this.now()).toISOString());
    if (items.length === 0) return { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 };

    const sendable: Array<{ item: MemoryOutboxItem; digests: string[] }> = [];
    const uniqueBlobs = new Map<string, { meta: MemoryOutboxArtifactRef; data: Buffer }>();
    let retried = 0;

    for (const item of items) {
      const check = verifyOutboxItemAttachments(item, this.opts.artifacts);
      if (!check.ok) {
        const retry = this.nextRetryIso(item.attempts);
        this.opts.outbox.markRetry(item.id, check.error, retry.iso, retry.permanent);
        retried += 1;
        continue;
      }
      for (const ref of check.refs) {
        const key = ref.digest.toLowerCase();
        if (!uniqueBlobs.has(key)) uniqueBlobs.set(key, { meta: ref, data: check.blobs.get(key)! });
      }
      sendable.push({ item, digests: check.refs.map((r) => r.digest.toLowerCase()) });
    }
    if (sendable.length === 0) return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs: 0 };

    const startSnap = this.lineage.capture();
    let uploadedBlobs = 0;
    try {
      const readyArtifacts: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>> = [];
      for (const [digest, entry] of uniqueBlobs) {
        await this.opts.client.uploadBlob(digest, entry.data, { role: 'sync' });
        uploadedBlobs += 1;
        readyArtifacts.push({
          digest, bytes: entry.meta.bytes, mediaType: entry.meta.mediaType,
          filename: entry.meta.filename, category: entry.meta.category,
        });
      }

      const response = await this.opts.client.syncEvents(
        {
          sourceId: this.opts.sourceId,
          ...(readyArtifacts.length > 0 ? { artifacts: readyArtifacts } : {}),
          events: sendable.map(({ item, digests }) => ({
            ...item.payload,
            sensitivity: item.payload.sensitivity ?? item.sensitivity ?? 'private',
            ...(digests.length > 0 ? { artifactDigests: digests } : {}),
          })),
        },
        { role: 'sync' },
        startSnap.lineage.generationId ? { expectedGenerationId: startSnap.lineage.generationId } : undefined,
      );

      const resLineage = extractLineageFields(response);
      if (this.lineage.isStale(startSnap.version)) {
        retried += this.requeueForGenerationChange(sendable, 'Stale write ack discarded after generation change');
        return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs, generationChanged: false };
      }
      if (lineagesDiffer(startSnap.lineage, resLineage) || isSeqRegressed(response.committedSeq, startSnap.state.cursorSeq)) {
        await this.handleGenerationChange(resLineage);
        retried += this.requeueForGenerationChange(sendable, 'Write ack generation mismatch; retrying on new generation');
        return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs, generationChanged: true };
      }
      if (hasAnyLineage(resLineage)) this.lineage.adoptLineageKeepingCursor(resLineage, startSnap.version);

      const settled = applySyncBatchResults(
        this.opts.outbox, sendable, response.results, (n) => this.nextRetryIso(n), new Date(this.now()).toISOString(),
      );
      return {
        claimed: items.length, acked: settled.acked, conflicts: settled.conflicts,
        retried: retried + settled.retried, uploadedBlobs, generationChanged: false,
      };
    } catch (err) {
      if (isEpochMismatchError(err)) {
        const current = this.lineage.readState();
        const shouldSwitch = !this.lineage.isStale(startSnap.version) || lineagesDiffer(current, err.lineage);
        if (shouldSwitch) await this.handleGenerationChange(err.lineage);
        retried += this.requeueForGenerationChange(sendable, err.message);
        return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs, generationChanged: shouldSwitch };
      }
      const msg = err instanceof Error ? err.message : String(err);
      for (const { item } of sendable) {
        const retry = this.nextRetryIso(item.attempts);
        this.opts.outbox.markRetry(item.id, msg, retry.iso, retry.permanent);
        retried += 1;
      }
      this.opts.onError?.(err);
      return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs };
    }
  }

  async pollChangesOnce(): Promise<MemoryPollResult> {
    if (!this.enabled()) return { received: 0, cursorSeq: this.lineage.readState().cursorSeq, committedSeq: 0 };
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
        const shouldSwitch = !this.lineage.isStale(startSnap.version) || lineagesDiffer(current, err.lineage);
        const adopted = shouldSwitch ? await this.handleGenerationChange(err.lineage) : current;
        return { received: 0, cursorSeq: 0, committedSeq: err.committedSeq, generationChanged: shouldSwitch, lineage: adopted };
      }
      throw err;
    }

    const resLineage = extractLineageFields(res);
    if (this.lineage.isStale(startSnap.version)) {
      const current = this.lineage.readState();
      return { received: 0, cursorSeq: current.cursorSeq, committedSeq: res.committedSeq, generationChanged: false, lineage: extractLineageFields(current) };
    }
    if (lineagesDiffer(startSnap.lineage, resLineage) || isSeqRegressed(res.committedSeq, startSnap.state.cursorSeq)) {
      const adopted = await this.handleGenerationChange(resLineage);
      return { received: 0, cursorSeq: 0, committedSeq: res.committedSeq, generationChanged: true, lineage: adopted };
    }
    if (res.changes.length === 0) {
      if (hasAnyLineage(resLineage)) this.lineage.adoptLineageKeepingCursor(resLineage, startSnap.version);
      return { received: 0, cursorSeq: startSnap.state.cursorSeq, committedSeq: res.committedSeq, generationChanged: false, lineage: resLineage };
    }
    await this.opts.onRemoteChange?.(res.changes, res.committedSeq);
    if (this.lineage.isStale(startSnap.version)) {
      const current = this.lineage.readState();
      return { received: 0, cursorSeq: current.cursorSeq, committedSeq: res.committedSeq, generationChanged: false, lineage: extractLineageFields(current) };
    }
    const maxSeq = res.changes.reduce((acc, ch) => Math.max(acc, ch.seq), startSnap.state.cursorSeq);
    this.lineage.advanceCursor(maxSeq, resLineage, startSnap.version);
    return { received: res.changes.length, cursorSeq: maxSeq, committedSeq: res.committedSeq, generationChanged: false, lineage: resLineage };
  }

  async syncActiveConstraintsOnce(): Promise<number> {
    if (!this.enabled() || !this.opts.client.listActiveConstraints) return 0;
    const startSnap = this.lineage.capture();
    const res = await this.opts.client.listActiveConstraints({ role: 'sync' });
    const resLineage = extractLineageFields(res);
    if (this.lineage.isStale(startSnap.version)) {
      const current = this.lineage.readState();
      if (!hasAnyLineage(resLineage) || lineagesDiffer(current, resLineage)) return 0;
    } else if (lineagesDiffer(startSnap.lineage, resLineage) || isSeqRegressed(res.committedSeq, startSnap.state.cursorSeq)) {
      await this.handleGenerationChange(resLineage);
    } else if (hasAnyLineage(resLineage)) {
      this.lineage.adoptLineageKeepingCursor(resLineage, startSnap.version);
    }
    this.opts.onConstraintsSynced?.(res.constraints, res.committedSeq, hasAnyLineage(resLineage) ? resLineage : undefined);
    this.constraintsBootstrapped = true;
    return res.constraints.length;
  }

  async tick(): Promise<{ drain: MemoryDrainResult; poll: MemoryPollResult | null }> {
    if (this.running || !this.enabled()) {
      return { drain: { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 }, poll: null };
    }
    this.running = true;
    try {
      const drain = await this.drainOnce();
      let poll: MemoryPollResult | null = null;
      let shouldRefreshConstraints = !this.constraintsBootstrapped || drain.acked > 0 || Boolean(drain.generationChanged);
      try {
        const curBefore = this.lineage.readState().cursorSeq;
        poll = await this.pollChangesOnce();
        if (poll && (poll.cursorSeq > curBefore || poll.generationChanged)) shouldRefreshConstraints = true;
      } catch (err) {
        this.opts.onError?.(err);
      }
      if (shouldRefreshConstraints) {
        try { await this.syncActiveConstraintsOnce(); } catch (err) { this.opts.onError?.(err); }
      }
      return { drain, poll };
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
