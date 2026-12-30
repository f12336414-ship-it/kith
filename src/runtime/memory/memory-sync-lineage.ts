import { createHash } from 'node:crypto';
import {
  extractLineageFields,
  hasAnyLineage,
  mergeLineage,
  toDatasetLineage,
  type MemoryDatasetLineage,
  type MemoryLineageFields,
  type MemorySyncLineageState,
} from '../../contracts/memory-lineage-types.js';
import type {
  MemoryAppendResultDto,
  MemoryOutboxArtifactRef,
  MemoryOutboxItem,
  MemoryOutboxRepo,
} from '../../contracts/memory-service-ports.js';
import type { ArtifactStorePort } from '../../contracts/repo-ports.js';

export interface LineageSnapshot {
  state: MemorySyncLineageState;
  lineage: MemoryLineageFields;
  version: number;
}

export class MemorySyncLineageTracker {
  private cachedLineage: MemoryLineageFields = {};
  private transitionVersion = 0;

  constructor(
    private readonly outbox: Pick<MemoryOutboxRepo, 'getCursor' | 'setCursor' | 'getLineageState' | 'setLineageState'>,
    private readonly cursorKey: string,
  ) {}

  readState(): MemorySyncLineageState {
    if (this.outbox.getLineageState) {
      const persisted = this.outbox.getLineageState(this.cursorKey);
      this.cachedLineage = extractLineageFields(persisted);
      return persisted;
    }
    return {
      ...this.cachedLineage,
      cursorSeq: this.outbox.getCursor(this.cursorKey),
    };
  }

  capture(): LineageSnapshot {
    const state = this.readState();
    return { state, lineage: extractLineageFields(state), version: this.transitionVersion };
  }

  isStale(startVersion: number): boolean {
    return this.transitionVersion !== startVersion;
  }

  adoptLineageKeepingCursor(incoming: MemoryLineageFields, startVersion: number): MemorySyncLineageState | null {
    if (this.transitionVersion !== startVersion || !hasAnyLineage(incoming)) return null;
    const current = this.readState();
    const merged = mergeLineage(current, incoming);
    const next: MemorySyncLineageState = { ...merged, cursorSeq: current.cursorSeq };
    this.writeState(next);
    return next;
  }

  advanceCursor(newCursorSeq: number, incoming: MemoryLineageFields, startVersion: number): boolean {
    if (this.transitionVersion !== startVersion) return false;
    const current = this.readState();
    const merged = mergeLineage(current, incoming);
    this.writeState({ ...merged, cursorSeq: Math.max(current.cursorSeq, newCursorSeq) });
    return true;
  }

  resetForGeneration(newLineage: MemoryLineageFields): MemoryDatasetLineage {
    const clean = extractLineageFields(newLineage);
    this.transitionVersion += 1;
    this.writeState({ ...clean, cursorSeq: 0 });
    return toDatasetLineage(clean);
  }

  bumpVersion(): void {
    this.transitionVersion += 1;
  }

  private writeState(state: MemorySyncLineageState): void {
    this.cachedLineage = extractLineageFields(state);
    if (this.outbox.setLineageState) {
      this.outbox.setLineageState(state, this.cursorKey);
    } else {
      this.outbox.setCursor(state.cursorSeq, this.cursorKey);
    }
  }
}

export function verifyOutboxItemAttachments(
  item: MemoryOutboxItem,
  artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>,
): { ok: true; refs: MemoryOutboxArtifactRef[]; blobs: Map<string, Buffer> } | { ok: false; error: string } {
  const refs: MemoryOutboxArtifactRef[] = [];
  const blobs = new Map<string, Buffer>();
  for (const att of item.attachments) {
    if (att.category === 'ephemeral_ui') continue;
    const bin = artifacts.readArtifactBinary(att.relPath);
    if (!bin) return { ok: false, error: `Attachment missing: ${att.relPath}` };
    if (bin.data.byteLength !== att.bytes) return { ok: false, error: `Attachment size changed: ${att.relPath}` };
    const actualDigest = createHash('sha256').update(bin.data).digest('hex');
    if (actualDigest !== att.digest.toLowerCase()) return { ok: false, error: `Attachment digest mismatch: ${att.relPath}` };
    refs.push(att);
    blobs.set(att.digest.toLowerCase(), Buffer.from(bin.data));
  }
  return { ok: true, refs, blobs };
}

export function applySyncBatchResults(
  outbox: Pick<MemoryOutboxRepo, 'markAcked' | 'markConflict' | 'markRetry'>,
  sendable: ReadonlyArray<{ item: MemoryOutboxItem }>,
  results: readonly MemoryAppendResultDto[],
  nextRetry: (attempts: number) => { iso: string; permanent: boolean },
  ackedAtIso: string,
): { acked: number; conflicts: number; retried: number } {
  const bySourceId = new Map(results.map((r) => [r.sourceEventId, r]));
  const ackIds: number[] = [];
  let conflicts = 0;
  let retried = 0;
  for (const { item } of sendable) {
    const res = bySourceId.get(item.sourceEventId);
    if (!res || res.status === 'missing_artifact') {
      const retry = nextRetry(item.attempts);
      outbox.markRetry(item.id, res?.error ?? 'Missing event result in sync response', retry.iso, retry.permanent);
      retried += 1;
    } else if (res.status === 'inserted' || res.status === 'deduplicated' || res.status === 'tombstoned') {
      ackIds.push(item.id);
    } else if (res.status === 'conflict') {
      outbox.markConflict(item.id, res.error ?? 'Conflicting event payload for sourceEventId');
      conflicts += 1;
    } else {
      const retry = nextRetry(item.attempts);
      outbox.markRetry(item.id, res.error ?? `Unknown sync result status: ${String(res.status)}`, retry.iso, retry.permanent);
      retried += 1;
    }
  }
  if (ackIds.length > 0) outbox.markAcked(ackIds, ackedAtIso);
  return { acked: ackIds.length, conflicts, retried };
}
