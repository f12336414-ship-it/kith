import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { tokenizeForFts } from './tokenizer.js';
import {
  assertSupportedCriticalExtensions, assertValidSensitivity,
  type EntityKind, MemoryError,
  type MemoryCorrectionInput, type MemoryInput, type MemoryRecord,
} from './types.js';

export interface MutationStorePort {
  readonly db: DatabaseSync;
  tx<T>(fn: () => T): T;
  ensureOwner(ownerId: string): void;
  nextSeq(ownerId: string): number;
  recordChange(ownerId: string, seq: number, targetKind: EntityKind, targetId: string, operation: string, revision: number | null, tombstoneKeyHash: string | null, nowIso: string): void;
  enqueueJob(ownerId: string, targetKind: EntityKind, targetId: string, revision: number | null, action: string, nowIso: string): void;
  getMemoryById(ownerId: string, memoryId: string, revision?: number): MemoryRecord | null;
}

export function createMemoryNoTx(store: MutationStorePort, ownerId: string, input: MemoryInput): MemoryRecord {
  assertSupportedCriticalExtensions(input.criticalExtensions);
  const sensitivity = assertValidSensitivity(input.sensitivity)
    ?? (input.appliesTo && input.appliesTo !== 'global' && input.appliesTo !== 'main' ? 'work' : 'private');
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
  const extJson = input.extensions ? JSON.stringify(input.extensions) : null;
  const critJson = input.criticalExtensions ? JSON.stringify(input.criticalExtensions) : null;
  store.db.prepare(
    `INSERT INTO memories (memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, recorded_to, seq, source_event_ids_json, artifact_ids_json, metadata_json, sensitivity, extensions_json, critical_extensions_json)
     VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    memoryId, ownerId, input.kind, input.subjectKey, input.subject, input.value, input.appliesTo,
    input.basis, input.generatorVersion, input.validFrom, input.validTo ?? null, now, seq,
    JSON.stringify(input.sourceEventIds), JSON.stringify(artifactIds), metaJson, sensitivity, extJson, critJson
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
}

export function correctMemoryNoTx(store: MutationStorePort, ownerId: string, input: MemoryCorrectionInput): MemoryRecord {
  assertSupportedCriticalExtensions(input.criticalExtensions);
  const explicitSens = assertValidSensitivity(input.sensitivity);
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
    store.db.prepare(`UPDATE memories SET status = 'superseded', recorded_to = ? WHERE owner_id = ? AND memory_id = ? AND revision = ?`)
      .run(now, ownerId, latest.memoryId, latest.revision);
  } else {
    store.db.prepare(`UPDATE memories SET status = 'superseded', valid_to = ? WHERE owner_id = ? AND memory_id = ? AND revision = ?`)
      .run(input.effectiveFrom, ownerId, latest.memoryId, latest.revision);
  }
  const subject = input.subject ?? latest.subject;
  const appliesTo = input.appliesTo ?? latest.appliesTo;
  const artifactIds = input.artifactIds ?? latest.artifactIds;
  const sensitivity = explicitSens ?? latest.sensitivity;
  const metaJson = input.metadata !== undefined
    ? (input.metadata ? JSON.stringify(input.metadata) : null)
    : (latest.metadata ? JSON.stringify(latest.metadata) : null);
  const extJson = input.extensions !== undefined
    ? (input.extensions ? JSON.stringify(input.extensions) : null)
    : (latest.extensions ? JSON.stringify(latest.extensions) : null);
  const critJson = input.criticalExtensions !== undefined
    ? (input.criticalExtensions ? JSON.stringify(input.criticalExtensions) : null)
    : (latest.criticalExtensions ? JSON.stringify(latest.criticalExtensions) : null);
  store.db.prepare(
    `INSERT INTO memories (memory_id, revision, owner_id, kind, subject_key, subject, value, applies_to, basis, status, generator_version, valid_from, valid_to, recorded_at, recorded_to, seq, source_event_ids_json, artifact_ids_json, metadata_json, sensitivity, extensions_json, critical_extensions_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    latest.memoryId, nextRev, ownerId, latest.kind, latest.subjectKey, subject, input.value, appliesTo,
    input.basis, input.generatorVersion ?? latest.generatorVersion, input.retroactive ? latest.validFrom : input.effectiveFrom,
    nextValidTo, now, seq, JSON.stringify(input.sourceEventIds), JSON.stringify(artifactIds), metaJson, sensitivity, extJson, critJson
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
}

export function withdrawMemoryNoTx(
  store: MutationStorePort,
  ownerId: string,
  memoryId: string,
  expectedRevision: number,
  reason?: string
): MemoryRecord {
  const latest = store.getMemoryById(ownerId, memoryId);
  if (!latest) throw new MemoryError('MEMORY_NOT_FOUND', `Memory not found: ${memoryId}`, 404);
  if (latest.revision !== expectedRevision) {
    throw new MemoryError('REVISION_CONFLICT', `Expected revision ${expectedRevision}, found ${latest.revision}`, 409);
  }
  const now = new Date().toISOString();
  const seq = store.nextSeq(ownerId);
  store.db.prepare(
    `UPDATE memories SET status = 'withdrawn', metadata_json = NULL, extensions_json = NULL, critical_extensions_json = NULL, recorded_to = COALESCE(recorded_to, ?)
     WHERE owner_id = ? AND memory_id = ? AND revision = ?`
  ).run(now, ownerId, memoryId, expectedRevision);
  store.db.prepare('DELETE FROM memories_fts WHERE owner_id = ? AND memory_id = ?')
    .run(ownerId, memoryId);
  store.db.prepare('DELETE FROM memory_digests WHERE owner_id = ?').run(ownerId);
  store.recordChange(ownerId, seq, 'memory', memoryId, 'memory_withdrawn', expectedRevision, null, now);
  store.enqueueJob(ownerId, 'memory', memoryId, expectedRevision, 'remove_memory', now);
  store.db.prepare('INSERT INTO audit_log (owner_id, action, detail_json, recorded_at) VALUES (?, ?, ?, ?)')
    .run(ownerId, 'memory_withdrawn', JSON.stringify({ memoryId, expectedRevision, reason: reason ?? null }), now);
  return store.getMemoryById(ownerId, memoryId, expectedRevision)!;
}
