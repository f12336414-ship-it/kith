import type { DatabaseSync } from 'node:sqlite';
import {
  normalizeMemorySensitivity, sanitizeMemoryDelegationLineage, type MemoryAckedOutboxRef, type MemoryEventBatchItem,
  type MemoryOutboxArtifactRef, type MemoryOutboxEntityKind, type MemoryOutboxItem, type MemoryOutboxRepo,
  type MemoryOutboxStatus, type MemoryReconciliationState, type MemorySensitivity, type MemorySyncLineageState,
  type MemorySyncStats, type PlaybookTransitionEvent, type PlaybookTransitionType,
} from '../../contracts/memory-service-ports.js';
import type { MissionNodeRecord, MissionRecord } from '../../contracts/mission-types.js';
import type { ChatMessage, LessonRecord, TaskRecord } from '../../contracts/types.js';
import { classifyArtifactCategory, extractArtifactRefs } from './sqlite-memory-artifacts.js';
import {
  claimOutboxBySourceIds, classifyMissingSourceIds, discardBackfillEvents, getReconciliationState,
  listAckedForReconcile, requeueBackfillEvents, resolveWorkIdInTx, scrubAckedPayloadJson, setReconciliationState,
} from './sqlite-memory-reconcile.js';
import { resolveTaskOutboxLineage } from './sqlite-memory-reconstruct.js';

export { classifyArtifactCategory, extractArtifactRefs, scrubAckedPayloadJson };

const DEFAULT_CURSOR_KEY = 'changes_seq';
const CLAIM_LEASE_MS = 5 * 60_000;
const enabledProviders = new WeakMap<DatabaseSync, () => boolean>();

export function isOutboxCaptureEnabled(db: DatabaseSync): boolean {
  const provider = enabledProviders.get(db);
  return provider ? Boolean(provider()) : true;
}

function insertOutboxInTx(
  db: DatabaseSync,
  entityKind: MemoryOutboxEntityKind,
  entityId: string,
  payload: MemoryEventBatchItem,
  attachments: MemoryOutboxArtifactRef[] = [],
  createdAt = new Date().toISOString()
): void {
  if (!isOutboxCaptureEnabled(db)) return;
  const sensitivity: MemorySensitivity = normalizeMemorySensitivity(payload.sensitivity) ?? 'private';
  const enrichedPayload: MemoryEventBatchItem = { ...payload, sensitivity };
  db.prepare(
    `INSERT OR IGNORE INTO memory_outbox (source_event_id, entity_kind, entity_id, payload_json, attachments_json, status, attempts, last_error, next_retry_at, created_at, acked_at, sensitivity)
     VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, NULL, ?)`
  ).run(payload.sourceEventId, entityKind, entityId, JSON.stringify(enrichedPayload), JSON.stringify(attachments), createdAt, sensitivity);
}

export function enqueueMessageOutboxInTx(db: DatabaseSync, message: ChatMessage, workspaceDir?: string): void {
  if (!isOutboxCaptureEnabled(db)) return;
  const scopeId = message.scopeId?.trim() || 'main';
  const workId = resolveWorkIdInTx(db, scopeId);
  const sensitivity: MemorySensitivity = normalizeMemorySensitivity(message.sensitivity) ?? 'private';
  const attachments = extractArtifactRefs(workspaceDir, {
    artifactPath: message.artifactPath,
    text: message.content,
    defaultCategory: message.role === 'user' ? 'user_attachment' : 'deliverable',
  });
  insertOutboxInTx(db, 'message', message.id, {
    sourceEventId: `message:${message.id}`, kind: `chat.${message.role}`, actor: message.role,
    body: message.content, occurredAt: message.createdAt, sensitivity,
    context: {
      conversationId: message.sessionId, originScope: scopeId, originMessageId: message.id,
      ...(message.turnId ? { turnId: message.turnId } : {}), ...(workId ? { workId } : {}),
      ...(sanitizeMemoryDelegationLineage(message.memoryLineage) ?? {}),
    },
    ...(message.artifactPath ? { metadata: { artifactPath: message.artifactPath } } : {}),
  }, attachments, message.createdAt);
}

export function enqueueTaskOutboxInTx(
  db: DatabaseSync,
  task: TaskRecord,
  eventKind: 'created' | 'receipt' | 'status',
  opts?: { workspaceDir?: string; rawOutput?: string; occurredAt?: string }
): void {
  if (!isOutboxCaptureEnabled(db)) return;
  const occurredAt = opts?.occurredAt ?? task.updatedAt ?? new Date().toISOString();
  const suffix = eventKind === 'status' ? `v${task.stateVersion ?? 1}:status:${task.status}` : eventKind;
  const workId = resolveWorkIdInTx(db, task.scopeId);
  const body = eventKind === 'receipt' && task.receipt ? task.receipt.summary
    : eventKind === 'created' ? `[${task.kind}] ${task.title}`
      : `[${task.kind}] ${task.title} -> ${task.status}${task.humanCheckReason ? ` (${task.humanCheckReason})` : ''}`;
  const attachments = eventKind === 'receipt'
    ? extractArtifactRefs(opts?.workspaceDir, { artifactPath: task.receipt?.artifactPath, text: opts?.rawOutput ?? task.receipt?.summary, defaultCategory: 'deliverable' }) : [];
  const { contextLineage, lineageMeta } = resolveTaskOutboxLineage(task, eventKind);
  insertOutboxInTx(db, 'task', task.id, {
    sourceEventId: `task:${task.id}:${suffix}`, kind: `task.${eventKind}`, actor: 'system', body, occurredAt,
    context: {
      originScope: task.scopeId ?? 'main', taskId: task.id,
      ...(task.originMessageId ? { originMessageId: task.originMessageId } : {}),
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      ...(workId ? { workId } : {}),
      ...(contextLineage ?? {}),
    },
    metadata: eventKind === 'created'
      ? { taskKind: task.kind }
      : eventKind === 'receipt'
        ? { taskKind: task.kind, status: task.status, ...(task.receipt?.artifactPath ? { artifactPath: task.receipt.artifactPath } : {}), ...(lineageMeta ?? {}) }
        : { taskKind: task.kind, status: task.status, ...(task.humanCheckReason ? { humanCheckReason: task.humanCheckReason } : {}), ...(lineageMeta ?? {}) },
  }, attachments, occurredAt);
}

export function enqueueMissionOutboxInTx(
  db: DatabaseSync,
  mission: Pick<MissionRecord, 'id' | 'title' | 'goal' | 'originScopeId' | 'status' | 'summary' | 'failureReason' | 'updatedAt'>
): void {
  if (!isOutboxCaptureEnabled(db)) return;
  const occurredAt = mission.updatedAt || new Date().toISOString();
  const workId = resolveWorkIdInTx(db, mission.originScopeId);
  insertOutboxInTx(db, 'mission', mission.id, {
    sourceEventId: `mission:${mission.id}:${mission.status}`, kind: 'mission.status', actor: 'system',
    body: mission.summary ?? mission.failureReason ?? `${mission.title} -> ${mission.status}`, occurredAt,
    context: { originScope: mission.originScopeId, missionId: mission.id, ...(workId ? { workId } : {}) },
    metadata: { status: mission.status, title: mission.title },
  }, [], occurredAt);
}

export function enqueueMissionNodeOutboxInTx(
  db: DatabaseSync,
  node: Pick<MissionNodeRecord, 'id' | 'missionId' | 'nodeKey' | 'title' | 'status' | 'taskId' | 'attempt' | 'outputSummary' | 'outputArtifacts' | 'errorMessage' | 'updatedAt'>,
  workspaceDir?: string
): void {
  if (!isOutboxCaptureEnabled(db)) return;
  const occurredAt = node.updatedAt || new Date().toISOString();
  const attachments = node.outputArtifacts.flatMap((p) => extractArtifactRefs(workspaceDir, { artifactPath: p, defaultCategory: 'deliverable' }));
  insertOutboxInTx(db, 'mission_node', node.id, {
    sourceEventId: `mission_node:${node.id}:a${node.attempt}:${node.status}`, kind: 'mission.node_status', actor: 'system',
    body: node.outputSummary ?? node.errorMessage ?? `${node.nodeKey} (${node.title}) -> ${node.status}`, occurredAt,
    context: { missionId: node.missionId, nodeId: node.id, attempt: node.attempt, ...(node.taskId ? { taskId: node.taskId } : {}) },
    metadata: { nodeKey: node.nodeKey, status: node.status },
  }, attachments, occurredAt);
}

export function enqueuePlaybookOutboxInTx(
  db: DatabaseSync,
  lesson: LessonRecord,
  transition: PlaybookTransitionType,
  extra?: { outcome?: 'win' | 'fail' | 'neutral'; note?: string; occurredAt?: string }
): void {
  if (!isOutboxCaptureEnabled(db)) return;
  const version = Math.max(1, lesson.version ?? 1);
  const occurredAt = extra?.occurredAt ?? lesson.updatedAt ?? new Date().toISOString();
  const workId = resolveWorkIdInTx(db, lesson.scope);
  const evt: PlaybookTransitionEvent = {
    lessonId: lesson.id, version, transition, scope: lesson.scope, kind: lesson.kind, status: lesson.status,
    niche: lesson.niche, summary: lesson.summary, detail: lesson.detail, pinned: lesson.pinned,
    trials: lesson.trials, wins: lesson.wins, fails: lesson.fails, occurredAt,
    ...(lesson.sourceTaskId ? { sourceTaskId: lesson.sourceTaskId } : {}),
    ...(lesson.supersededBy ? { supersededBy: lesson.supersededBy } : {}),
    ...(lesson.avoidWhen ? { avoidWhen: lesson.avoidWhen } : {}),
    ...(extra?.outcome ? { outcome: extra.outcome } : {}),
    ...(extra?.note ? { note: extra.note } : {}),
  };
  insertOutboxInTx(db, 'playbook', lesson.id, {
    sourceEventId: `playbook:${lesson.id}:v${version}`, kind: `playbook_${transition}`, actor: 'system',
    body: `${lesson.summary}\n${lesson.detail}`, occurredAt,
    context: { originScope: lesson.scope, ...(lesson.sourceTaskId ? { taskId: lesson.sourceTaskId } : {}), ...(workId ? { workId } : {}) },
    metadata: evt as unknown as Record<string, unknown>,
  }, [], occurredAt);
}

function mapOutboxRow(r: Record<string, unknown>): MemoryOutboxItem {
  const parsed = JSON.parse(String(r.payload_json)) as MemoryEventBatchItem;
  const sensitivity: MemorySensitivity = normalizeMemorySensitivity(r.sensitivity) ?? normalizeMemorySensitivity(parsed.sensitivity) ?? 'private';
  const payload: MemoryEventBatchItem = { ...parsed, sensitivity };
  return {
    id: Number(r.id), sourceEventId: String(r.source_event_id), entityKind: String(r.entity_kind) as MemoryOutboxEntityKind,
    entityId: String(r.entity_id), sensitivity, payload,
    attachments: JSON.parse(String(r.attachments_json ?? '[]')) as MemoryOutboxArtifactRef[],
    status: String(r.status) as MemoryOutboxStatus, attempts: Number(r.attempts ?? 0),
    lastError: typeof r.last_error === 'string' ? r.last_error : undefined,
    nextRetryAt: typeof r.next_retry_at === 'string' ? r.next_retry_at : undefined,
    createdAt: String(r.created_at), ackedAt: typeof r.acked_at === 'string' ? r.acked_at : undefined,
  };
}

export class SqliteMemoryOutbox implements MemoryOutboxRepo {
  constructor(private readonly db: DatabaseSync, readonly workspaceDir?: string) {}

  setEnabledProvider(fn: () => boolean): void {
    enabledProviders.set(this.db, fn);
  }

  claimPending(limit = 50, nowIso = new Date().toISOString()): MemoryOutboxItem[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const leaseUntil = new Date(Date.parse(nowIso) + CLAIM_LEASE_MS).toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const rows = this.db.prepare(
        `SELECT * FROM memory_outbox WHERE (status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?))
            OR (status = 'sending' AND next_retry_at IS NOT NULL AND next_retry_at <= ?) ORDER BY id ASC LIMIT ?`
      ).all(nowIso, nowIso, safeLimit) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        const upd = this.db.prepare("UPDATE memory_outbox SET status = 'sending', next_retry_at = ? WHERE id = ?");
        for (const r of rows) upd.run(leaseUntil, Number(r.id));
      }
      this.db.exec('COMMIT;');
      return rows.map((r) => ({ ...mapOutboxRow(r), status: 'sending', nextRetryAt: leaseUntil }));
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
  }

  resetStaleSending(): number {
    const res = this.db.prepare("UPDATE memory_outbox SET status = 'pending', next_retry_at = NULL WHERE status = 'sending'").run();
    return Number(res.changes);
  }

  markAcked(ids: readonly number[], ackedAt = new Date().toISOString()): void {
    const getRow = this.db.prepare('SELECT entity_kind, payload_json FROM memory_outbox WHERE id = ?');
    const updScrub = this.db.prepare(
      "UPDATE memory_outbox SET status = 'acked', acked_at = ?, last_error = NULL, next_retry_at = NULL, payload_json = ?, attachments_json = '[]' WHERE id = ?"
    );
    const updKeep = this.db.prepare(
      "UPDATE memory_outbox SET status = 'acked', acked_at = ?, last_error = NULL, next_retry_at = NULL WHERE id = ?"
    );
    for (const id of ids) {
      const row = getRow.get(id) as { entity_kind?: string; payload_json?: string } | undefined;
      if (row && row.entity_kind !== 'playbook' && typeof row.payload_json === 'string') {
        updScrub.run(ackedAt, scrubAckedPayloadJson(row.payload_json), id);
      } else {
        updKeep.run(ackedAt, id);
      }
    }
  }

  markConflict(id: number, error: string): void {
    this.db.prepare("UPDATE memory_outbox SET status = 'conflict', last_error = ?, next_retry_at = NULL WHERE id = ?").run(error.slice(0, 500), id);
  }

  markRetry(id: number, error: string, nextRetryAt: string, permanent = false): void {
    this.db.prepare('UPDATE memory_outbox SET status = ?, attempts = attempts + 1, last_error = ?, next_retry_at = ? WHERE id = ?')
      .run(permanent ? 'failed' : 'pending', error.slice(0, 500), permanent ? null : nextRetryAt, id);
  }

  getStats(): MemorySyncStats {
    const stats: MemorySyncStats = { pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: this.getCursor() };
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS c FROM memory_outbox GROUP BY status').all() as Array<{ status: string; c: number }>) {
      if (r.status === 'pending' || r.status === 'sending' || r.status === 'acked' || r.status === 'conflict' || r.status === 'failed') {
        stats[r.status] = Number(r.c);
      }
    }
    return stats;
  }

  getCursor(key = DEFAULT_CURSOR_KEY): number {
    const row = this.db.prepare('SELECT value FROM memory_sync_state WHERE key = ?').get(key) as { value?: unknown } | undefined;
    const parsed = Number(row?.value ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  }

  setCursor(seq: number, key = DEFAULT_CURSOR_KEY): void {
    this.db.prepare('INSERT INTO memory_sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(Math.max(0, Math.trunc(seq))));
  }

  getLineageState(key = DEFAULT_CURSOR_KEY): MemorySyncLineageState {
    const row = this.db.prepare('SELECT value, dataset_id, epoch, generation_id FROM memory_sync_state WHERE key = ?')
      .get(key) as { value?: unknown; dataset_id?: unknown; epoch?: unknown; generation_id?: unknown } | undefined;
    const parsedSeq = Number(row?.value ?? 0);
    const cursorSeq = Number.isFinite(parsedSeq) && parsedSeq > 0 ? Math.trunc(parsedSeq) : 0;
    const epochNum = Number(row?.epoch);
    return {
      cursorSeq,
      ...(typeof row?.dataset_id === 'string' && row.dataset_id.trim() ? { datasetId: row.dataset_id.trim() } : {}),
      ...(Number.isSafeInteger(epochNum) && epochNum >= 1 ? { epoch: epochNum } : {}),
      ...(typeof row?.generation_id === 'string' && row.generation_id.trim() ? { generationId: row.generation_id.trim() } : {}),
    };
  }

  setLineageState(state: MemorySyncLineageState, key = DEFAULT_CURSOR_KEY): void {
    const cursorSeq = Math.max(0, Math.trunc(state.cursorSeq));
    const epoch = typeof state.epoch === 'number' && Number.isSafeInteger(state.epoch) && state.epoch >= 1 ? state.epoch : null;
    this.db.prepare(
      `INSERT INTO memory_sync_state (key, value, dataset_id, epoch, generation_id) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, dataset_id = excluded.dataset_id, epoch = excluded.epoch, generation_id = excluded.generation_id`
    ).run(key, String(cursorSeq), state.datasetId?.trim() || null, epoch, state.generationId?.trim() || null);
  }

  getReconciliationState(key = DEFAULT_CURSOR_KEY): MemoryReconciliationState { return getReconciliationState(this.db, key); }
  setReconciliationState(state: MemoryReconciliationState, key = DEFAULT_CURSOR_KEY): void { setReconciliationState(this.db, state, key); }
  listAckedForReconcile(limit = 500, afterId = 0): MemoryAckedOutboxRef[] { return listAckedForReconcile(this.db, limit, afterId); }
  classifyMissingSourceIds(sourceEventIds: readonly string[]) { return classifyMissingSourceIds(this.db, this.workspaceDir, sourceEventIds); }
  requeueBackfillEvents(sourceEventIds: readonly string[]) { return requeueBackfillEvents(this.db, this.workspaceDir, sourceEventIds); }
  discardBackfillEvents(sourceEventIds: readonly string[], nowIso = new Date().toISOString()): void { discardBackfillEvents(this.db, sourceEventIds, nowIso); }
  claimBySourceIds(sourceEventIds: readonly string[], nowIso = new Date().toISOString()): MemoryOutboxItem[] { return claimOutboxBySourceIds(this.db, sourceEventIds, nowIso, CLAIM_LEASE_MS); }

  hasUnackedForEntity(entityKind: MemoryOutboxEntityKind, entityId: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM memory_outbox WHERE entity_kind = ? AND entity_id = ? AND status IN ('pending', 'sending', 'conflict', 'failed') LIMIT 1"
    ).get(entityKind, entityId));
  }
}
