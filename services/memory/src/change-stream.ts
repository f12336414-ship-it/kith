import { getDatasetInfo } from './dataset-lineage.js';
import type { MemoryCoreStore } from './store.js';
import type { EntityKind, Sensitivity } from './types.js';

export interface ChangeFeedRelation {
  type: string;
  toKind: EntityKind;
  toId: string;
}

export interface ChangeFeedEntry {
  seq: number;
  datasetId: string;
  epoch: number;
  operation: string;
  targetKind: EntityKind;
  targetId: string;
  revision: number | null;
  sensitivity: Sensitivity;
  scope: string | null;
  text: string | null;
  actor: string | null;
  occurredAt: string;
  artifactIds: string[];
  relations: ChangeFeedRelation[];
  tombstoneKeyHash: string | null;
  deleted: boolean;
  metadata: Record<string, unknown> | null;
  extensions: Record<string, unknown> | null;
}

export interface ChangeFeedPage {
  datasetId: string;
  epoch: number;
  entries: ChangeFeedEntry[];
  nextSeq: number;
  hasMore: boolean;
}

export interface RebuildBatchItem {
  targetKind: 'event' | 'memory';
  targetId: string;
  revision?: number;
  text: string;
  occurredAt: string;
  workId?: string;
  sensitivity: Sensitivity;
  metadata: Record<string, unknown>;
}

function parseSensitivity(raw: unknown): Sensitivity {
  return raw === 'public' || raw === 'work' || raw === 'private' || raw === 'sensitive' ? raw : 'private';
}

function loadOutgoingRelations(
  store: MemoryCoreStore,
  ownerId: string,
  fromKind: EntityKind,
  fromId: string
): ChangeFeedRelation[] {
  const rows = store.db.prepare(
    `SELECT type, to_kind, to_id FROM relations WHERE owner_id = ? AND from_kind = ? AND from_id = ?`
  ).all(ownerId, fromKind, fromId) as Array<{ type: string; to_kind: EntityKind; to_id: string }>;
  return rows.map((r) => ({ type: String(r.type), toKind: r.to_kind, toId: String(r.to_id) }));
}

function hydrateChangeEntry(
  store: MemoryCoreStore,
  ownerId: string,
  datasetId: string,
  epoch: number,
  row: Record<string, unknown>
): ChangeFeedEntry {
  const seq = Number(row.seq);
  const operation = String(row.operation);
  const targetKind = String(row.target_kind) as EntityKind;
  const targetId = String(row.target_id);
  const revision = row.revision === null || row.revision === undefined ? null : Number(row.revision);
  const tombstoneKeyHash = typeof row.tombstone_key_hash === 'string' ? row.tombstone_key_hash : null;
  const recordedAt = String(row.recorded_at);

  const base: ChangeFeedEntry = {
    seq, datasetId, epoch, operation, targetKind, targetId, revision,
    sensitivity: 'private', scope: null, text: null, actor: null, occurredAt: recordedAt,
    artifactIds: [], relations: [], tombstoneKeyHash, deleted: false, metadata: null, extensions: null,
  };

  if (targetKind === 'event') {
    const ev = store.getEventById(ownerId, targetId);
    const deleted = operation === 'event_deleted' || !ev || ev.deletedAt !== null || ev.body === null;
    if (deleted) return { ...base, sensitivity: ev?.sensitivity ?? 'private', scope: ev?.context?.workId ?? null, actor: ev?.actor ?? null, occurredAt: ev?.occurredAt ?? recordedAt, deleted: true };
    const relations = loadOutgoingRelations(store, ownerId, 'event', targetId);
    const artifactIds = relations.filter((r) => r.toKind === 'artifact').map((r) => r.toId);
    return {
      ...base,
      sensitivity: ev.sensitivity,
      scope: ev.context?.workId ?? null,
      text: ev.body,
      actor: ev.actor,
      occurredAt: ev.occurredAt,
      artifactIds,
      relations,
      deleted: false,
      metadata: {
        ...(ev.metadata ?? {}),
        kind: ev.kind,
        actor: ev.actor,
        seq: ev.seq,
        ...(operation === 'event_artifacts_attached' ? { event_artifacts_attached: true } : {}),
        ...(artifactIds.length > 0 ? { artifact_ids: artifactIds } : {}),
      },
      extensions: ev.extensions ?? null,
    };
  }

  if (targetKind === 'memory') {
    const mem = store.getMemoryById(ownerId, targetId, revision ?? undefined);
    const deleted = operation === 'memory_deleted' || operation === 'memory_withdrawn' || !mem || mem.status === 'withdrawn';
    if (deleted) return { ...base, sensitivity: mem?.sensitivity ?? 'private', scope: mem?.appliesTo ?? null, occurredAt: mem?.validFrom ?? recordedAt, deleted: true };
    const relations = loadOutgoingRelations(store, ownerId, 'memory', targetId);
    return {
      ...base,
      sensitivity: mem.sensitivity,
      scope: mem.appliesTo,
      text: `${mem.subject}: ${mem.value}`,
      occurredAt: mem.validFrom,
      artifactIds: mem.artifactIds,
      relations,
      deleted: false,
      metadata: {
        ...(mem.metadata ?? {}),
        kind: mem.kind,
        basis: mem.basis,
        status: mem.status,
        seq: mem.seq,
        source_event_ids: mem.sourceEventIds,
        ...(mem.artifactIds.length > 0 ? { artifact_ids: mem.artifactIds } : {}),
      },
      extensions: mem.extensions ?? null,
    };
  }

  if (targetKind === 'artifact') {
    const art = store.getArtifactById(ownerId, targetId);
    const deleted = operation === 'artifact_deleted' || !art || art.deletedAt !== null;
    if (deleted) return { ...base, sensitivity: art?.sensitivity ?? 'private', deleted: true };
    return {
      ...base,
      sensitivity: art.sensitivity,
      artifactIds: [targetId],
      deleted: false,
      metadata: { digest: art.digest, mediaType: art.mediaType, filename: art.filename, category: art.category },
      extensions: art.extensions ?? null,
    };
  }

  const identity = store.getIdentity(ownerId, targetId);
  return {
    ...base,
    text: identity ? identity.canonicalName : null,
    deleted: !identity,
    metadata: identity ? { kind: identity.kind, status: identity.status, mergedIntoId: identity.mergedIntoId } : null,
    extensions: identity?.extensions ?? null,
  };
}

export function scanChangeFeed(
  store: MemoryCoreStore,
  ownerId: string,
  afterSeq = 0,
  limit = 100
): ChangeFeedPage {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const safeAfter = Math.max(0, Math.trunc(afterSeq));
  const { datasetId, epoch } = getDatasetInfo(store.db);
  const rawRows = store.db.prepare(
    `SELECT owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at
     FROM changes WHERE owner_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`
  ).all(ownerId, safeAfter, safeLimit + 1) as Array<Record<string, unknown>>;
  const hasMore = rawRows.length > safeLimit;
  const pageRows = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
  const entries = pageRows.map((row) => hydrateChangeEntry(store, ownerId, datasetId, epoch, row));
  const nextSeq = entries.length > 0 ? entries[entries.length - 1].seq : safeAfter;
  return { datasetId, epoch, entries, nextSeq, hasMore };
}

export function* scanRebuildBatches(
  store: MemoryCoreStore,
  ownerId: string,
  snapshotSeq: number,
  batchSize = 200
): Generator<RebuildBatchItem[], void, undefined> {
  const safeBatch = Math.max(1, Math.min(500, Math.trunc(batchSize)));
  const evStmt = store.db.prepare(
    `SELECT e.event_id, e.body, e.occurred_at, e.kind, e.actor, e.seq, e.sensitivity, c.work_id
     FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id
     WHERE e.owner_id = ? AND e.seq > ? AND e.seq <= ? AND e.deleted_at IS NULL AND e.body IS NOT NULL
     ORDER BY e.seq ASC LIMIT ?`
  );
  const artStmt = store.db.prepare(
    `SELECT to_id FROM relations WHERE owner_id = ? AND from_kind = 'event' AND from_id = ? AND to_kind = 'artifact'`
  );
  let lastEvSeq = 0;
  for (;;) {
    const rows = evStmt.all(ownerId, lastEvSeq, snapshotSeq, safeBatch) as Array<Record<string, unknown>>;
    if (rows.length === 0) break;
    const chunk: RebuildBatchItem[] = [];
    for (const r of rows) {
      const eventId = String(r.event_id);
      const seq = Number(r.seq);
      const artIds = (artStmt.all(ownerId, eventId) as Array<{ to_id: string }>).map((a) => String(a.to_id));
      chunk.push({
        targetKind: 'event',
        targetId: eventId,
        text: String(r.body),
        occurredAt: String(r.occurred_at),
        ...(typeof r.work_id === 'string' ? { workId: r.work_id } : {}),
        sensitivity: parseSensitivity(r.sensitivity),
        metadata: {
          kind: String(r.kind),
          actor: String(r.actor),
          seq,
          ...(artIds.length > 0 ? { artifact_ids: artIds } : {}),
        },
      });
      lastEvSeq = seq;
    }
    yield chunk;
    if (rows.length < safeBatch) break;
  }

  const memStmt = store.db.prepare(
    `SELECT memory_id, revision, kind, subject, value, valid_from, applies_to, basis, seq,
            sensitivity, source_event_ids_json, artifact_ids_json
     FROM memories
     WHERE owner_id = ? AND seq <= ? AND status = 'active'
       AND (seq > ? OR (seq = ? AND (memory_id > ? OR (memory_id = ? AND revision > ?))))
     ORDER BY seq ASC, memory_id ASC, revision ASC LIMIT ?`
  );
  let lastMemSeq = -1;
  let lastMemId = '';
  let lastMemRev = -1;
  for (;;) {
    const rows = memStmt.all(ownerId, snapshotSeq, lastMemSeq, lastMemSeq, lastMemId, lastMemId, lastMemRev, safeBatch) as Array<Record<string, unknown>>;
    if (rows.length === 0) break;
    const chunk: RebuildBatchItem[] = [];
    for (const r of rows) {
      const memoryId = String(r.memory_id);
      const revision = Number(r.revision);
      const seq = Number(r.seq);
      const artifactIds = JSON.parse(String(r.artifact_ids_json)) as string[];
      chunk.push({
        targetKind: 'memory',
        targetId: memoryId,
        revision,
        text: `${r.subject}: ${r.value}`,
        occurredAt: String(r.valid_from),
        workId: String(r.applies_to),
        sensitivity: parseSensitivity(r.sensitivity),
        metadata: {
          kind: String(r.kind),
          basis: String(r.basis),
          seq,
          source_event_ids: JSON.parse(String(r.source_event_ids_json)) as string[],
          ...(artifactIds.length > 0 ? { artifact_ids: artifactIds } : {}),
        },
      });
      lastMemSeq = seq;
      lastMemId = memoryId;
      lastMemRev = revision;
    }
    yield chunk;
    if (rows.length < safeBatch) break;
  }
}
