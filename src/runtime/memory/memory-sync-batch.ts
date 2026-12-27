import {
  extractLineageFields, hasAnyLineage, isEpochMismatchError, isForeignDatasetSwitch, lineagesDiffer,
  type MemoryIngestMode, type MemoryLineageFields, type MemoryOutboxArtifactRef,
  type MemoryOutboxItem, type MemoryOutboxRepo, type MemoryReconciliationPauseReason,
  type MemoryReconciliationReport, type MemoryServiceClientPort, type MemorySyncEventsResponse,
  type MemorySyncLineageState, type MemorySyncStats,
} from '../../contracts/memory-service-ports.js';
import type { ArtifactStorePort } from '../../contracts/repo-ports.js';
import {
  applySyncBatchResults, type MemorySyncLineageTracker, verifyOutboxItemAttachments,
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
  onRemoteChange?: (changes: import('../../contracts/memory-service-ports.js').MemoryChangeEvent[], committedSeq: number) => void | Promise<void>;
  onConstraintsSynced?: (constraints: import('../../contracts/memory-service-ports.js').MemoryActiveConstraintDto[], committedSeq: number, lineage?: MemoryLineageFields) => void;
  onGenerationChange?: (lineage: import('../../contracts/memory-service-ports.js').MemoryDatasetLineage) => void | Promise<void>;
  onDatasetMismatch?: (info: { previousLineage: MemoryLineageFields; currentLineage: MemoryLineageFields }) => void | Promise<void>;
  onError?: (err: unknown) => void;
}

export interface MemoryDrainResult {
  claimed: number; acked: number; conflicts: number; retried: number; uploadedBlobs: number;
  generationChanged?: boolean; datasetMismatch?: boolean;
  paused?: boolean; pauseReason?: MemoryReconciliationPauseReason;
}

export interface MemoryPollResult {
  received: number; cursorSeq: number; committedSeq: number;
  generationChanged?: boolean; datasetMismatch?: boolean; lineage?: MemoryLineageFields;
}

export interface MemorySyncWorkerStatus {
  enabled: boolean; running: boolean; outboundPaused: boolean;
  pauseReason: MemoryReconciliationPauseReason | null;
  lineage: MemorySyncLineageState; outbox: MemorySyncStats; reconciliation: MemoryReconciliationReport;
}

export const EMPTY_MEMORY_DRAIN: MemoryDrainResult = { claimed: 0, acked: 0, conflicts: 0, retried: 0, uploadedBlobs: 0 };

export function isCommittedSeqRegressed(committedSeq: number, cursorSeq: number): boolean {
  return Number.isSafeInteger(committedSeq) && committedSeq >= 0 && committedSeq < cursorSeq;
}

export interface SendableOutboxEntry {
  item: MemoryOutboxItem;
  digests: string[];
}

export interface PreparedSyncBatch {
  sendable: SendableOutboxEntry[];
  uniqueBlobs: Map<string, { meta: MemoryOutboxArtifactRef; data: Buffer }>;
  attachmentFailedIds: string[];
}

export function prepareSendableBatch(
  items: readonly MemoryOutboxItem[],
  artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>,
  outbox: Pick<MemoryOutboxRepo, 'markRetry'>,
  nextRetryIso: (attempts: number) => { iso: string; permanent: boolean },
): PreparedSyncBatch {
  const sendable: SendableOutboxEntry[] = [];
  const uniqueBlobs = new Map<string, { meta: MemoryOutboxArtifactRef; data: Buffer }>();
  const attachmentFailedIds: string[] = [];
  for (const item of items) {
    const check = verifyOutboxItemAttachments(item, artifacts);
    if (!check.ok) {
      const retry = nextRetryIso(item.attempts);
      outbox.markRetry(item.id, check.error, retry.iso, retry.permanent);
      attachmentFailedIds.push(item.sourceEventId);
      continue;
    }
    for (const ref of check.refs) {
      const key = ref.digest.toLowerCase();
      if (!uniqueBlobs.has(key)) uniqueBlobs.set(key, { meta: ref, data: check.blobs.get(key)! });
    }
    sendable.push({ item, digests: check.refs.map((r) => r.digest.toLowerCase()) });
  }
  return { sendable, uniqueBlobs, attachmentFailedIds };
}

export async function uploadAndSyncBatch(
  client: Pick<MemoryServiceClientPort, 'uploadBlob' | 'syncEvents'>,
  sourceId: string,
  sendable: readonly SendableOutboxEntry[],
  uniqueBlobs: ReadonlyMap<string, { meta: MemoryOutboxArtifactRef; data: Buffer }>,
  opts: { expectedGenerationId?: string; ingestMode?: MemoryIngestMode; forceEventIngestMode?: MemoryIngestMode } = {},
): Promise<{ response: MemorySyncEventsResponse; uploadedBlobs: number }> {
  const readyArtifacts: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>> = [];
  let uploadedBlobs = 0;
  for (const [digest, entry] of uniqueBlobs) {
    await client.uploadBlob(digest, entry.data, { role: 'sync' });
    uploadedBlobs += 1;
    readyArtifacts.push({
      digest, bytes: entry.meta.bytes, mediaType: entry.meta.mediaType,
      filename: entry.meta.filename, category: entry.meta.category,
    });
  }
  const response = await client.syncEvents(
    {
      sourceId,
      ...(readyArtifacts.length > 0 ? { artifacts: readyArtifacts } : {}),
      ...(opts.ingestMode ? { ingestMode: opts.ingestMode } : {}),
      events: sendable.map(({ item, digests }) => ({
        ...item.payload,
        ...(opts.forceEventIngestMode ? { ingestMode: opts.forceEventIngestMode } : {}),
        sensitivity: item.payload.sensitivity ?? item.sensitivity ?? 'private',
        ...(digests.length > 0 ? { artifactDigests: digests } : {}),
      })),
    },
    { role: 'sync' },
    opts.expectedGenerationId ? { expectedGenerationId: opts.expectedGenerationId } : undefined,
  );
  return { response, uploadedBlobs };
}

export async function checkForeignDatasetBeforeBlobUpload(
  client: Pick<MemoryServiceClientPort, 'health'>,
  expectedLineage: MemoryLineageFields,
): Promise<MemoryLineageFields | null> {
  if (!expectedLineage.datasetId || typeof client.health !== 'function') return null;
  const h = await client.health({ role: 'sync' });
  const serverLineage = extractLineageFields(h);
  return isForeignDatasetSwitch(expectedLineage, serverLineage) ? serverLineage : null;
}

export function requeueSendable(
  outbox: Pick<MemoryOutboxRepo, 'markRetry'>,
  sendable: readonly SendableOutboxEntry[],
  msg: string,
  retryIso: string,
): number {
  for (const { item } of sendable) outbox.markRetry(item.id, msg, retryIso, false);
  return sendable.length;
}

export function markSendableBackoff(
  outbox: Pick<MemoryOutboxRepo, 'markRetry'>,
  sendable: readonly SendableOutboxEntry[],
  msg: string,
  nextRetryIso: (attempts: number) => { iso: string; permanent: boolean },
): string[] {
  const failed: string[] = [];
  for (const { item } of sendable) {
    const retry = nextRetryIso(item.attempts);
    outbox.markRetry(item.id, msg, retry.iso, retry.permanent);
    failed.push(item.sourceEventId);
  }
  return failed;
}

export async function flushBackfillBatch(
  deps: {
    outbox: MemoryOutboxRepo;
    client: MemoryServiceClientPort;
    artifacts: Pick<ArtifactStorePort, 'readArtifactBinary'>;
    lineage: MemorySyncLineageTracker;
    sourceId: string;
    nextRetryIso: (attempts: number) => { iso: string; permanent: boolean };
    onError?: (err: unknown) => void;
  },
  items: readonly MemoryOutboxItem[],
  nowIso: string,
  hooks: {
    onForeignDataset: (prev: MemoryLineageFields, next: MemoryLineageFields) => Promise<void>;
    onSameDatasetDivergence: (prev: MemoryLineageFields, next: MemoryLineageFields) => Promise<void>;
  },
): Promise<{ replayed: number; tombstoned: string[]; failed: string[]; aborted: boolean }> {
  const { sendable, uniqueBlobs, attachmentFailedIds } = prepareSendableBatch(
    items, deps.artifacts, deps.outbox, deps.nextRetryIso,
  );
  const failed = [...attachmentFailedIds];
  if (sendable.length === 0) return { replayed: 0, tombstoned: [], failed, aborted: false };
  const startSnap = deps.lineage.capture();
  try {
    const { response } = await uploadAndSyncBatch(deps.client, deps.sourceId, sendable, uniqueBlobs, {
      expectedGenerationId: startSnap.lineage.generationId, ingestMode: 'backfill', forceEventIngestMode: 'backfill',
    });
    const resLineage = extractLineageFields(response);
    if (isForeignDatasetSwitch(startSnap.lineage, resLineage)) {
      requeueSendable(deps.outbox, sendable, 'Foreign dataset detected during catchup', nowIso);
      await hooks.onForeignDataset(startSnap.lineage, resLineage);
      return { replayed: 0, tombstoned: [], failed: [...failed, ...sendable.map((s) => s.item.sourceEventId)], aborted: true };
    }
    if (deps.lineage.isStale(startSnap.version) || lineagesDiffer(startSnap.lineage, resLineage)) {
      requeueSendable(deps.outbox, sendable, 'Generation changed during catchup', nowIso);
      if (lineagesDiffer(startSnap.lineage, resLineage)) await hooks.onSameDatasetDivergence(startSnap.lineage, resLineage);
      return { replayed: 0, tombstoned: [], failed: [...failed, ...sendable.map((s) => s.item.sourceEventId)], aborted: true };
    }
    if (hasAnyLineage(resLineage)) deps.lineage.adoptLineageKeepingCursor(resLineage, startSnap.version);
    applySyncBatchResults(deps.outbox, sendable, response.results, deps.nextRetryIso, nowIso);
    const byId = new Map(response.results.map((r) => [r.sourceEventId, r]));
    let replayed = 0;
    const tombstoned: string[] = [];
    for (const { item } of sendable) {
      const r = byId.get(item.sourceEventId);
      if (r?.status === 'inserted' || r?.status === 'deduplicated') replayed += 1;
      else if (r?.status === 'tombstoned') tombstoned.push(item.sourceEventId);
      else failed.push(item.sourceEventId);
    }
    return { replayed, tombstoned, failed, aborted: false };
  } catch (err) {
    if (isEpochMismatchError(err)) {
      requeueSendable(deps.outbox, sendable, err.message, nowIso);
      if (isForeignDatasetSwitch(startSnap.lineage, err.lineage)) await hooks.onForeignDataset(startSnap.lineage, err.lineage);
      else await hooks.onSameDatasetDivergence(startSnap.lineage, err.lineage);
      return { replayed: 0, tombstoned: [], failed: [...failed, ...sendable.map((s) => s.item.sourceEventId)], aborted: true };
    }
    const msg = err instanceof Error ? err.message : String(err);
    failed.push(...markSendableBackoff(deps.outbox, sendable, msg, deps.nextRetryIso));
    deps.onError?.(err);
    return { replayed: 0, tombstoned: [], failed, aborted: false };
  }
}
