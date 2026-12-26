import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { BlobStore } from './blob-store.js';
import { bindEventArtifactDigestsInTx, validateEventArtifactDigestsInTx } from './constraints-artifacts.js';
import { materializeConstraintsInTx } from './constraints.js';
import { bumpDatasetEpoch, type DatasetInfo, getDatasetInfo } from './dataset-lineage.js';
import { isDirectiveEvent } from './directives.js';
import {
  getIdentity, type IdentityInput, type IdentityListFilter, type IdentityRecord,
  listIdentities, mergeIdentity, resolveCanonicalIdentityId, splitIdentity, upsertIdentity,
} from './identities.js';
import { initDatabase } from './schema.js';
import { sha256Hex, stableStringify, tokenizeForFts } from './tokenizer.js';
import { correctMemoryInTx, createMemoryInTx, forgetSourceInTx, withdrawMemoryInTx } from './store-mutations.js';
import { mapArtifactRow, mapChangeRow, mapEventRow, mapMemoryRow } from './row-mappers.js';
import {
  type AppendEventResult, type ArtifactInput, type ArtifactRecord, assertSupportedCriticalExtensions,
  assertValidSensitivity, type ChangeRecord, type EngineState, type EntityKind, type EventInput,
  type EventRecord, type ForgetRequest, type ForgetResult, MemoryError,
  type MemoryCorrectionInput, type MemoryInput, type MemoryRecord, type RelationInput,
} from './types.js';

export function eventKeyHash(ownerId: string, sourceId: string, sourceEventId: string): string {
  return sha256Hex(`${ownerId}|${sourceId}|${sourceEventId}`);
}

export class MemoryCoreStore {
  readonly db: DatabaseSync;
  readonly blobs: BlobStore;
  readonly dbPath: string;
  readonly dataDir: string;

  constructor(dataDir: string, dbFilename = 'memory.db') {
    this.dataDir = path.resolve(dataDir);
    this.dbPath = path.join(this.dataDir, dbFilename);
    this.db = initDatabase(this.dbPath);
    this.blobs = new BlobStore(this.dataDir);
  }
  close(): void { this.db.close(); }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const r = fn();
      this.db.exec('COMMIT;'); return r;
    } catch (err) { try { this.db.exec('ROLLBACK;'); } catch {} throw err; }
  }
  nextSeq(ownerId: string): number {
    this.db.prepare('INSERT OR IGNORE INTO owner_seq (owner_id, last_seq) VALUES (?, 0)').run(ownerId);
    this.db.prepare('UPDATE owner_seq SET last_seq = last_seq + 1 WHERE owner_id = ?').run(ownerId);
    return Number((this.db.prepare('SELECT last_seq FROM owner_seq WHERE owner_id = ?').get(ownerId) as { last_seq: number }).last_seq);
  }
  currentSeq(ownerId: string): number {
    const row = this.db.prepare('SELECT last_seq FROM owner_seq WHERE owner_id = ?').get(ownerId) as { last_seq: number } | undefined;
    return row ? Number(row.last_seq) : 0;
  }
  getDatasetInfo(): DatasetInfo { return getDatasetInfo(this.db); }
  bumpDatasetEpoch(reason: string, overrideDatasetId?: string): DatasetInfo {
    return this.tx(() => bumpDatasetEpoch(this.db, reason, overrideDatasetId));
  }
  upsertIdentity(ownerId: string, input: IdentityInput): IdentityRecord { return upsertIdentity(this, ownerId, input); }
  getIdentity(ownerId: string, identityId: string): IdentityRecord | null { return getIdentity(this, ownerId, identityId); }
  listIdentities(ownerId: string, filter?: IdentityListFilter): IdentityRecord[] { return listIdentities(this, ownerId, filter); }
  mergeIdentity(ownerId: string, sourceId: string, targetId: string) { return mergeIdentity(this, ownerId, sourceId, targetId); }
  splitIdentity(ownerId: string, sourceId: string, input: IdentityInput) { return splitIdentity(this, ownerId, sourceId, input); }
  resolveCanonicalIdentityId(ownerId: string, identityId: string): string { return resolveCanonicalIdentityId(this, ownerId, identityId); }
  recordChange(ownerId: string, seq: number, targetKind: EntityKind, targetId: string, operation: string, revision: number | null, tombstoneKeyHash: string | null, nowIso: string): void {
    this.db.prepare(`INSERT INTO changes (owner_id, seq, target_kind, target_id, revision, operation, tombstone_key_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(ownerId, seq, targetKind, targetId, revision, operation, tombstoneKeyHash, nowIso);
  }
  enqueueJob(ownerId: string, targetKind: EntityKind, targetId: string, revision: number | null, action: string, nowIso: string): void {
    this.db.prepare(`INSERT INTO jobs (job_id, owner_id, target_kind, target_id, revision, action, state, attempts, next_run_at, lease_until, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?)`).run(`job_${randomUUID()}`, ownerId, targetKind, targetId, revision, action, nowIso, nowIso);
  }
  ensureOwner(ownerId: string): void {
    const now = new Date().toISOString();
    this.db.prepare('INSERT OR IGNORE INTO owners (owner_id, created_at) VALUES (?, ?)').run(ownerId, now);
    this.db.prepare('INSERT OR IGNORE INTO owner_seq (owner_id, last_seq) VALUES (?, 0)').run(ownerId);
    this.db.prepare('INSERT OR IGNORE INTO engine_state (owner_id, indexed_through, extracted_through, engine_status, updated_at) VALUES (?, 0, 0, ?, ?)').run(ownerId, 'ok', now);
  }
  registerSource(ownerId: string, sourceId: string, label?: string): void {
    this.ensureOwner(ownerId);
    this.db.prepare('INSERT OR IGNORE INTO sources (source_id, owner_id, label, created_at) VALUES (?, ?, ?, ?)')
      .run(sourceId, ownerId, label ?? null, new Date().toISOString());
  }
  registerWork(ownerId: string, workId: string, alias: string, title?: string): void {
    this.ensureOwner(ownerId);
    this.db.prepare(
      `INSERT INTO works (work_id, owner_id, alias, title, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, alias) DO UPDATE SET title = COALESCE(excluded.title, works.title)`
    ).run(workId, ownerId, alias, title ?? null, new Date().toISOString());
  }
  resolveWorkId(ownerId: string, aliasOrId: string): string | null {
    const row = this.db.prepare('SELECT work_id FROM works WHERE owner_id = ? AND (work_id = ? OR alias = ?)')
      .get(ownerId, aliasOrId, aliasOrId) as { work_id: string } | undefined;
    return row ? String(row.work_id) : null;
  }
  registerArtifact(ownerId: string, input: ArtifactInput): ArtifactRecord {
    assertSupportedCriticalExtensions(input.criticalExtensions);
    const sensitivity = assertValidSensitivity(input.sensitivity) ?? 'private';
    if (input.category === 'ephemeral_ui') {
      throw new MemoryError('EPHEMERAL_ARTIFACT_REJECTED', 'ephemeral_ui artifacts are excluded from long-term memory', 400);
    }
    const digest = input.digest.toLowerCase();
    const check = this.blobs.verify(digest);
    if (!check.ok || check.bytes !== input.bytes) {
      throw new MemoryError('BLOB_INVALID', `Blob missing or digest/size mismatch for ${digest}`, 400);
    }
    return this.tx(() => {
      this.ensureOwner(ownerId);
      const existing = this.db.prepare('SELECT * FROM artifacts WHERE owner_id = ? AND digest = ?').get(ownerId, digest) as Record<string, unknown> | undefined;
      if (existing) {
        if (existing.deleted_at) throw new MemoryError('ARTIFACT_TOMBSTONED', 'Artifact was previously deleted', 410);
        return mapArtifactRow(existing);
      }
      const artifactId = `art_${randomUUID()}`;
      const now = new Date().toISOString();
      const seq = this.nextSeq(ownerId);
      const extJson = input.extensions ? JSON.stringify(input.extensions) : null;
      const critJson = input.criticalExtensions ? JSON.stringify(input.criticalExtensions) : null;
      this.db.prepare(
        `INSERT INTO artifacts (artifact_id, owner_id, digest, bytes, media_type, filename, category, status, recorded_at, deleted_at, sensitivity, extensions_json, critical_extensions_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'verified', ?, NULL, ?, ?, ?)`
      ).run(artifactId, ownerId, digest, input.bytes, input.mediaType, input.filename, input.category, now, sensitivity, extJson, critJson);
      this.recordChange(ownerId, seq, 'artifact', artifactId, 'artifact_added', null, null, now);
      return this.getArtifactById(ownerId, artifactId)!;
    });
  }
  getArtifactById(ownerId: string, artifactId: string): ArtifactRecord | null {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE owner_id = ? AND artifact_id = ?').get(ownerId, artifactId) as Record<string, unknown> | undefined;
    return row ? mapArtifactRow(row) : null;
  }
  appendEvents(ownerId: string, sourceId: string, items: readonly EventInput[], pendingTtlMs = 7 * 86_400_000): AppendEventResult[] {
    for (const item of items) {
      assertSupportedCriticalExtensions(item.criticalExtensions);
      assertValidSensitivity(item.sensitivity);
    }
    return this.tx(() => {
      this.ensureOwner(ownerId);
      this.registerSource(ownerId, sourceId);
      const now = new Date().toISOString();
      const expiresAt = new Date(Date.now() + pendingTtlMs).toISOString();
      const results: AppendEventResult[] = [];
      for (const item of items) {
        const keyHash = eventKeyHash(ownerId, sourceId, item.sourceEventId);
        if (this.db.prepare('SELECT 1 FROM tombstones WHERE owner_id = ? AND key_hash = ?').get(ownerId, keyHash)) {
          results.push({ sourceEventId: item.sourceEventId, status: 'tombstoned' }); continue;
        }
        const contentHash = sha256Hex(stableStringify({
          kind: item.kind, actor: item.actor, body: item.body, occurredAt: item.occurredAt,
          context: item.context ?? null, metadata: item.metadata ?? null,
          ...(item.sensitivity !== undefined ? { sensitivity: item.sensitivity } : {}),
          ...(item.extensions !== undefined ? { extensions: item.extensions } : {}),
          ...(item.criticalExtensions !== undefined ? { criticalExtensions: item.criticalExtensions } : {}),
        }));
        const existing = this.db.prepare('SELECT event_id, content_hash, seq FROM events WHERE owner_id = ? AND source_id = ? AND source_event_id = ?')
          .get(ownerId, sourceId, item.sourceEventId) as { event_id: string; content_hash: string; seq: number } | undefined;
        if (existing) {
          if (existing.content_hash !== contentHash) {
            results.push({ sourceEventId: item.sourceEventId, status: 'conflict', eventId: existing.event_id, error: 'Same source_event_id with different content' });
          } else {
            const valErr = validateEventArtifactDigestsInTx(this, ownerId, item.artifactDigests);
            if (valErr) {
              results.push({ sourceEventId: item.sourceEventId, status: 'missing_artifact', eventId: existing.event_id, error: valErr });
            } else {
              const { error: bindErr, boundArtifactIds } = bindEventArtifactDigestsInTx(this, ownerId, existing.event_id, item.artifactDigests, now);
              if (bindErr) results.push({ sourceEventId: item.sourceEventId, status: 'missing_artifact', eventId: existing.event_id, error: bindErr });
              else if (boundArtifactIds.length > 0) {
                const attachSeq = this.nextSeq(ownerId);
                this.recordChange(ownerId, attachSeq, 'event', existing.event_id, 'event_artifacts_attached', null, null, now);
                this.enqueueJob(ownerId, 'event', existing.event_id, null, 'index_event', now);
                results.push({ sourceEventId: item.sourceEventId, status: 'deduplicated', eventId: existing.event_id, seq: attachSeq });
              } else {
                results.push({ sourceEventId: item.sourceEventId, status: 'deduplicated', eventId: existing.event_id, seq: Number(existing.seq) });
              }
            }
          }
          continue;
        }
        const artErr = validateEventArtifactDigestsInTx(this, ownerId, item.artifactDigests);
        if (artErr) { results.push({ sourceEventId: item.sourceEventId, status: 'missing_artifact', error: artErr }); continue; }
        const eventId = `evt_${randomUUID()}`;
        const seq = this.nextSeq(ownerId);
        const isDir = isDirectiveEvent(item.kind, item.body) ? 1 : 0;
        const sensitivity = item.sensitivity ?? (item.context?.workId && item.context.workId !== 'main' ? 'work' : 'private');
        const extJson = item.extensions ? JSON.stringify(item.extensions) : null;
        const critJson = item.criticalExtensions ? JSON.stringify(item.criticalExtensions) : null;
        this.db.prepare(
          `INSERT INTO events (event_id, owner_id, source_id, source_event_id, kind, actor, body, content_hash, occurred_at, occurred_tz, recorded_at, seq, deleted_at, metadata_json, is_directive, sensitivity, extensions_json, critical_extensions_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
        ).run(
          eventId, ownerId, sourceId, item.sourceEventId, item.kind, item.actor, item.body,
          contentHash, item.occurredAt, item.occurredTz ?? null, now, seq,
          item.metadata ? JSON.stringify(item.metadata) : null, isDir, sensitivity, extJson, critJson
        );
        const ctx = item.context;
        this.db.prepare(`INSERT INTO event_context (event_id, owner_id, conversation_id, turn_id, origin_scope, origin_message_id, work_id, task_id, parent_task_id, mission_id, node_id, attempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(eventId, ownerId, ctx?.conversationId ?? null, ctx?.turnId ?? null, ctx?.originScope ?? null, ctx?.originMessageId ?? null, ctx?.workId ?? null, ctx?.taskId ?? null, ctx?.parentTaskId ?? null, ctx?.missionId ?? null, ctx?.nodeId ?? null, ctx?.attempt ?? null);
        this.db.prepare('INSERT INTO events_fts (event_id, owner_id, work_id, tokens) VALUES (?, ?, ?, ?)')
          .run(eventId, ownerId, ctx?.workId ?? '', tokenizeForFts(item.body));
        bindEventArtifactDigestsInTx(this, ownerId, eventId, item.artifactDigests, now);
        this.attachRelationsInTx(ownerId, eventId, item.relations ?? [], now, expiresAt);
        this.resolvePendingForEventInTx(ownerId, sourceId, item.sourceEventId, eventId, now);
        if (isDir === 1) materializeConstraintsInTx(this, ownerId, eventId, ctx?.workId, item.kind, item.body, seq, item.occurredAt, now);
        this.recordChange(ownerId, seq, 'event', eventId, 'event_added', null, null, now);
        this.enqueueJob(ownerId, 'event', eventId, null, 'index_event', now);
        results.push({ sourceEventId: item.sourceEventId, status: 'inserted', eventId, seq });
      }
      return results;
    });
  }
  private attachRelationsInTx(ownerId: string, eventId: string, relations: readonly RelationInput[], now: string, expiresAt: string): void {
    const insRel = this.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const insPend = this.db.prepare(`INSERT INTO pending_relations (owner_id, from_kind, from_id, type, target_source_id, target_source_event_id, created_at, expires_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`);
    for (const rel of relations) {
      const fk = rel.fromKind ?? 'event';
      const fi = rel.fromId ?? eventId;
      if (rel.toId) insRel.run(ownerId, fk, fi, rel.type, rel.toKind, rel.toId, now);
      else if (rel.targetSourceId && rel.targetSourceEventId) {
        const tgt = this.db.prepare('SELECT event_id FROM events WHERE owner_id = ? AND source_id = ? AND source_event_id = ?').get(ownerId, rel.targetSourceId, rel.targetSourceEventId) as { event_id: string } | undefined;
        if (tgt) insRel.run(ownerId, fk, fi, rel.type, 'event', tgt.event_id, now);
        else insPend.run(ownerId, fk, fi, rel.type, rel.targetSourceId, rel.targetSourceEventId, now, expiresAt);
      }
    }
  }
  private resolvePendingForEventInTx(ownerId: string, sourceId: string, sourceEventId: string, eventId: string, now: string): void {
    const pending = this.db.prepare(`SELECT id, from_kind, from_id, type FROM pending_relations WHERE owner_id = ? AND status = 'pending' AND target_source_id = ? AND target_source_event_id = ?`).all(ownerId, sourceId, sourceEventId) as Array<{ id: number; from_kind: string; from_id: string; type: string }>;
    for (const row of pending) {
      this.db.prepare(`INSERT OR IGNORE INTO relations (owner_id, from_kind, from_id, type, to_kind, to_id, created_at) VALUES (?, ?, ?, ?, 'event', ?, ?)`).run(ownerId, row.from_kind, row.from_id, row.type, eventId, now);
      this.db.prepare("UPDATE pending_relations SET status = 'resolved' WHERE id = ?").run(row.id);
    }
  }
  reconcileExpiredPendingRelations(ownerId: string, nowIso = new Date().toISOString()): number {
    return Number(this.db.prepare(
      `UPDATE pending_relations SET status = 'expired' WHERE owner_id = ? AND status = 'pending' AND expires_at <= ?`
    ).run(ownerId, nowIso).changes ?? 0);
  }
  createMemory(ownerId: string, input: MemoryInput): MemoryRecord { return createMemoryInTx(this, ownerId, input); }
  correctMemory(ownerId: string, input: MemoryCorrectionInput): MemoryRecord { return correctMemoryInTx(this, ownerId, input); }
  withdrawMemory(ownerId: string, memoryId: string, expectedRevision: number, reason?: string): MemoryRecord {
    return withdrawMemoryInTx(this, ownerId, memoryId, expectedRevision, reason);
  }
  forgetSource(ownerId: string, req: ForgetRequest): ForgetResult { return forgetSourceInTx(this, ownerId, req); }
  getEngineState(ownerId: string): EngineState {
    this.ensureOwner(ownerId);
    const row = this.db.prepare('SELECT * FROM engine_state WHERE owner_id = ?').get(ownerId) as Record<string, unknown>;
    return {
      ownerId: String(row.owner_id), indexedThrough: Number(row.indexed_through),
      extractedThrough: Number(row.extracted_through), engineStatus: String(row.engine_status) as EngineState['engineStatus'],
      updatedAt: String(row.updated_at),
    };
  }
  setEngineState(ownerId: string, patch: Partial<Pick<EngineState, 'indexedThrough' | 'extractedThrough' | 'engineStatus'>>): EngineState {
    const cur = this.getEngineState(ownerId);
    const now = new Date().toISOString();
    this.db.prepare(`UPDATE engine_state SET indexed_through = ?, extracted_through = ?, engine_status = ?, updated_at = ? WHERE owner_id = ?`)
      .run(patch.indexedThrough ?? cur.indexedThrough, patch.extractedThrough ?? cur.extractedThrough, patch.engineStatus ?? cur.engineStatus, now, ownerId);
    return this.getEngineState(ownerId);
  }
  listChanges(ownerId: string, afterSeq = 0, limit = 100): ChangeRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    return (this.db.prepare('SELECT * FROM changes WHERE owner_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?').all(ownerId, afterSeq, safeLimit) as Array<Record<string, unknown>>).map(mapChangeRow);
  }
  rebuildFts(): void {
    this.tx(() => {
      this.db.exec('DELETE FROM events_fts; DELETE FROM memories_fts;');
      for (const r of this.db.prepare(`SELECT e.event_id, e.owner_id, e.body, c.work_id FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id WHERE e.deleted_at IS NULL AND e.body IS NOT NULL`).all() as Array<Record<string, unknown>>) {
        this.db.prepare('INSERT INTO events_fts (event_id, owner_id, work_id, tokens) VALUES (?, ?, ?, ?)')
          .run(String(r.event_id), String(r.owner_id), String(r.work_id ?? ''), tokenizeForFts(String(r.body)));
      }
      for (const m of this.db.prepare(`SELECT memory_id, revision, owner_id, applies_to, subject, value FROM memories WHERE status IN ('active', 'superseded')`).all() as Array<Record<string, unknown>>) {
        this.db.prepare('INSERT INTO memories_fts (memory_id, revision, owner_id, applies_to, tokens) VALUES (?, ?, ?, ?, ?)')
          .run(String(m.memory_id), Number(m.revision), String(m.owner_id), String(m.applies_to), tokenizeForFts(`${m.subject} ${m.value}`));
      }
    });
  }
  getEventById(ownerId: string, eventId: string): EventRecord | null {
    const row = this.db.prepare(
      `SELECT e.*, c.conversation_id, c.turn_id, c.origin_scope, c.origin_message_id, c.work_id, c.task_id, c.parent_task_id, c.mission_id, c.node_id, c.attempt
       FROM events e LEFT JOIN event_context c ON c.event_id = e.event_id WHERE e.owner_id = ? AND e.event_id = ?`
    ).get(ownerId, eventId) as Record<string, unknown> | undefined;
    return row ? mapEventRow(row) : null;
  }
  getMemoryById(ownerId: string, memoryId: string, revision?: number): MemoryRecord | null {
    const row = revision !== undefined
      ? this.db.prepare('SELECT * FROM memories WHERE owner_id = ? AND memory_id = ? AND revision = ?').get(ownerId, memoryId, revision)
      : this.db.prepare('SELECT * FROM memories WHERE owner_id = ? AND memory_id = ? ORDER BY revision DESC LIMIT 1').get(ownerId, memoryId);
    return row ? mapMemoryRow(row as Record<string, unknown>) : null;
  }
}

export { mapArtifactRow, mapEventRow, mapMemoryRow } from './row-mappers.js';
