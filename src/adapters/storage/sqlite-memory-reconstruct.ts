import type { DatabaseSync } from 'node:sqlite';
import { parseWorkstreamScopeSlug } from '../../contracts/context-types.js';
import {
  normalizeMemorySensitivity, sanitizeMemoryDelegationLineage, type MemoryDelegationLineage,
  type MemoryEventBatchItem, type MemoryOutboxArtifactRef, type MemoryOutboxEntityKind,
  type MemoryOutboxEventContext, type MemorySensitivity,
} from '../../contracts/memory-service-ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import { extractArtifactRefs } from './sqlite-memory-artifacts.js';
import { mapTaskRow } from './sqlite-schema.js';

export function resolveTaskOutboxLineage(
  task: Pick<TaskRecord, 'memoryLineage' | 'capabilityCeiling' | 'executionLineage'>,
  eventKind: 'created' | 'receipt' | 'status',
): { contextLineage?: MemoryDelegationLineage; lineageMeta?: Record<string, unknown> } {
  const origin = sanitizeMemoryDelegationLineage(task.memoryLineage ?? task.capabilityCeiling?.memoryLineage);
  const exec = eventKind === 'created' ? undefined : sanitizeMemoryDelegationLineage(task.executionLineage);
  if (!exec) return { contextLineage: origin };
  const parentContextId = exec.parentContextId
    ?? (origin?.contextId && origin.contextId !== exec.contextId ? origin.contextId : undefined);
  const parentInvocationId = exec.parentInvocationId
    ?? (origin?.invocationId && origin.invocationId !== exec.invocationId ? origin.invocationId : undefined);
  const contextLineage = sanitizeMemoryDelegationLineage({
    rootSessionId: exec.rootSessionId ?? origin?.rootSessionId,
    contextId: exec.contextId,
    invocationId: exec.invocationId,
    parentContextId,
    parentInvocationId,
    captureRole: exec.captureRole ?? 'delegate',
  });
  const originatorContextId = origin?.contextId ?? parentContextId;
  const originatorInvocationId = origin?.invocationId ?? parentInvocationId;
  const lineageMeta: Record<string, unknown> = {
    ...(originatorContextId ? { originatorContextId } : {}),
    ...(originatorInvocationId ? { originatorInvocationId } : {}),
    ...(parentContextId ? { parentContextId } : {}),
    ...(parentInvocationId ? { parentInvocationId } : {}),
    ...(exec.contextId ? { executorContextId: exec.contextId } : {}),
    ...(exec.invocationId ? { executorInvocationId: exec.invocationId } : {}),
    ...(origin?.captureRole ? { originatorCaptureRole: origin.captureRole } : {}),
  };
  return { contextLineage, ...(Object.keys(lineageMeta).length > 0 ? { lineageMeta } : {}) };
}

export function resolveWorkIdInTx(db: DatabaseSync, scopeId?: string): string | undefined {
  if (!scopeId || scopeId === 'main') return 'main';
  if (scopeId === 'global') return 'global';
  const slug = parseWorkstreamScopeSlug(scopeId);
  if (!slug) return undefined;
  const row = db.prepare('SELECT work_id FROM workstreams WHERE lower(slug) = lower(?) LIMIT 1').get(slug) as { work_id?: unknown } | undefined;
  return typeof row?.work_id === 'string' && row.work_id ? row.work_id : `ws:${slug}`;
}

export function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try { return asRecord(JSON.parse(raw)); } catch { return {}; }
}

function reconstructMessage(
  db: DatabaseSync,
  workspaceDir: string | undefined,
  sourceEventId: string,
  entityId: string,
  prev: Record<string, unknown>,
  prevCtx: MemoryOutboxEventContext,
  prevMeta: Record<string, unknown> | undefined,
  sensitivity: MemorySensitivity,
): { payload: MemoryEventBatchItem; attachments: MemoryOutboxArtifactRef[] } | null {
  const msg = db.prepare(
    'SELECT id, session_id, scope_id, role, content, artifact_path, turn_id, created_at FROM messages WHERE id = ?'
  ).get(entityId) as Record<string, unknown> | undefined;
  if (!msg) return null;
  const role = String(msg.role);
  const content = String(msg.content);
  const scopeId = typeof msg.scope_id === 'string' && msg.scope_id ? msg.scope_id : (prevCtx.originScope ?? 'main');
  const artifactPath = typeof msg.artifact_path === 'string' && msg.artifact_path ? msg.artifact_path : undefined;
  const workId = prevCtx.workId ?? resolveWorkIdInTx(db, scopeId);
  const attachments = extractArtifactRefs(workspaceDir, {
    artifactPath, text: content, defaultCategory: role === 'user' ? 'user_attachment' : 'deliverable',
  });
  return {
    payload: {
      sourceEventId,
      kind: typeof prev.kind === 'string' ? prev.kind : `chat.${role}`,
      actor: typeof prev.actor === 'string' ? prev.actor : role,
      body: content,
      occurredAt: typeof prev.occurredAt === 'string' ? prev.occurredAt : String(msg.created_at),
      ...(typeof prev.occurredTz === 'string' ? { occurredTz: prev.occurredTz } : {}),
      sensitivity,
      ingestMode: 'backfill',
      context: {
        ...prevCtx,
        conversationId: String(msg.session_id),
        originScope: scopeId,
        originMessageId: String(msg.id),
        ...(typeof msg.turn_id === 'string' && msg.turn_id ? { turnId: msg.turn_id } : {}),
        ...(workId ? { workId } : {}),
      },
      ...(artifactPath ? { metadata: { ...(prevMeta ?? {}), artifactPath } } : (prevMeta ? { metadata: prevMeta } : {})),
    },
    attachments,
  };
}

function parseTaskStatusEventSuffix(taskId: string, sourceEventId: string): string | null {
  const prefix = `task:${taskId}:`;
  if (!sourceEventId.startsWith(prefix)) return null;
  const rest = sourceEventId.slice(prefix.length);
  if (rest.startsWith('status:')) return rest.slice('status:'.length) || null;
  const match = /^v\d+:status:(.+)$/.exec(rest);
  return match ? match[1] : null;
}

function reconstructTask(
  db: DatabaseSync,
  workspaceDir: string | undefined,
  sourceEventId: string,
  entityId: string,
  prev: Record<string, unknown>,
  prevCtx: MemoryOutboxEventContext,
  prevMeta: Record<string, unknown> | undefined,
  sensitivity: MemorySensitivity,
): { payload: MemoryEventBatchItem; attachments: MemoryOutboxArtifactRef[] } | null {
  const taskRow = db.prepare('SELECT * FROM tasks WHERE id = ?').get(entityId) as Record<string, unknown> | undefined;
  if (!taskRow) return null;
  const task = mapTaskRow(taskRow);
  const workId = prevCtx.workId ?? resolveWorkIdInTx(db, task.scopeId);
  let body: string | null = null;
  let attachments: MemoryOutboxArtifactRef[] = [];
  let eventKind: 'created' | 'receipt' | 'status' = 'status';
  let metadata: Record<string, unknown> = { ...(prevMeta ?? {}), taskKind: task.kind };
  if (sourceEventId === `task:${task.id}:created` || prev.kind === 'task.created') {
    eventKind = 'created';
    body = `[${task.kind}] ${task.title}`;
  } else if (sourceEventId === `task:${task.id}:receipt` || prev.kind === 'task.receipt') {
    if (!task.receipt) return null;
    eventKind = 'receipt';
    body = task.receipt.summary;
    attachments = extractArtifactRefs(workspaceDir, {
      artifactPath: task.receipt.artifactPath, text: task.receipt.summary, defaultCategory: 'deliverable',
    });
    metadata = {
      ...metadata, status: task.receipt.status ?? task.status,
      ...(task.receipt.artifactPath ? { artifactPath: task.receipt.artifactPath } : {}),
    };
  } else {
    const parsedStatus = parseTaskStatusEventSuffix(task.id, sourceEventId);
    if (parsedStatus || prev.kind === 'task.status') {
      const statusSuffix = parsedStatus ?? (typeof prevMeta?.status === 'string' && prevMeta.status ? prevMeta.status : task.status);
      const reason = typeof prevMeta?.humanCheckReason === 'string'
        ? prevMeta.humanCheckReason
        : (statusSuffix === task.status ? task.humanCheckReason : undefined);
      body = `[${task.kind}] ${task.title} -> ${statusSuffix}${reason ? ` (${reason})` : ''}`;
      metadata = { ...metadata, status: statusSuffix, ...(reason ? { humanCheckReason: reason } : {}) };
    }
  }
  if (body === null) return null;
  const { contextLineage, lineageMeta } = resolveTaskOutboxLineage(task, eventKind);
  if (lineageMeta) metadata = { ...metadata, ...lineageMeta };
  return {
    payload: {
      sourceEventId,
      kind: typeof prev.kind === 'string' ? prev.kind : 'task.status',
      actor: typeof prev.actor === 'string' ? prev.actor : 'system',
      body,
      occurredAt: typeof prev.occurredAt === 'string' ? prev.occurredAt : task.updatedAt,
      ...(typeof prev.occurredTz === 'string' ? { occurredTz: prev.occurredTz } : {}),
      sensitivity,
      ingestMode: 'backfill',
      context: {
        ...prevCtx,
        originScope: task.scopeId ?? 'main',
        taskId: task.id,
        ...(task.originMessageId ? { originMessageId: task.originMessageId } : {}),
        ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
        ...(workId ? { workId } : {}),
        ...(contextLineage ?? {}),
      },
      metadata,
    },
    attachments,
  };
}

export function reconstructOutboxRow(
  db: DatabaseSync,
  workspaceDir: string | undefined,
  row: Record<string, unknown>,
): { payload: MemoryEventBatchItem; attachments: MemoryOutboxArtifactRef[] } | null {
  const sourceEventId = String(row.source_event_id);
  const entityKind = String(row.entity_kind) as MemoryOutboxEntityKind;
  const entityId = String(row.entity_id);
  const prev = parseJsonObject(row.payload_json);
  const prevCtx = asRecord(prev.context) as MemoryOutboxEventContext;
  const prevMeta = prev.metadata && typeof prev.metadata === 'object' && !Array.isArray(prev.metadata)
    ? (prev.metadata as Record<string, unknown>) : undefined;
  const sensitivity: MemorySensitivity = normalizeMemorySensitivity(row.sensitivity)
    ?? normalizeMemorySensitivity(prev.sensitivity) ?? 'private';

  if (typeof prev.body === 'string' && typeof prev.kind === 'string' && typeof prev.actor === 'string') {
    const attachments = JSON.parse(String(row.attachments_json ?? '[]')) as MemoryOutboxArtifactRef[];
    return {
      payload: { ...(prev as unknown as MemoryEventBatchItem), sourceEventId, sensitivity, ingestMode: 'backfill' },
      attachments,
    };
  }
  if (entityKind === 'message') {
    return reconstructMessage(db, workspaceDir, sourceEventId, entityId, prev, prevCtx, prevMeta, sensitivity);
  }
  if (entityKind === 'task') {
    return reconstructTask(db, workspaceDir, sourceEventId, entityId, prev, prevCtx, prevMeta, sensitivity);
  }
  if (entityKind === 'mission') {
    const m = db.prepare('SELECT id, title, origin_scope_id, status, summary, failure_reason, updated_at FROM missions WHERE id = ?')
      .get(entityId) as Record<string, unknown> | undefined;
    if (!m || sourceEventId !== `mission:${String(m.id)}:${String(m.status)}`) return null;
    const scopeId = String(m.origin_scope_id ?? 'main');
    const workId = prevCtx.workId ?? resolveWorkIdInTx(db, scopeId);
    const body = typeof m.summary === 'string' ? m.summary
      : (typeof m.failure_reason === 'string' ? m.failure_reason : `${String(m.title)} -> ${String(m.status)}`);
    return {
      payload: {
        sourceEventId, kind: 'mission.status', actor: 'system', body,
        occurredAt: typeof prev.occurredAt === 'string' ? prev.occurredAt : String(m.updated_at),
        sensitivity, ingestMode: 'backfill',
        context: { ...prevCtx, originScope: scopeId, missionId: String(m.id), ...(workId ? { workId } : {}) },
        metadata: { ...(prevMeta ?? {}), status: String(m.status), title: String(m.title) },
      },
      attachments: [],
    };
  }
  if (entityKind === 'mission_node') {
    const n = db.prepare('SELECT * FROM mission_nodes WHERE id = ?').get(entityId) as Record<string, unknown> | undefined;
    if (!n || sourceEventId !== `mission_node:${String(n.id)}:a${Number(n.attempt ?? 0)}:${String(n.status)}`) return null;
    const rawArts = (() => { try { const a = JSON.parse(String(n.output_artifacts_json ?? '[]')); return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : []; } catch { return []; } })();
    const attachments = rawArts.flatMap((p) => extractArtifactRefs(workspaceDir, { artifactPath: p, defaultCategory: 'deliverable' }));
    const body = typeof n.output_summary === 'string' ? n.output_summary
      : (typeof n.error_message === 'string' ? n.error_message : `${String(n.node_key)} (${String(n.title)}) -> ${String(n.status)}`);
    return {
      payload: {
        sourceEventId, kind: 'mission.node_status', actor: 'system', body,
        occurredAt: typeof prev.occurredAt === 'string' ? prev.occurredAt : String(n.updated_at),
        sensitivity, ingestMode: 'backfill',
        context: {
          ...prevCtx, missionId: String(n.mission_id), nodeId: String(n.id), attempt: Number(n.attempt ?? 0),
          ...(typeof n.task_id === 'string' && n.task_id ? { taskId: n.task_id } : {}),
        },
        metadata: { ...(prevMeta ?? {}), nodeKey: String(n.node_key), status: String(n.status) },
      },
      attachments,
    };
  }
  return null;
}
