import type {
  MemoryChangeEvent,
  MemoryOutboxArtifactRef,
  MemoryOutboxItem,
  MemoryOutboxRepo,
  MemoryServiceClientPort,
} from '../contracts/memory-service-ports.js';
import type { ArtifactStorePort } from '../contracts/repo-ports.js';

export interface MemorySyncWorkerOptions {
  outbox: MemoryOutboxRepo;
  client: MemoryServiceClientPort;
  artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>;
  sourceId: string;
  batchSize?: number;
  changeLimit?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxAttempts?: number;
  pollIntervalMs?: number;
  cursorKey?: string;
  now?: () => number;
  onRemoteChange?: (changes: MemoryChangeEvent[], committedSeq: number) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export interface MemoryDrainResult {
  claimed: number;
  acked: number;
  conflicts: number;
  retried: number;
  uploadedBlobs: number;
}

export interface MemoryPollResult {
  received: number;
  cursorSeq: number;
  committedSeq: number;
}

export class MemorySyncWorker {
  private readonly batchSize: number;
  private readonly changeLimit: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly cursorKey: string;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly opts: MemorySyncWorkerOptions) {
    this.batchSize = Math.max(1, Math.min(200, opts.batchSize ?? 50));
    this.changeLimit = Math.max(1, Math.min(500, opts.changeLimit ?? 100));
    this.baseBackoffMs = Math.max(100, opts.baseBackoffMs ?? 1000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, opts.maxBackoffMs ?? 300_000);
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 8);
    this.pollIntervalMs = Math.max(250, opts.pollIntervalMs ?? 5000);
    this.cursorKey = opts.cursorKey ?? 'changes_seq';
    this.now = opts.now ?? (() => Date.now());
  }

  private nextRetryIso(attempts: number): { iso: string; permanent: boolean } {
    const nextAttempts = attempts + 1;
    const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.min(attempts, 12)));
    return { iso: new Date(this.now() + delay).toISOString(), permanent: nextAttempts >= this.maxAttempts };
  }

  private async uploadBatchArtifacts(
    items: readonly MemoryOutboxItem[]
  ): Promise<{ ready: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>>; uploaded: number }> {
    const unique = new Map<string, MemoryOutboxArtifactRef>();
    for (const item of items) {
      for (const att of item.attachments) {
        if (att.category === 'ephemeral_ui') continue;
        if (!unique.has(att.digest)) unique.set(att.digest, att);
      }
    }
    const ready: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>> = [];
    let uploaded = 0;
    for (const att of unique.values()) {
      const bin = this.opts.artifacts.readArtifactBinary(att.relPath);
      if (!bin) continue;
      if (bin.data.byteLength !== att.bytes) continue;
      await this.opts.client.uploadBlob(att.digest, bin.data, { role: 'sync' });
      uploaded += 1;
      ready.push({
        digest: att.digest,
        bytes: att.bytes,
        mediaType: att.mediaType,
        filename: att.filename,
        category: att.category,
      });
    }
    return { ready, uploaded };
  }

  async drainOnce(): Promise<MemoryDrainResult> {
    const nowIso = new Date(this.now()).toISOString();
    const items = this.opts.outbox.claimPending(this.batchSize, nowIso);
    if (items.length === 0) {
      return { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 };
    }
    let uploadedBlobs = 0;
    try {
      const blobRes = await this.uploadBatchArtifacts(items);
      uploadedBlobs = blobRes.uploaded;
      const response = await this.opts.client.syncEvents(
        {
          sourceId: this.opts.sourceId,
          ...(blobRes.ready.length > 0 ? { artifacts: blobRes.ready } : {}),
          events: items.map((i) => i.payload),
        },
        { role: 'sync' }
      );
      const bySourceId = new Map(response.results.map((r) => [r.sourceEventId, r]));
      const ackIds: number[] = [];
      let conflicts = 0;
      let retried = 0;
      for (const item of items) {
        const res = bySourceId.get(item.sourceEventId);
        if (!res) {
          const retry = this.nextRetryIso(item.attempts);
          this.opts.outbox.markRetry(item.id, 'Missing event result in sync response', retry.iso, retry.permanent);
          retried += 1;
        } else if (res.status === 'inserted' || res.status === 'deduplicated' || res.status === 'tombstoned') {
          ackIds.push(item.id);
        } else if (res.status === 'conflict') {
          this.opts.outbox.markConflict(item.id, res.error ?? 'Conflicting event payload for sourceEventId');
          conflicts += 1;
        }
      }
      if (ackIds.length > 0) this.opts.outbox.markAcked(ackIds, new Date(this.now()).toISOString());
      return { claimed: items.length, acked: ackIds.length, conflicts, retried, uploadedBlobs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const item of items) {
        const retry = this.nextRetryIso(item.attempts);
        this.opts.outbox.markRetry(item.id, msg, retry.iso, retry.permanent);
      }
      this.opts.onError?.(err);
      return { claimed: items.length, acked: 0, conflicts: 0, retried: items.length, uploadedBlobs };
    }
  }

  async pollChangesOnce(): Promise<MemoryPollResult> {
    const cur = this.opts.outbox.getCursor(this.cursorKey);
    const res = await this.opts.client.listChanges(cur, this.changeLimit, { role: 'sync' });
    if (res.changes.length === 0) {
      return { received: 0, cursorSeq: cur, committedSeq: res.committedSeq };
    }
    await this.opts.onRemoteChange?.(res.changes, res.committedSeq);
    const maxSeq = res.changes.reduce((acc, ch) => Math.max(acc, ch.seq), cur);
    this.opts.outbox.setCursor(maxSeq, this.cursorKey);
    return { received: res.changes.length, cursorSeq: maxSeq, committedSeq: res.committedSeq };
  }

  async tick(): Promise<{ drain: MemoryDrainResult; poll: MemoryPollResult | null }> {
    if (this.running) {
      return {
        drain: { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 },
        poll: null,
      };
    }
    this.running = true;
    try {
      const drain = await this.drainOnce();
      let poll: MemoryPollResult | null = null;
      try {
        poll = await this.pollChangesOnce();
      } catch (err) {
        this.opts.onError?.(err);
      }
      return { drain, poll };
    } finally {
      this.running = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
