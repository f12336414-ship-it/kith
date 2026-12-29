import type { MemoryActiveConstraintDto } from './memory-constraints.js';
import type {
  MemoryClientTelemetrySnapshot, MemoryDaemonHealthDto, MemoryMcpProbeResult,
} from './memory-health-types.js';
import type {
  MemoryIngestMode, MemoryLineageFields, MemorySensitivity, MemorySyncLineageState,
} from './memory-lineage-types.js';
import type {
  MemoryAckedOutboxRef, MemoryCheckEventsRequest, MemoryCheckEventsResponse, MemoryReconciliationState,
} from './memory-reconciliation-types.js';
export * from './memory-constraints.js';
export * from './memory-delegation-types.js';
export * from './memory-health-types.js';
export * from './memory-lineage-types.js';
export * from './memory-reconciliation-types.js';

export type MemoryOutboxStatus = 'pending' | 'sending' | 'acked' | 'conflict' | 'failed';
export type MemoryOutboxEntityKind = 'message' | 'task' | 'mission' | 'mission_node' | 'playbook';
export type MemoryArtifactCategory = 'user_attachment' | 'deliverable' | 'ephemeral_ui';
export type MemoryServiceAuthRole = 'sync' | 'supervisor' | 'mutator' | 'work' | 'delegated';

export interface MemoryOutboxArtifactRef {
  relPath: string;
  digest: string;
  bytes: number;
  mediaType: string;
  filename: string;
  category: MemoryArtifactCategory;
}

export interface MemoryOutboxEventContext {
  conversationId?: string;
  turnId?: string;
  originScope?: string;
  originMessageId?: string;
  workId?: string;
  taskId?: string;
  parentTaskId?: string;
  missionId?: string;
  nodeId?: string;
  attempt?: number;
  rootSessionId?: string;
  contextId?: string;
  invocationId?: string;
  parentContextId?: string;
  parentInvocationId?: string;
  captureRole?: string;
}

export interface MemoryOutboxRelationRef {
  fromKind?: 'event' | 'memory' | 'artifact';
  fromId?: string;
  type: string;
  toKind: 'event' | 'memory' | 'artifact';
  toId?: string;
  targetSourceId?: string;
  targetSourceEventId?: string;
}

export interface MemoryEventBatchItem {
  sourceEventId: string;
  kind: string;
  actor: string;
  body: string;
  occurredAt: string;
  occurredTz?: string;
  sensitivity?: MemorySensitivity;
  ingestMode?: MemoryIngestMode;
  context?: MemoryOutboxEventContext;
  relations?: MemoryOutboxRelationRef[];
  artifactDigests?: string[];
  metadata?: Record<string, unknown>;
}

export interface MemoryOutboxItem {
  id: number;
  sourceEventId: string;
  entityKind: MemoryOutboxEntityKind;
  entityId: string;
  sensitivity?: MemorySensitivity;
  payload: MemoryEventBatchItem;
  attachments: MemoryOutboxArtifactRef[];
  status: MemoryOutboxStatus;
  attempts: number;
  lastError?: string;
  nextRetryAt?: string;
  createdAt: string;
  ackedAt?: string;
}

export interface MemorySyncStats {
  pending: number;
  sending: number;
  acked: number;
  conflict: number;
  failed: number;
  lastCursorSeq: number;
}

export interface MemoryOutboxRepo {
  claimPending(limit?: number, nowIso?: string): MemoryOutboxItem[];
  resetStaleSending?(): number;
  markAcked(ids: readonly number[], ackedAt?: string): void;
  markConflict(id: number, error: string): void;
  markRetry(id: number, error: string, nextRetryAt: string, permanent?: boolean): void;
  getStats(): MemorySyncStats;
  getCursor(key?: string): number;
  setCursor(seq: number, key?: string): void;
  getLineageState?(key?: string): MemorySyncLineageState;
  setLineageState?(state: MemorySyncLineageState, key?: string): void;
  getReconciliationState?(key?: string): MemoryReconciliationState;
  setReconciliationState?(state: MemoryReconciliationState, key?: string): void;
  listAckedForReconcile?(limit?: number, afterId?: number): MemoryAckedOutboxRef[];
  classifyMissingSourceIds?(sourceEventIds: readonly string[]): { recoverable: string[]; unrecoverable: string[] };
  requeueBackfillEvents?(sourceEventIds: readonly string[]): { requeued: string[]; unrecoverable: string[] };
  discardBackfillEvents?(sourceEventIds: readonly string[], nowIso?: string): void;
  claimBySourceIds?(sourceEventIds: readonly string[], nowIso?: string): MemoryOutboxItem[];
  hasUnackedForEntity(entityKind: MemoryOutboxEntityKind, entityId: string): boolean;
  setEnabledProvider?(fn: () => boolean): void;
}

export interface MemoryChangeEvent {
  ownerId: string;
  seq: number;
  targetKind: 'event' | 'memory' | 'artifact';
  targetId: string;
  revision: number | null;
  operation: string;
  tombstoneKeyHash: string | null;
  recordedAt: string;
}

export interface MemoryAppendResultDto {
  sourceEventId: string;
  status: 'inserted' | 'deduplicated' | 'conflict' | 'tombstoned' | 'missing_artifact';
  eventId?: string;
  seq?: number;
  error?: string;
}

export interface MemorySyncEventsResponse extends MemoryLineageFields {
  ok: boolean;
  committedSeq: number;
  results: MemoryAppendResultDto[];
  artifacts?: Array<{ artifactId: string; digest: string }>;
}

export interface MemorySyncChangesResponse extends MemoryLineageFields {
  committedSeq: number;
  changes: MemoryChangeEvent[];
}

export interface MemoryActiveConstraintsResponse extends MemoryLineageFields {
  committedSeq: number;
  constraints: MemoryActiveConstraintDto[];
}

export interface MemoryRecallItemDto {
  targetKind: 'memory' | 'event';
  id: string;
  revision?: number;
  kind: string;
  text: string;
  basis: 'user_explicit' | 'verified_receipt' | 'model_inferred' | 'event_record';
  historicalOnly: boolean;
  lifecycleStatus?: string;
  sourceEventIds: string[];
  artifactIds: string[];
  occurredAt: string;
  source: 'primary' | 'sidecar' | 'tail_fts' | 'unextracted_recency';
}

export interface MemoryRecallResultDto {
  items: MemoryRecallItemDto[]; activeConstraints?: MemoryRecallItemDto[]; recentUnextractedEvents: MemoryRecallItemDto[]; suppressedStaleMemoryIds: string[];
  committedSeq: number; indexedThrough: number; extractedThrough: number; indexLagSeq: number;
  tailScanned: boolean; engineStatus: string; degraded: boolean;
  sidecarStatus?: string; sidecarLatencyMs?: number;
}

export interface MemoryTimelineResultDto {
  events: Array<{
    eventId: string; sourceId: string; sourceEventId: string; kind: string; actor: string;
    body: string | null; occurredAt: string; seq: number;
    context?: MemoryOutboxEventContext | null; metadata?: Record<string, unknown> | null;
  }>;
  committedSeq: number;
}

export interface MemorySourceResultDto {
  targetKind: 'event' | 'memory' | 'artifact';
  targetId: string;
  content?: string;
  totalChars?: number;
  offset?: number;
  truncated?: boolean;
  metadata?: Record<string, unknown>;
}

export interface MemoryReflectResultDto {
  summary: string;
  items: MemoryRecallItemDto[];
  committedSeq: number;
  degraded?: boolean;
}

export type MemoryServiceClientAuth =
  | { role: 'sync' | 'supervisor' | 'mutator' | 'work'; workSlug?: string; token?: string }
  | { role: 'delegated'; token: string; workSlug?: string };

export interface MemoryServiceClientPort {
  uploadBlob(sha256: string, data: Uint8Array, auth?: MemoryServiceClientAuth): Promise<{ digest: string; bytes: number }>;
  syncEvents(
    req: { sourceId: string; artifacts?: Array<Omit<MemoryOutboxArtifactRef, 'relPath'>>; events: MemoryEventBatchItem[]; ingestMode?: MemoryIngestMode },
    auth?: MemoryServiceClientAuth,
    opts?: { expectedGenerationId?: string;signal?:AbortSignal }
  ): Promise<MemorySyncEventsResponse>;
  listChanges(
    afterSeq: number,
    limit?: number,
    auth?: MemoryServiceClientAuth,
    lineage?: MemoryLineageFields
  ): Promise<MemorySyncChangesResponse>;
  checkEvents?(
    req: MemoryCheckEventsRequest,
    auth?: MemoryServiceClientAuth
  ): Promise<MemoryCheckEventsResponse | null>;
  listActiveConstraints?(auth?: MemoryServiceClientAuth): Promise<MemoryActiveConstraintsResponse>;
  recall(
    input: { query: string; workHint?: string; asOf?: string; knownAt?: string; occurredFrom?: string; occurredTo?: string; preferTaskEvents?: boolean; limit?: number; maxChars?: number; includePlaybookHistory?: boolean; sidecarBudgetMs?: number },
    auth?: MemoryServiceClientAuth,
    opts?: { signal?: AbortSignal }
  ): Promise<MemoryRecallResultDto>;
  timeline(
    input: { workHint?: string; conversationId?: string; fromIso?: string; toIso?: string; order?: 'asc' | 'desc'; limit?: number; cursor?: string; includePlaybookHistory?: boolean },
    auth?: MemoryServiceClientAuth,
    opts?: { signal?: AbortSignal }
  ): Promise<MemoryTimelineResultDto>;
  source(
    input: { targetKind: 'event' | 'memory' | 'artifact'; targetId: string; offset?: number; maxChars?: number },
    auth?: MemoryServiceClientAuth,opts?:{signal?:AbortSignal}
  ): Promise<MemorySourceResultDto>;
  reflect(input: { query: string; workHint?: string; maxChars?: number }, auth?: MemoryServiceClientAuth): Promise<MemoryReflectResultDto>;
  correct(
    input: {
      memoryId: string; expectedRevision: number; value: string;
      basis: 'user_explicit' | 'verified_receipt' | 'model_inferred';
      effectiveFrom: string; retroactive?: boolean; sourceEventIds: string[];
    },
    auth?: MemoryServiceClientAuth,opts?:{signal?:AbortSignal}
  ): Promise<unknown>;
  forget(
    input: { targetKind: 'event' | 'memory' | 'artifact'; targetId: string; operationId: string; expectedRevision?: number; reason?: string },
    auth?: MemoryServiceClientAuth,opts?:{signal?:AbortSignal}
  ): Promise<unknown>;
  health(auth?: MemoryServiceClientAuth,opts?:{signal?:AbortSignal}): Promise<MemoryDaemonHealthDto>;
  probeMcp?(auth: MemoryServiceClientAuth, opts?: { timeoutMs?: number }): Promise<MemoryMcpProbeResult>;
  registerWork?(input: { workId: string; alias: string; title?: string }, auth?: MemoryServiceClientAuth): Promise<{ ok: boolean; workId: string; alias: string }>;
  getTelemetry?(): MemoryClientTelemetrySnapshot;
}

export type PlaybookTransitionType =
  | 'created' | 'updated' | 'trial' | 'verified' | 'retired'
  | 'superseded' | 'deleted' | 'pinned' | 'unpinned' | 'feedback';

export interface PlaybookTransitionEvent {
  lessonId: string; version: number; transition: PlaybookTransitionType; scope: string; kind: string; status: string;
  niche: string; summary: string; detail: string; sourceTaskId?: string; supersededBy?: string; pinned: boolean;
  trials: number; wins: number; fails: number; avoidWhen?: string; outcome?: 'win' | 'fail' | 'neutral'; note?: string;
  occurredAt: string;
}

export interface MemoryProxyToolHandlers {
  memoryRecall?: (input: {
    query: string; workHint?: string; asOf?: string; knownAt?: string; limit?: number; maxChars?: number; includePlaybookHistory?: boolean;
  }, context?: import('./runtime-ports.js').ToolExecutionContext) => Promise<unknown>;
  memoryTimeline?: (input: {
    workHint?: string; conversationId?: string; fromIso?: string; toIso?: string; order?: 'asc' | 'desc'; limit?: number; cursor?: string; includePlaybookHistory?: boolean;
  }, context?: import('./runtime-ports.js').ToolExecutionContext) => Promise<unknown>;
  memorySource?: (input: {
    targetKind: 'event' | 'memory' | 'artifact'; targetId: string; offset?: number; maxChars?: number;
  }, context?: import('./runtime-ports.js').ToolExecutionContext) => Promise<unknown>;
  memoryReflect?: (input: {
    query: string; workHint?: string; asOf?: string; knownAt?: string; limit?: number; maxChars?: number;
  }, context?: import('./runtime-ports.js').ToolExecutionContext) => Promise<unknown>;
  memoryCorrect?: (input: {
    memoryId: string; expectedRevision: number; value: string; basis?: 'user_explicit' | 'verified_receipt' | 'model_inferred';
    effectiveFrom?: string; retroactive?: boolean; sourceEventIds?: string[];
  }, context?: import('./runtime-ports.js').ToolExecutionContext) => Promise<unknown>;
  memoryForget?: (input: {
    targetKind: 'event' | 'memory' | 'artifact'; targetId: string; operationId: string; reason?: string;
  }, context?: import('./runtime-ports.js').ToolExecutionContext) => Promise<unknown>;
}
