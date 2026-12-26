import { createHash } from 'node:crypto';
import type {
  MemoryActiveConstraintDto,
  MemoryChangeEvent,
  MemoryOutboxArtifactRef,
  MemoryOutboxItem,
  MemoryOutboxRepo,
  MemoryServiceClientPort,
} from '../../contracts/memory-service-ports.js';
import type { ArtifactStorePort } from '../../contracts/repo-ports.js';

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
  onConstraintsSynced?: (constraints: MemoryActiveConstraintDto[], committedSeq: number) => void;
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
  private constraintsBootstrapped = false;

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

  private enabled(): boolean {
    return this.opts.isEnabled ? Boolean(this.opts.isEnabled()) : true;
  }

  private nextRetryIso(attempts: number): { iso: string; permanent: boolean } {
    const nextAttempts = attempts + 1;
    const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.min(attempts, 12)));
    return { iso: new Date(this.now() + delay).toISOString(), permanent: nextAttempts >= this.maxAttempts };
  }

  private verifyItemAttachments(
    item: MemoryOutboxItem
  ): { ok: true; refs: MemoryOutboxArtifactRef[]; blobs: Map<string, Buffer> } | { ok: false; error: string } {
    const refs: MemoryOutboxArtifactRef[] = [];
    const blobs = new Map<string, Buffer>();
    for (const att of item.attachments) {
      if (att.category === 'ephemeral_ui') continue;
      const bin = this.opts.artifacts.readArtifactBinary(att.relPath);
      if (!bin) return { ok: false, error: `Attachment missing: ${att.relPath}` };
      if (bin.data.byteLength !== att.bytes) {
        return { ok: false, error: `Attachment size changed: ${att.relPath}` };
      }
      const actualDigest = createHash('sha256').update(bin.data).digest('hex');
      if (actualDigest !== att.digest.toLowerCase()) {
        return { ok: false, error: `Attachment digest mismatch: ${att.relPath}` };
      }
      refs.push(att);
      blobs.set(att.digest.toLowerCase(), Buffer.from(bin.data));
    }
    return { ok: true, refs, blobs };
  }

  async drainOnce(): Promise<MemoryDrainResult> {
    if (!this.enabled()) {
      return { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 };
    }
    const nowIso = new Date(this.now()).toISOString();
    const items = this.opts.outbox.claimPending(this.batchSize, nowIso);
    if (items.length === 0) {
      return { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 };
    }

    const sendable: Array<{ item: MemoryOutboxItem; digests: string[] }> = [];
    const uniqueBlobs = new Map<string, { meta: MemoryOutboxArtifactRef; data: Buffer }>();
    let retried = 0;

    for (const item of items) {
      const check = this.verifyItemAttachments(item);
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

    if (sendable.length === 0) {
      return { claimed: items.length, acked: 0, conflicts: 0, retried, uploadedBlobs: 0 };
    }

    let uploadedBlobs = 0;
    try {
      const readyArtifacts: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>> = [];
      for (const [digest, entry] of uniqueBlobs) {
        await this.opts.client.uploadBlob(digest, entry.data, { role: 'sync' });
        uploadedBlobs += 1;
        readyArtifacts.push({
          digest,
          bytes: entry.meta.bytes,
          mediaType: entry.meta.mediaType,
          filename: entry.meta.filename,
          category: entry.meta.category,
        });
      }

      const response = await this.opts.client.syncEvents(
        {
          sourceId: this.opts.sourceId,
          ...(readyArtifacts.length > 0 ? { artifacts: readyArtifacts } : {}),
          events: sendable.map(({ item, digests }) => (
            digests.length > 0 ? { ...item.payload, artifactDigests: digests } : item.payload
          )),
        },
        { role: 'sync' }
      );
      const bySourceId = new Map(response.results.map((r) => [r.sourceEventId, r]));
      const ackIds: number[] = [];
      let conflicts = 0;
      for (const { item } of sendable) {
        const res = bySourceId.get(item.sourceEventId);
        if (!res || res.status === 'missing_artifact') {
          const retry = this.nextRetryIso(item.attempts);
          this.opts.outbox.markRetry(item.id, res?.error ?? 'Missing event result in sync response', retry.iso, retry.permanent);
          retried += 1;
        } else if (res.status === 'inserted' || res.status === 'deduplicated' || res.status === 'tombstoned') {
          ackIds.push(item.id);
        } else if (res.status === 'conflict') {
          this.opts.outbox.markConflict(item.id, res.error ?? 'Conflicting event payload for sourceEventId');
          conflicts += 1;
        } else {
          const retry = this.nextRetryIso(item.attempts);
          this.opts.outbox.markRetry(
            item.id,
            res.error ?? `Unknown sync result status: ${String(res.status)}`,
            retry.iso,
            retry.permanent
          );
          retried += 1;
        }
      }
      if (ackIds.length > 0) this.opts.outbox.markAcked(ackIds, new Date(this.now()).toISOString());
      return { claimed: items.length, acked: ackIds.length, conflicts, retried, uploadedBlobs };
    } catch (err) {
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
    if (!this.enabled()) {
      return { received: 0, cursorSeq: this.opts.outbox.getCursor(this.cursorKey), committedSeq: 0 };
    }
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

  async syncActiveConstraintsOnce(): Promise<number> {
    if (!this.enabled() || !this.opts.client.listActiveConstraints) return 0;
    const res = await this.opts.client.listActiveConstraints({ role: 'sync' });
    this.opts.onConstraintsSynced?.(res.constraints, res.committedSeq);
    this.constraintsBootstrapped = true;
    return res.constraints.length;
  }

  async tick(): Promise<{ drain: MemoryDrainResult; poll: MemoryPollResult | null }> {
    if (this.running || !this.enabled()) {
      return {
        drain: { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 },
        poll: null,
      };
    }
    this.running = true;
    try {
      const drain = await this.drainOnce();
      let poll: MemoryPollResult | null = null;
      let shouldRefreshConstraints = !this.constraintsBootstrapped || drain.acked > 0;
      try {
        const curBefore = this.opts.outbox.getCursor(this.cursorKey);
        poll = await this.pollChangesOnce();
        if (poll && poll.cursorSeq > curBefore) shouldRefreshConstraints = true;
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
