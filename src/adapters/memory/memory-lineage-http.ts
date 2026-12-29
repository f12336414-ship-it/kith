import {
  sanitizeMemoryDelegationLineage,
  type MemoryCheckEventsResponse,
  type MemoryEventBatchItem,
  type MemoryOutboxEventContext,
} from '../../contracts/memory-service-ports.js';
import {
  MemoryEpochMismatchError,
  type MemoryLineageFields,
} from '../../contracts/memory-lineage-types.js';

function nonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function positiveInt(val: unknown): number | undefined {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

function nonNegativeInt(val: unknown): number {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function parseLineageFields(raw: Record<string, unknown>): MemoryLineageFields {
  const datasetId = nonEmptyString(raw.datasetId) ?? nonEmptyString(raw.dataset_id);
  const epoch = positiveInt(raw.epoch);
  const generationId = nonEmptyString(raw.generationId) ?? nonEmptyString(raw.generation_id);
  return {
    ...(datasetId ? { datasetId } : {}),
    ...(epoch !== undefined ? { epoch } : {}),
    ...(generationId ? { generationId } : {}),
  };
}

export function attachParsedLineage<T extends object>(raw: T): T & MemoryLineageFields {
  const lineage = parseLineageFields(raw as Record<string, unknown>);
  return { ...raw, ...lineage };
}

export function buildChangesPath(
  afterSeq: number,
  limit: number,
  lineage?: MemoryLineageFields,
): string {
  const safeAfter = Math.max(0, Math.trunc(afterSeq));
  const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
  const params = new URLSearchParams({ after_seq: String(safeAfter), limit: String(safeLimit) });
  if (lineage?.datasetId?.trim()) params.set('dataset_id', lineage.datasetId.trim());
  if (typeof lineage?.epoch === 'number' && Number.isSafeInteger(lineage.epoch) && lineage.epoch >= 1) {
    params.set('epoch', String(lineage.epoch));
  }
  if (lineage?.generationId?.trim()) params.set('generation_id', lineage.generationId.trim());
  return `/v1/sync/changes?${params.toString()}`;
}

export function maybeBuildEpochMismatchError(
  status: number,
  parsed: Record<string, unknown>,
): MemoryEpochMismatchError | null {
  if (status !== 409) return null;
  if (parsed.code !== 'EPOCH_MISMATCH' && parsed.error !== 'EPOCH_MISMATCH') return null;
  const lineage = parseLineageFields(parsed);
  const committedSeq = nonNegativeInt(parsed.committedSeq ?? parsed.committed_seq);
  const message = typeof parsed.error === 'string' && parsed.error !== 'EPOCH_MISMATCH'
    ? parsed.error
    : undefined;
  return new MemoryEpochMismatchError(
    {
      datasetId: lineage.datasetId ?? '',
      epoch: lineage.epoch ?? 1,
      generationId: lineage.generationId ?? '',
      committedSeq,
    },
    message,
  );
}

export function buildRecallArgs(input: {
  query: string; workHint?: string; asOf?: string; knownAt?: string;
  occurredFrom?: string; occurredTo?: string; preferTaskEvents?: boolean;
  limit?: number; maxChars?: number; includePlaybookHistory?: boolean; sidecarBudgetMs?: number;
}): Record<string, unknown> {
  return {
    query: input.query,
    ...(input.workHint ? { work_hint: input.workHint } : {}),
    ...(input.asOf ? { as_of: input.asOf } : {}),
    ...(input.knownAt ? { known_at: input.knownAt } : {}),
    ...(input.occurredFrom ? { occurred_from: input.occurredFrom } : {}),
    ...(input.occurredTo ? { occurred_to: input.occurredTo } : {}),
    ...(input.preferTaskEvents ? { prefer_task_events: true } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.maxChars !== undefined ? { max_chars: input.maxChars } : {}),
    ...(input.includePlaybookHistory ? { include_playbook_history: true } : {}),
    ...(input.sidecarBudgetMs !== undefined ? { sidecar_budget_ms: input.sidecarBudgetMs } : {}),
  };
}

export function buildTimelineArgs(input: {
  workHint?: string; conversationId?: string; fromIso?: string; toIso?: string;
  order?: 'asc' | 'desc'; limit?: number; cursor?: string; includePlaybookHistory?: boolean;
}): Record<string, unknown> {
  return {
    ...(input.workHint ? { work_hint: input.workHint } : {}),
    ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
    ...(input.fromIso ? { from_iso: input.fromIso } : {}),
    ...(input.toIso ? { to_iso: input.toIso } : {}),
    ...(input.order ? { order: input.order } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.includePlaybookHistory ? { include_playbook_history: true } : {}),
  };
}

export function buildSourceArgs(input: {
  targetKind: 'event' | 'memory' | 'artifact'; targetId: string; offset?: number; maxChars?: number;
}): Record<string, unknown> {
  return {
    target_kind: input.targetKind,
    target_id: input.targetId,
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    ...(input.maxChars !== undefined ? { max_chars: input.maxChars } : {}),
  };
}

export function buildCorrectArgs(input: {
  memoryId: string; expectedRevision: number; value: string;
  basis: 'user_explicit' | 'verified_receipt' | 'model_inferred';
  effectiveFrom: string; retroactive?: boolean; sourceEventIds: string[];
}): Record<string, unknown> {
  return {
    memory_id: input.memoryId,
    expected_revision: input.expectedRevision,
    value: input.value,
    basis: input.basis,
    effective_from: input.effectiveFrom,
    ...(input.retroactive ? { retroactive: true } : {}),
    source_event_ids: input.sourceEventIds,
  };
}

export function sanitizeSyncEventForWire(event: MemoryEventBatchItem): MemoryEventBatchItem {
  if (!event.context) return event;
  const rawCtx = event.context as Record<string, unknown>;
  const {
    rootSessionId, contextId, invocationId, parentContextId, parentInvocationId, captureRole,
    token: _t, grantToken: _gt, grantId: _gid, ...rest
  } = rawCtx;
  const lineage = sanitizeMemoryDelegationLineage({
    rootSessionId: typeof rootSessionId === 'string' ? rootSessionId : undefined,
    contextId: typeof contextId === 'string' ? contextId : undefined,
    invocationId: typeof invocationId === 'string' ? invocationId : undefined,
    parentContextId: typeof parentContextId === 'string' ? parentContextId : undefined,
    parentInvocationId: typeof parentInvocationId === 'string' ? parentInvocationId : undefined,
    captureRole: typeof captureRole === 'string' ? captureRole : undefined,
  });
  const context: MemoryOutboxEventContext = {
    ...(rest as MemoryOutboxEventContext),
    ...(lineage ?? {}),
  };
  return { ...event, context };
}

export function parseCheckEventsResponse(raw: Record<string, unknown>): MemoryCheckEventsResponse {
  const lineage = parseLineageFields(raw);
  const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []);
  return {
    datasetId: lineage.datasetId ?? '',
    epoch: lineage.epoch ?? 1,
    generationId: lineage.generationId ?? '',
    committedSeq: nonNegativeInt(raw.committedSeq ?? raw.committed_seq),
    present: strList(raw.present),
    tombstoned: strList(raw.tombstoned),
    missing: strList(raw.missing),
  };
}

export function buildForgetArgs(input: {
  targetKind: 'event' | 'memory' | 'artifact'; targetId: string; operationId: string; expectedRevision?: number; reason?: string;
}): Record<string, unknown> {
  return {
    target_kind: input.targetKind,
    target_id: input.targetId,
    operation_id: input.operationId,
    ...(input.expectedRevision !== undefined ? { expected_revision: input.expectedRevision } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  };
}
