import type { ArtifactRecord, ChangeRecord, EntityKind, EventRecord, MemoryRecord, Sensitivity } from './types.js';

function parseJsonObj(raw: unknown): Record<string, unknown> | null {
  return typeof raw === 'string' && raw.trim()
    ? (JSON.parse(raw) as Record<string, unknown>)
    : null;
}

function parseSensitivity(raw: unknown): Sensitivity {
  return raw === 'public' || raw === 'work' || raw === 'private' || raw === 'sensitive'
    ? raw
    : 'private';
}

export function mapArtifactRow(r: Record<string, unknown>): ArtifactRecord {
  return {
    artifactId: String(r.artifact_id),
    ownerId: String(r.owner_id),
    digest: String(r.digest),
    bytes: Number(r.bytes),
    mediaType: String(r.media_type),
    filename: String(r.filename),
    category: String(r.category) as ArtifactRecord['category'],
    status: String(r.status),
    recordedAt: String(r.recorded_at),
    deletedAt: typeof r.deleted_at === 'string' ? r.deleted_at : null,
    sensitivity: parseSensitivity(r.sensitivity),
    extensions: parseJsonObj(r.extensions_json),
    criticalExtensions: parseJsonObj(r.critical_extensions_json),
  };
}

export function mapMemoryRow(r: Record<string, unknown>): MemoryRecord {
  return {
    memoryId: String(r.memory_id),
    revision: Number(r.revision),
    ownerId: String(r.owner_id),
    kind: String(r.kind),
    subjectKey: String(r.subject_key),
    subject: String(r.subject),
    value: String(r.value),
    appliesTo: String(r.applies_to),
    basis: String(r.basis) as MemoryRecord['basis'],
    status: String(r.status) as MemoryRecord['status'],
    generatorVersion: String(r.generator_version),
    validFrom: String(r.valid_from),
    validTo: typeof r.valid_to === 'string' ? r.valid_to : null,
    recordedAt: String(r.recorded_at),
    recordedTo: typeof r.recorded_to === 'string' ? r.recorded_to : null,
    seq: Number(r.seq),
    sourceEventIds: JSON.parse(String(r.source_event_ids_json)) as string[],
    artifactIds: JSON.parse(String(r.artifact_ids_json)) as string[],
    metadata: parseJsonObj(r.metadata_json),
    sensitivity: parseSensitivity(r.sensitivity),
    extensions: parseJsonObj(r.extensions_json),
    criticalExtensions: parseJsonObj(r.critical_extensions_json),
  };
}

export function mapEventRow(r: Record<string, unknown>): EventRecord {
  return {
    eventId: String(r.event_id),
    ownerId: String(r.owner_id),
    sourceId: String(r.source_id),
    sourceEventId: String(r.source_event_id),
    kind: String(r.kind),
    actor: String(r.actor),
    body: typeof r.body === 'string' ? r.body : null,
    contentHash: String(r.content_hash),
    occurredAt: String(r.occurred_at),
    occurredTz: typeof r.occurred_tz === 'string' ? r.occurred_tz : null,
    recordedAt: String(r.recorded_at),
    seq: Number(r.seq),
    deletedAt: typeof r.deleted_at === 'string' ? r.deleted_at : null,
    metadata: parseJsonObj(r.metadata_json),
    sensitivity: parseSensitivity(r.sensitivity),
    extensions: parseJsonObj(r.extensions_json),
    criticalExtensions: parseJsonObj(r.critical_extensions_json),
    context: {
      conversationId: typeof r.conversation_id === 'string' ? r.conversation_id : undefined,
      turnId: typeof r.turn_id === 'string' ? r.turn_id : undefined,
      originScope: typeof r.origin_scope === 'string' ? r.origin_scope : undefined,
      originMessageId: typeof r.origin_message_id === 'string' ? r.origin_message_id : undefined,
      workId: typeof r.work_id === 'string' ? r.work_id : undefined,
      taskId: typeof r.task_id === 'string' ? r.task_id : undefined,
      parentTaskId: typeof r.parent_task_id === 'string' ? r.parent_task_id : undefined,
      missionId: typeof r.mission_id === 'string' ? r.mission_id : undefined,
      nodeId: typeof r.node_id === 'string' ? r.node_id : undefined,
      attempt: typeof r.attempt === 'number' ? r.attempt : undefined,
    },
  };
}

export function mapChangeRow(r: Record<string, unknown>): ChangeRecord {
  return {
    ownerId: String(r.owner_id),
    seq: Number(r.seq),
    targetKind: String(r.target_kind) as EntityKind,
    targetId: String(r.target_id),
    revision: r.revision === null ? null : Number(r.revision),
    operation: String(r.operation),
    tombstoneKeyHash: typeof r.tombstone_key_hash === 'string' ? r.tombstone_key_hash : null,
    recordedAt: String(r.recorded_at),
  };
}
