import type { BlobStore } from './blob-store.js';
import { withdrawConstraintsForEvents } from './constraints.js';
import {
  correctMemoryNoTx,
  createMemoryNoTx,
  type MutationStorePort,
  withdrawMemoryNoTx,
} from './store-mutations-inner.js';
import { sha256Hex } from './tokenizer.js';
import type { ForgetRequest, ForgetResult, MemoryCorrectionInput, MemoryInput, MemoryRecord } from './types.js';

export { correctMemoryNoTx, createMemoryNoTx, withdrawMemoryNoTx };

interface ForgetStorePort extends MutationStorePort {
  readonly blobs: BlobStore;
}

export function createMemoryInTx(store: ForgetStorePort, ownerId: string, input: MemoryInput): MemoryRecord {
  return store.tx(() => createMemoryNoTx(store, ownerId, input));
}

export function correctMemoryInTx(store: ForgetStorePort, ownerId: string, input: MemoryCorrectionInput): MemoryRecord {
  return store.tx(() => correctMemoryNoTx(store, ownerId, input));
}

export function withdrawMemoryInTx(
  store: ForgetStorePort,
  ownerId: string,
  memoryId: string,
  expectedRevision: number,
  reason?: string
): MemoryRecord {
  return store.tx(() => withdrawMemoryNoTx(store, ownerId, memoryId, expectedRevision, reason));
}

function collectAffectedEvents(store: ForgetStorePort, ownerId: string, rootEventId: string): string[] {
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

function deleteDerivedProposalsAndDigests(
  store: ForgetStorePort,
  ownerId: string,
  affectedEventIds: readonly string[],
  revokedMemoryIds: readonly string[]
): void {
  if (affectedEventIds.length > 0) {
    const evPh = affectedEventIds.map(() => '?').join(', ');
    store.db.prepare(`DELETE FROM cognition_proposals WHERE owner_id = ? AND source_event_id IN (${evPh})`)
      .run(ownerId, ...affectedEventIds);
    store.db.prepare(`DELETE FROM jobs WHERE owner_id = ? AND action = 'cognition_extract' AND target_kind = 'event' AND target_id IN (${evPh})`)
      .run(ownerId, ...affectedEventIds);
  }
  if (revokedMemoryIds.length > 0) {
    const memPh = revokedMemoryIds.map(() => '?').join(', ');
    store.db.prepare(`DELETE FROM cognition_proposals WHERE owner_id = ? AND conflict_memory_id IN (${memPh})`)
      .run(ownerId, ...revokedMemoryIds);
  }
  if (affectedEventIds.length > 0 || revokedMemoryIds.length > 0) {
    store.db.prepare('DELETE FROM memory_digests WHERE owner_id = ?').run(ownerId);
  }
}

export function forgetSourceInTx(store: ForgetStorePort, ownerId: string, req: ForgetRequest): ForgetResult {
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
          store.db.prepare('UPDATE events SET body = NULL, metadata_json = NULL, extensions_json = NULL, critical_extensions_json = NULL, deleted_at = ? WHERE owner_id = ? AND event_id = ?').run(now, ownerId, eid);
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
            store.db.prepare(`UPDATE memories SET status = 'withdrawn', value = '[deleted]', source_event_ids_json = '[]', metadata_json = NULL, extensions_json = NULL, critical_extensions_json = NULL, recorded_to = COALESCE(recorded_to, ?) WHERE owner_id = ? AND memory_id = ? AND revision = ?`).run(now, ownerId, mid, rev);
            store.db.prepare('DELETE FROM memories_fts WHERE owner_id = ? AND memory_id = ? AND revision = ?').run(ownerId, mid, rev);
            const list = withdrawnByMem.get(mid) ?? [];
            list.push(rev);
            withdrawnByMem.set(mid, list);
            store.enqueueJob(ownerId, 'memory', mid, rev, 'remove_memory', now);
          } else {
            if (!updatedMemoryIds.includes(mid)) updatedMemoryIds.push(mid);
            // Strip metadata_json so deleted event quotes/rationales cannot linger on multi-source memories.
            store.db.prepare('UPDATE memories SET source_event_ids_json = ?, metadata_json = NULL, extensions_json = NULL, critical_extensions_json = NULL WHERE owner_id = ? AND memory_id = ? AND revision = ?').run(JSON.stringify(remaining), ownerId, mid, rev);
            store.enqueueJob(ownerId, 'memory', mid, rev, 'regenerate_memory', now);
          }
        }
        deleteDerivedProposalsAndDigests(store, ownerId, affectedEventIds, revokedMemoryIds);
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
        store.db.prepare(`UPDATE memories SET status = 'withdrawn', value = '[deleted]', metadata_json = NULL, extensions_json = NULL, critical_extensions_json = NULL, recorded_to = COALESCE(recorded_to, ?) WHERE owner_id = ? AND memory_id = ?`).run(now, ownerId, m.memoryId);
        store.db.prepare('DELETE FROM memories_fts WHERE owner_id = ? AND memory_id = ?').run(ownerId, m.memoryId);
        deleteDerivedProposalsAndDigests(store, ownerId, [], [m.memoryId]);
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
      store.db.prepare('UPDATE artifacts SET deleted_at = ?, status = ?, extensions_json = NULL, critical_extensions_json = NULL WHERE owner_id = ? AND artifact_id = ?').run(now, 'deleted', ownerId, artId);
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
