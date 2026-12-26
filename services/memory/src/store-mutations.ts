import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { BlobStore } from './blob-store.js';
import { withdrawConstraintsForEvents } from './constraints.js';
import { sha256Hex, tokenizeForFts } from './tokenizer.js';
import {
  type EntityKind, type ForgetRequest, type ForgetResult, MemoryError,
  type MemoryCorrectionInput, type MemoryInput, type MemoryRecord,
} from './types.js';

interface MemoryCoreStore {
  readonly db: DatabaseSync; readonly blobs: BlobStore;
  tx<T>(fn: () => T): T;
  ensureOwner(ownerId: string): void;
  nextSeq(ownerId: string): number;
  recordChange(ownerId: string, seq: number, targetKind: EntityKind, targetId: string, operation: string, revision: number | null, tombstoneKeyHash: string | null, nowIso: string): void;
  enqueueJob(ownerId: string, targetKind: EntityKind, targetId: string, revision: number | null, action: string, nowIso: string): void;
  getMemoryById(ownerId: string, memoryId: string, revision?: number): MemoryRecord | null;
}

export function createMemoryInTx(store: MemoryCoreStore, ownerId: string, input: MemoryInput): MemoryRecord {
  return store.tx(() => {
    store.ensureOwner(ownerId);
    const memoryId = input.memoryId ?? `mem_${randomUUID()}`;
    const existing = store.db.prepare('SELECT MAX(revision) AS max_rev FROM memories WHERE owner_id = ? AND memory_id = ?')
      .get(ownerId, memoryId) as { max_rev: number | null };
    if (existing.max_rev !== null) {
      throw new MemoryError('MEMORY_EXISTS', `Memory ${memoryId} already exists; use correctMemory`, 409);
    }
    const now = new Date().toISOString();
    const seq = store.nextSeq(ownerId);
    const artifactIds = input.artifactIds ?? [];
    const metaJson = input.metadata ? JSON.stringify(input.metadata) : null;
    store.db.prepare(
      `INSERT INTO memories (memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, seq, source_event_ids_json, artifact_ids_json, metadata_json)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      memoryId, ownerId, input.kind, input.subjectKey, input.subject, input.value, input.appliesTo,
      input.basis, input.generatorVersion, input.validFrom, input.validTo ?? null, now, seq,
      JSON.stringify(input.sourceEventIds), JSON.stringify(artifactIds), metaJson
    );
    store.db.prepare('INSERT INTO memories_fts (memory_id, revision, owner_id, applies_to, tokens) VALUES (?, 1, ?, ?, ?)')
      .run(memoryId, ownerId, input.appliesTo, tokenizeForFts(`${input.subject} ${input.value}`));
    for (const evtId of input.sourceEventIds) {
      store.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'memory', ?, 'evidenced_by', 'event', ?, ?)`)
        .run(ownerId, memoryId, evtId, now);
    }
    for (const artId of artifactIds) {
      store.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'memory', ?, 'references', 'artifact', ?, ?)`)
        .run(ownerId, memoryId, artId, now);
    }
    store.recordChange(ownerId, seq, 'memory', memoryId, 'memory_added', 1, null, now);
    store.enqueueJob(ownerId, 'memory', memoryId, 1, 'index_memory', now);
    return store.getMemoryById(ownerId, memoryId, 1)!;
  });
}

export function correctMemoryInTx(store: MemoryCoreStore, ownerId: string, input: MemoryCorrectionInput): MemoryRecord {
  return store.tx(() => {
    const latest = store.getMemoryById(ownerId, input.memoryId);
    if (!latest) throw new MemoryError('MEMORY_NOT_FOUND', `Memory not found: ${input.memoryId}`, 404);
    if (latest.revision !== input.expectedRevision) {
      throw new MemoryError('REVISION_CONFLICT', `Expected revision ${input.expectedRevision}, found ${latest.revision}`, 409);
    }
    const now = new Date().toISOString();
    const nextRev = latest.revision + 1;
    const seq = store.nextSeq(ownerId);
    const nextValidTo = input.retroactive ? latest.validTo : null;
    if (input.retroactive) {
      store.db.prepare(`UPDATE memories SET status = 'superseded' WHERE owner_id = ? AND memory_id = ? AND revision = ?`)
        .run(ownerId, latest.memoryId, latest.revision);
    } else {
      store.db.prepare(`UPDATE memories SET status = 'superseded', valid_to = ? WHERE owner_id = ? AND memory_id = ? AND revision = ?`)
        .run(input.effectiveFrom, ownerId, latest.memoryId, latest.revision);
    }
    // Keep superseded revision indexed in memories_fts so bitemporal asOf/knownAt queries can find it;
    // current-time recall still enforces status === 'active' via matchesMemoryTemporal.
    const subject = input.subject ?? latest.subject;
    const appliesTo = input.appliesTo ?? latest.appliesTo;
    const artifactIds = input.artifactIds ?? latest.artifactIds;
    const metaJson = input.metadata !== undefined
      ? (input.metadata ? JSON.stringify(input.metadata) : null)
      : (latest.metadata ? JSON.stringify(latest.metadata) : null);
    store.db.prepare(
      `INSERT INTO memories (memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, seq, source_event_ids_json, artifact_ids_json, metadata_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      latest.memoryId, nextRev, ownerId, latest.kind, latest.subjectKey, subject, input.value, appliesTo,
      input.basis, input.generatorVersion ?? latest.generatorVersion, input.retroactive ? latest.validFrom : input.effectiveFrom,
      nextValidTo, now, seq, JSON.stringify(input.sourceEventIds), JSON.stringify(artifactIds), metaJson
    );
    store.db.prepare('INSERT INTO memories_fts (memory_id, revision, owner_id, applies_to, tokens) VALUES (?, ?, ?, ?, ?)')
      .run(latest.memoryId, nextRev, ownerId, appliesTo, tokenizeForFts(`${subject} ${input.value}`));
    for (const evtId of input.sourceEventIds) {
      store.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, 'memory', ?, 'evidenced_by', 'event', ?, ?)`)
        .run(ownerId, latest.memoryId, evtId, now);
    }
    store.recordChange(ownerId, seq, 'memory', latest.memoryId, 'memory_corrected', nextRev, null, now);
    store.enqueueJob(ownerId, 'memory', latest.memoryId, nextRev, 'index_memory', now);
    return store.getMemoryById(ownerId, latest.memoryId, nextRev)!;
  });
}

export function withdrawMemoryInTx(
  store: MemoryCoreStore,
  ownerId: string,
  memoryId: string,
  expectedRevision: number,
  reason?: string
): MemoryRecord {
  return store.tx(() => {
    const latest = store.getMemoryById(ownerId, memoryId);
    if (!latest) throw new MemoryError('MEMORY_NOT_FOUND', `Memory not found: ${memoryId}`, 404);
    if (latest.revision !== expectedRevision) {
      throw new MemoryError('REVISION_CONFLICT', `Expected revision ${expectedRevision}, found ${latest.revision}`, 409);
    }
    const now = new Date().toISOString();
    const seq = store.nextSeq(ownerId);
    store.db.prepare(`UPDATE memories SET status = 'withdrawn' WHERE owner_id = ? AND memory_id = ? AND revision = ?`)
      .run(ownerId, memoryId, expectedRevision);
    store.db.prepare('DELETE FROM memories_fts WHERE owner_id = ? AND memory_id = ?')
      .run(ownerId, memoryId);
    store.recordChange(ownerId, seq, 'memory', memoryId, 'memory_withdrawn', expectedRevision, null, now);
    store.enqueueJob(ownerId, 'memory', memoryId, expectedRevision, 'remove_memory', now);
    store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, 'memory_withdrawn', JSON.stringify({ memoryId, expectedRevision, reason: reason ?? null }), now);
    return store.getMemoryById(ownerId, memoryId, expectedRevision)!;
  });
}

function collectAffectedEvents(store: MemoryCoreStore, ownerId: string, rootEventId: string): string[] {
  const seen = new Set<string>([rootEventId]);
  const queue = [rootEventId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const derived = store.db.prepare(
      `SELECT from_id FROM relations WHERE owner_id = ? AND from_kind = 'event' AND to_kind = 'event' AND to_id = ? AND type IN ('mirrors', 'derived_from')`
    ).all(ownerId, cur) as Array<{ from_id: string }>;
    for (const row of derived) {
      if (!seen.has(row.from_id)) {
        seen.add(row.from_id);
        queue.push(row.from_id);
      }
    }
  }
  return [...seen];
}

export function forgetSourceInTx(store: MemoryCoreStore, ownerId: string, req: ForgetRequest): ForgetResult {
  const blobsToDelete: string[] = [];
  const result = store.tx(() => {
    const prevOp = store.db.prepare('SELECT detail_json FROM audit_log WHERE owner_id = ? AND action = ? AND json_extract(detail_json, ?) = ?')
      .get(ownerId, 'forget', '$.operationId', req.operationId) as { detail_json: string } | undefined;
    if (prevOp) return { ...(JSON.parse(prevOp.detail_json) as ForgetResult), deduplicated: true };

    const now = new Date().toISOString();
    const affectedEventIds: string[] = [];
    const revokedMemoryIds: string[] = [];
    const updatedMemoryIds: string[] = [];
    const tombstoneHashes: string[] = [];
    const candidateArtifactIds = new Set<string>();

    if (req.targetKind === 'event') {
      const root = store.db.prepare('SELECT event_id, source_id, source_event_id FROM events WHERE owner_id = ? AND event_id = ?')
        .get(ownerId, req.targetId) as { event_id: string; source_id: string; source_event_id: string } | undefined;
      if (root) {
        const eventsToRemove: string[] = [];
        for (const eid of collectAffectedEvents(store, ownerId, root.event_id)) {
          const ev = store.db.prepare('SELECT source_id, source_event_id FROM events WHERE owner_id = ? AND event_id = ?')
            .get(ownerId, eid) as { source_id: string; source_event_id: string } | undefined;
          if (!ev) continue;
          affectedEventIds.push(eid);
          const keyHash = sha256Hex(`${ownerId}|${ev.source_id}|${ev.source_event_id}`);
          tombstoneHashes.push(keyHash);
          store.db.prepare('UPDATE events SET body = NULL, metadata_json = NULL, deleted_at = ? WHERE owner_id = ? AND event_id = ?').run(now, ownerId, eid);
          store.db.prepare('DELETE FROM events_fts WHERE owner_id = ? AND event_id = ?').run(ownerId, eid);
          store.db.prepare('INSERT OR REPLACE INTO tombstones (owner_id, key_hash, target_kind, target_id, operation_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(ownerId, keyHash, 'event', eid, req.operationId, now);
          const arts = store.db.prepare(`SELECT to_id FROM relations WHERE owner_id = ? AND from_kind = 'event' AND from_id = ? AND to_kind = 'artifact'`).all(ownerId, eid) as Array<{ to_id: string }>;
          for (const a of arts) candidateArtifactIds.add(a.to_id);
          const seq = store.nextSeq(ownerId);
          store.recordChange(ownerId, seq, 'event', eid, 'event_deleted', null, keyHash, now);
          eventsToRemove.push(eid);
        }
        const affectedSet = new Set(affectedEventIds);
        withdrawConstraintsForEvents(store, ownerId, affectedEventIds);
        const mems = store.db.prepare(`SELECT * FROM memories WHERE owner_id = ? AND status IN ('active', 'superseded')`).all(ownerId) as Array<Record<string, unknown>>;
        const withdrawnByMem = new Map<string, number[]>();
        for (const m of mems) {
          const sources = JSON.parse(String(m.source_event_ids_json)) as string[];
          if (!sources.some((s) => affectedSet.has(s))) continue;
          const remaining = sources.filter((s) => !affectedSet.has(s));
          const mid = String(m.memory_id);
          const rev = Number(m.revision);
          if (remaining.length === 0) {
            if (!revokedMemoryIds.includes(mid)) revokedMemoryIds.push(mid);
            store.db.prepare(`UPDATE memories SET status = 'withdrawn', value = '[deleted]', source_event_ids_json = '[]' WHERE owner_id = ? AND memory_id = ? AND revision = ?`).run(ownerId, mid, rev);
            store.db.prepare('DELETE FROM memories_fts WHERE owner_id = ? AND memory_id = ? AND revision = ?').run(ownerId, mid, rev);
            const list = withdrawnByMem.get(mid) ?? [];
            list.push(rev);
            withdrawnByMem.set(mid, list);
            store.enqueueJob(ownerId, 'memory', mid, rev, 'remove_memory', now);
          } else {
            if (!updatedMemoryIds.includes(mid)) updatedMemoryIds.push(mid);
            store.db.prepare('UPDATE memories SET source_event_ids_json = ? WHERE owner_id = ? AND memory_id = ? AND revision = ?').run(JSON.stringify(remaining), ownerId, mid, rev);
            store.enqueueJob(ownerId, 'memory', mid, rev, 'regenerate_memory', now);
          }
        }
        // Enqueue remove_event AFTER derived remove_memory/regenerate_memory jobs so verifyRemoval does not flag queued siblings.
        for (const eid of eventsToRemove) {
          store.enqueueJob(ownerId, 'event', eid, null, 'remove_event', now);
        }
        for (const [mid, revs] of withdrawnByMem) {
          const alive = store.db.prepare(`SELECT COUNT(*) AS cnt FROM memories WHERE owner_id = ? AND memory_id = ? AND status != 'withdrawn'`).get(ownerId, mid) as { cnt: number };
          if (Number(alive.cnt) === 0) {
            const memKeyHash = sha256Hex(`${ownerId}|memory|${mid}`);
            if (!tombstoneHashes.includes(memKeyHash)) tombstoneHashes.push(memKeyHash);
            store.db.prepare('INSERT OR REPLACE INTO tombstones (owner_id, key_hash, target_kind, target_id, operation_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
              .run(ownerId, memKeyHash, 'memory', mid, req.operationId, now);
            const seq = store.nextSeq(ownerId);
            store.recordChange(ownerId, seq, 'memory', mid, 'memory_deleted', Math.max(...revs), memKeyHash, now);
          } else {
            for (const rev of revs) {
              const revKeyHash = sha256Hex(`${ownerId}|memory|${mid}|r${rev}`);
              if (!tombstoneHashes.includes(revKeyHash)) tombstoneHashes.push(revKeyHash);
              store.db.prepare('INSERT OR REPLACE INTO tombstones (owner_id, key_hash, target_kind, target_id, operation_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
                .run(ownerId, revKeyHash, 'memory', `${mid}@r${rev}`, req.operationId, now);
              const seq = store.nextSeq(ownerId);
              store.recordChange(ownerId, seq, 'memory', mid, 'memory_deleted', rev, revKeyHash, now);
            }
          }
        }
        for (const eid of affectedSet) {
          store.db.prepare(`DELETE FROM relations WHERE owner_id = ? AND ((from_kind = 'event' AND from_id = ? AND to_kind = 'artifact') OR (to_kind = 'event' AND to_id = ? AND from_kind = 'artifact'))`).run(ownerId, eid, eid);
        }
      }
    } else if (req.targetKind === 'memory') {
      const m = store.getMemoryById(ownerId, req.targetId);
      if (m) {
        revokedMemoryIds.push(m.memoryId);
        const keyHash = sha256Hex(`${ownerId}|memory|${m.memoryId}`);
        tombstoneHashes.push(keyHash);
        store.db.prepare(`UPDATE memories SET status = 'withdrawn', value = '[deleted]' WHERE owner_id = ? AND memory_id = ?`).run(ownerId, m.memoryId);
        store.db.prepare('DELETE FROM memories_fts WHERE owner_id = ? AND memory_id = ?').run(ownerId, m.memoryId);
        store.db.prepare('INSERT OR REPLACE INTO tombstones (owner_id, key_hash, target_kind, target_id, operation_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(ownerId, keyHash, 'memory', m.memoryId, req.operationId, now);
        const seq = store.nextSeq(ownerId);
        store.recordChange(ownerId, seq, 'memory', m.memoryId, 'memory_deleted', m.revision, keyHash, now);
        store.enqueueJob(ownerId, 'memory', m.memoryId, m.revision, 'remove_memory', now);
      }
    } else if (req.targetKind === 'artifact') {
      candidateArtifactIds.add(req.targetId);
      store.db.prepare(`DELETE FROM relations WHERE owner_id = ? AND to_kind = 'artifact' AND to_id = ?`).run(ownerId, req.targetId);
    }

    const deletedBlobDigests: string[] = [];
    for (const artId of candidateArtifactIds) {
      const liveRefs = store.db.prepare(
        `SELECT COUNT(*) AS cnt FROM relations r
         LEFT JOIN events e ON r.from_kind = 'event' AND e.event_id = r.from_id AND e.deleted_at IS NULL
         LEFT JOIN memories m ON r.from_kind = 'memory' AND m.memory_id = r.from_id AND m.status = 'active'
         WHERE r.owner_id = ? AND r.to_kind = 'artifact' AND r.to_id = ? AND (e.event_id IS NOT NULL OR m.memory_id IS NOT NULL)`
      ).get(ownerId, artId) as { cnt: number };
      if (Number(liveRefs.cnt) > 0 && req.targetKind !== 'artifact') continue;
      const art = store.db.prepare('SELECT digest FROM artifacts WHERE owner_id = ? AND artifact_id = ? AND deleted_at IS NULL')
        .get(ownerId, artId) as { digest: string } | undefined;
      if (!art) continue;
      store.db.prepare('UPDATE artifacts SET deleted_at = ?, status = ? WHERE owner_id = ? AND artifact_id = ?').run(now, 'deleted', ownerId, artId);
      const otherOwners = store.db.prepare('SELECT COUNT(*) AS cnt FROM artifacts WHERE digest = ? AND deleted_at IS NULL').get(art.digest) as { cnt: number };
      if (Number(otherOwners.cnt) === 0) {
        blobsToDelete.push(art.digest);
        deletedBlobDigests.push(art.digest);
      }
      const keyHash = sha256Hex(`${ownerId}|artifact|${art.digest}`);
      tombstoneHashes.push(keyHash);
      store.db.prepare('INSERT OR REPLACE INTO tombstones (owner_id, key_hash, target_kind, target_id, operation_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ownerId, keyHash, 'artifact', artId, req.operationId, now);
      const seq = store.nextSeq(ownerId);
      store.recordChange(ownerId, seq, 'artifact', artId, 'artifact_deleted', null, keyHash, now);
    }

    const out: ForgetResult = {
      operationId: req.operationId,
      deduplicated: false,
      affectedEventIds,
      revokedMemoryIds,
      updatedMemoryIds,
      deletedBlobDigests,
      tombstoneHashes,
    };
    store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
      .run(ownerId, 'forget', JSON.stringify(out), now);
    return out;
  });

  for (const digest of blobsToDelete) store.blobs.deleteIfExists(digest);
  return result;
}
