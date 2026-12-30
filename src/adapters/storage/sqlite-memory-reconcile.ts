import type { DatabaseSync } from 'node:sqlite';
import {
  createCleanReconciliationState, extractLineageFields, hasAnyLineage, normalizeMemorySensitivity,
  type MemoryAckedOutboxRef, type MemoryEventBatchItem, type MemoryLineageFields,
  type MemoryOutboxArtifactRef, type MemoryOutboxEntityKind, type MemoryOutboxItem,
  type MemoryOutboxStatus, type MemoryReconciliationResolution, type MemoryReconciliationState,
  type MemoryReconciliationStatus, type MemorySensitivity,
} from '../../contracts/memory-service-ports.js';
import { asRecord, parseJsonObject, reconstructOutboxRow, resolveWorkIdInTx } from './sqlite-memory-reconstruct.js';

export { resolveWorkIdInTx };

const MAX_CHECK_BODY_CHARS = 65_536;
const VALID_STATUSES = new Set<MemoryReconciliationStatus>(['clean', 'check_pending', 'dataset_mismatch', 'gap_detected', 'gaps_remaining']);

export function scrubAckedPayloadJson(raw: string): string {
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    const ctx = p.context && typeof p.context === 'object' && !Array.isArray(p.context) ? p.context : undefined;
    const meta = p.metadata && typeof p.metadata === 'object' && !Array.isArray(p.metadata) ? p.metadata : undefined;
    return JSON.stringify({
      sourceEventId: p.sourceEventId,
      kind: p.kind,
      actor: p.actor,
      occurredAt: p.occurredAt,
      ...(typeof p.occurredTz === 'string' ? { occurredTz: p.occurredTz } : {}),
      ...(typeof p.sensitivity === 'string' ? { sensitivity: p.sensitivity } : {}),
      ...(ctx ? { context: ctx } : {}),
      ...(meta ? { metadata: meta } : {}),
      scrubbed: true,
    });
  } catch {
    return JSON.stringify({ scrubbed: true });
  }
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
  } catch {
    return [];
  }
}

function parseOptionalLineage(raw: unknown): MemoryLineageFields | undefined {
  const parsed = extractLineageFields(parseJsonObject(raw) as MemoryLineageFields);
  return hasAnyLineage(parsed) ? parsed : undefined;
}

function mapOutboxRowLocal(r: Record<string, unknown>): MemoryOutboxItem {
  const parsed = JSON.parse(String(r.payload_json)) as MemoryEventBatchItem;
  const sensitivity: MemorySensitivity = normalizeMemorySensitivity(r.sensitivity) ?? normalizeMemorySensitivity(parsed.sensitivity) ?? 'private';
  return {
    id: Number(r.id),
    sourceEventId: String(r.source_event_id),
    entityKind: String(r.entity_kind) as MemoryOutboxEntityKind,
    entityId: String(r.entity_id),
    sensitivity,
    payload: { ...parsed, sensitivity },
    attachments: JSON.parse(String(r.attachments_json ?? '[]')) as MemoryOutboxArtifactRef[],
    status: String(r.status) as MemoryOutboxStatus,
    attempts: Number(r.attempts ?? 0),
    lastError: typeof r.last_error === 'string' ? r.last_error : undefined,
    nextRetryAt: typeof r.next_retry_at === 'string' ? r.next_retry_at : undefined,
    createdAt: String(r.created_at),
    ackedAt: typeof r.acked_at === 'string' ? r.acked_at : undefined,
  };
}

export function getReconciliationState(db: DatabaseSync, key: string): MemoryReconciliationState {
  const row = db.prepare('SELECT * FROM memory_reconcile_state WHERE key = ?').get(key) as Record<string, unknown> | undefined;
  if (!row) return createCleanReconciliationState();
  const rawStatus = String(row.status ?? 'clean') as MemoryReconciliationStatus;
  const status: MemoryReconciliationStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'clean';
  const rawRes = typeof row.resolution === 'string' ? row.resolution : null;
  const resolution: MemoryReconciliationResolution | null = rawRes === 'catchup' || rawRes === 'accept_rollback' ? rawRes : null;
  return {
    status,
    previousLineage: parseOptionalLineage(row.previous_lineage_json),
    currentLineage: parseOptionalLineage(row.current_lineage_json),
    missingEventIds: parseStringArray(row.missing_event_ids_json),
    recoverableEventIds: parseStringArray(row.recoverable_event_ids_json),
    unrecoverableEventIds: parseStringArray(row.unrecoverable_event_ids_json),
    tombstonedEventIds: parseStringArray(row.tombstoned_event_ids_json),
    detectedAt: typeof row.detected_at === 'string' ? row.detected_at : undefined,
    resolvedAt: typeof row.resolved_at === 'string' ? row.resolved_at : undefined,
    resolution,
    ...(typeof row.last_error === 'string' && row.last_error ? { lastError: row.last_error } : {}),
  };
}

export function setReconciliationState(db: DatabaseSync, state: MemoryReconciliationState, key: string): void {
  const prev = state.previousLineage && hasAnyLineage(state.previousLineage)
    ? JSON.stringify(extractLineageFields(state.previousLineage)) : null;
  const curr = state.currentLineage && hasAnyLineage(state.currentLineage)
    ? JSON.stringify(extractLineageFields(state.currentLineage)) : null;
  const lastErr = state.lastError?.trim() ? state.lastError.trim().slice(0, 500) : null;
  db.prepare(
    `INSERT INTO memory_reconcile_state (
       key, status, previous_lineage_json, current_lineage_json,
       missing_event_ids_json, recoverable_event_ids_json, unrecoverable_event_ids_json, tombstoned_event_ids_json,
       detected_at, resolved_at, resolution, last_error
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       status = excluded.status, previous_lineage_json = excluded.previous_lineage_json,
       current_lineage_json = excluded.current_lineage_json, missing_event_ids_json = excluded.missing_event_ids_json,
       recoverable_event_ids_json = excluded.recoverable_event_ids_json,
       unrecoverable_event_ids_json = excluded.unrecoverable_event_ids_json,
       tombstoned_event_ids_json = excluded.tombstoned_event_ids_json,
       detected_at = excluded.detected_at, resolved_at = excluded.resolved_at,
       resolution = excluded.resolution, last_error = excluded.last_error`
  ).run(
    key, state.status, prev, curr,
    JSON.stringify([...new Set(state.missingEventIds)]),
    JSON.stringify([...new Set(state.recoverableEventIds)]),
    JSON.stringify([...new Set(state.unrecoverableEventIds)]),
    JSON.stringify([...new Set(state.tombstonedEventIds)]),
    state.detectedAt ?? null, state.resolvedAt ?? null, state.resolution ?? null, lastErr,
  );
}

export function listAckedForReconcile(db: DatabaseSync, limit = 500, afterId = 0): MemoryAckedOutboxRef[] {
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const safeAfter = Math.max(0, Math.trunc(afterId));
  const rows = db.prepare(
    `SELECT o.id, o.source_event_id, o.entity_kind, o.entity_id, o.sensitivity, o.payload_json, o.created_at, o.acked_at,
            m.session_id AS msg_session_id, m.turn_id AS msg_turn_id, m.scope_id AS msg_scope_id, m.content AS msg_content
     FROM memory_outbox o
     LEFT JOIN messages m ON o.entity_kind = 'message' AND m.id = o.entity_id
     WHERE o.status = 'acked' AND o.id > ?
     ORDER BY o.id ASC LIMIT ?`
  ).all(safeAfter, safeLimit) as Array<Record<string, unknown>>;

  return rows.map((r) => {
    const payload = parseJsonObject(r.payload_json);
    const ctx = asRecord(payload.context);
    const entityKind = String(r.entity_kind) as MemoryOutboxEntityKind;
    const entityId = String(r.entity_id);
    const conversationId = typeof ctx.conversationId === 'string' ? ctx.conversationId
      : (typeof r.msg_session_id === 'string' ? r.msg_session_id : undefined);
    const turnId = typeof ctx.turnId === 'string' ? ctx.turnId
      : (typeof r.msg_turn_id === 'string' ? r.msg_turn_id : undefined);
    const originMessageId = typeof ctx.originMessageId === 'string' ? ctx.originMessageId
      : (entityKind === 'message' ? entityId : undefined);
    const originScope = typeof ctx.originScope === 'string' ? ctx.originScope
      : (typeof r.msg_scope_id === 'string' ? r.msg_scope_id : undefined);
    const rawBody = typeof payload.body === 'string' ? payload.body
      : (typeof r.msg_content === 'string' ? r.msg_content : undefined);
    const body = rawBody !== undefined && rawBody.length <= MAX_CHECK_BODY_CHARS ? rawBody : undefined;
    return {
      id: Number(r.id), sourceEventId: String(r.source_event_id), entityKind, entityId,
      sensitivity: normalizeMemorySensitivity(r.sensitivity) ?? normalizeMemorySensitivity(payload.sensitivity),
      kind: typeof payload.kind === 'string' ? payload.kind : undefined,
      actor: typeof payload.actor === 'string' ? payload.actor : undefined,
      ...(body !== undefined ? { body } : {}),
      occurredAt: typeof payload.occurredAt === 'string' ? payload.occurredAt : String(r.created_at),
      ...(conversationId ? { conversationId } : {}),
      ...(turnId ? { turnId } : {}),
      ...(originMessageId ? { originMessageId } : {}),
      ...(originScope ? { originScope } : {}),
      ...(typeof ctx.workId === 'string' ? { workId: ctx.workId } : {}),
      ackedAt: typeof r.acked_at === 'string' ? r.acked_at : undefined,
      createdAt: String(r.created_at),
    };
  });
}

export function classifyMissingSourceIds(
  db: DatabaseSync,
  workspaceDir: string | undefined,
  sourceEventIds: readonly string[],
): { recoverable: string[]; unrecoverable: string[] } {
  const getRow = db.prepare('SELECT * FROM memory_outbox WHERE source_event_id = ?');
  const recoverable: string[] = [];
  const unrecoverable: string[] = [];
  for (const id of new Set(sourceEventIds)) {
    const row = getRow.get(id) as Record<string, unknown> | undefined;
    if (row && reconstructOutboxRow(db, workspaceDir, row)) recoverable.push(id);
    else unrecoverable.push(id);
  }
  return { recoverable, unrecoverable };
}

export function requeueBackfillEvents(
  db: DatabaseSync,
  workspaceDir: string | undefined,
  sourceEventIds: readonly string[],
): { requeued: string[]; unrecoverable: string[] } {
  const uniqueIds = [...new Set(sourceEventIds)];
  const getRow = db.prepare('SELECT * FROM memory_outbox WHERE source_event_id = ?');
  const updRow = db.prepare(
    `UPDATE memory_outbox
     SET payload_json = ?, attachments_json = ?, status = 'pending', attempts = 0,
         last_error = NULL, next_retry_at = NULL, acked_at = NULL
     WHERE source_event_id = ?`
  );
  const requeued: string[] = [];
  const unrecoverable: string[] = [];
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const id of uniqueIds) {
      const row = getRow.get(id) as Record<string, unknown> | undefined;
      const rebuilt = row ? reconstructOutboxRow(db, workspaceDir, row) : null;
      if (!rebuilt) { unrecoverable.push(id); continue; }
      updRow.run(JSON.stringify(rebuilt.payload), JSON.stringify(rebuilt.attachments), id);
      requeued.push(id);
    }
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
  return { requeued, unrecoverable };
}

export function discardBackfillEvents(
  db: DatabaseSync,
  sourceEventIds: readonly string[],
  nowIso: string,
): void {
  const uniqueIds = [...new Set(sourceEventIds)];
  if (uniqueIds.length === 0) return;
  const getRow = db.prepare("SELECT id, entity_kind, payload_json FROM memory_outbox WHERE source_event_id = ? AND status != 'acked'");
  const updScrub = db.prepare(
    "UPDATE memory_outbox SET status = 'acked', acked_at = COALESCE(acked_at, ?), last_error = NULL, next_retry_at = NULL, payload_json = ?, attachments_json = '[]' WHERE id = ?"
  );
  const updKeep = db.prepare(
    "UPDATE memory_outbox SET status = 'acked', acked_at = COALESCE(acked_at, ?), last_error = NULL, next_retry_at = NULL WHERE id = ?"
  );
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const sid of uniqueIds) {
      const row = getRow.get(sid) as { id?: number; entity_kind?: string; payload_json?: string } | undefined;
      if (!row || typeof row.payload_json !== 'string') continue;
      const parsed = parseJsonObject(row.payload_json);
      if (parsed.ingestMode !== 'backfill') continue;
      if (row.entity_kind !== 'playbook') updScrub.run(nowIso, scrubAckedPayloadJson(row.payload_json), Number(row.id));
      else updKeep.run(nowIso, Number(row.id));
    }
    db.exec('COMMIT;');
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}

export function claimOutboxBySourceIds(
  db: DatabaseSync,
  sourceEventIds: readonly string[],
  nowIso: string,
  leaseMs: number,
): MemoryOutboxItem[] {
  const ids = [...new Set(sourceEventIds)];
  if (ids.length === 0) return [];
  const leaseUntil = new Date(Date.parse(nowIso) + leaseMs).toISOString();
  const placeholders = ids.map(() => '?').join(', ');
  db.exec('BEGIN IMMEDIATE;');
  try {
    const rows = db.prepare(
      `SELECT * FROM memory_outbox WHERE source_event_id IN (${placeholders}) AND status = 'pending' ORDER BY id ASC`
    ).all(...ids) as Array<Record<string, unknown>>;
    if (rows.length > 0) {
      const upd = db.prepare("UPDATE memory_outbox SET status = 'sending', next_retry_at = ? WHERE id = ?");
      for (const r of rows) upd.run(leaseUntil, Number(r.id));
    }
    db.exec('COMMIT;');
    return rows.map((r) => ({ ...mapOutboxRowLocal(r), status: 'sending', nextRetryAt: leaseUntil }));
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw err;
  }
}
