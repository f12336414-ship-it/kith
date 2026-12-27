import {
  extractLineageFields,
  type MemoryLineageFields,
  type MemorySensitivity,
} from './memory-lineage-types.js';

export type MemoryReconciliationStatus =
  | 'clean'
  | 'check_pending'
  | 'dataset_mismatch'
  | 'gap_detected'
  | 'gaps_remaining';

export type MemoryReconciliationPauseReason = 'check_pending' | 'dataset_mismatch' | 'gap_detected';

export type MemoryReconciliationResolution = 'catchup' | 'accept_rollback';

export interface MemoryCheckEventItem {
  sourceEventId: string;
  kind?: string;
  actor?: string;
  body?: string;
  occurredAt?: string;
  conversationId?: string;
  turnId?: string;
  originMessageId?: string;
}

export interface MemoryCheckEventsRequest {
  ownerId?: string;
  sourceId: string;
  sourceEventIds?: string[];
  items?: MemoryCheckEventItem[];
}

export interface MemoryCheckEventsResponse extends MemoryLineageFields {
  datasetId: string;
  epoch: number;
  generationId: string;
  committedSeq: number;
  present: string[];
  tombstoned: string[];
  missing: string[];
}

export interface MemoryReconciliationState {
  status: MemoryReconciliationStatus;
  previousLineage?: MemoryLineageFields;
  currentLineage?: MemoryLineageFields;
  missingEventIds: string[];
  recoverableEventIds: string[];
  unrecoverableEventIds: string[];
  tombstonedEventIds: string[];
  detectedAt?: string;
  resolvedAt?: string;
  resolution?: MemoryReconciliationResolution | null;
  lastError?: string;
}

export interface MemoryReconciliationReport extends MemoryReconciliationState {
  outboundPaused: boolean;
  pauseReason: MemoryReconciliationPauseReason | null;
  missingCount: number;
  recoverableCount: number;
  unrecoverableCount: number;
  tombstonedCount: number;
}

export interface MemoryReconcileActionResult {
  ok: boolean;
  action: MemoryReconciliationResolution;
  replayedCount: number;
  tombstonedCount: number;
  failedCount: number;
  unrecoverableEventIds: string[];
  state: MemoryReconciliationReport;
}

export interface MemoryAckedOutboxRef {
  id: number;
  sourceEventId: string;
  entityKind: 'message' | 'task' | 'mission' | 'mission_node' | 'playbook';
  entityId: string;
  sensitivity?: MemorySensitivity;
  kind?: string;
  actor?: string;
  body?: string;
  occurredAt?: string;
  conversationId?: string;
  turnId?: string;
  originMessageId?: string;
  originScope?: string;
  workId?: string;
  ackedAt?: string;
  createdAt: string;
}

export class MemoryReconciliationError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code: string) {
    super(message);
    this.name = 'MemoryReconciliationError';
  }
}

export function createCleanReconciliationState(): MemoryReconciliationState {
  return {
    status: 'clean',
    missingEventIds: [],
    recoverableEventIds: [],
    unrecoverableEventIds: [],
    tombstonedEventIds: [],
    resolution: null,
  };
}

export function isOutboundPausedStatus(status: MemoryReconciliationStatus): boolean {
  return status === 'check_pending' || status === 'dataset_mismatch' || status === 'gap_detected';
}

export function toReconciliationReport(state: MemoryReconciliationState): MemoryReconciliationReport {
  const pauseReason: MemoryReconciliationPauseReason | null = isOutboundPausedStatus(state.status)
    ? (state.status as MemoryReconciliationPauseReason)
    : null;
  return {
    ...state,
    outboundPaused: pauseReason !== null,
    pauseReason,
    missingCount: state.missingEventIds.length,
    recoverableCount: state.recoverableEventIds.length,
    unrecoverableCount: state.unrecoverableEventIds.length,
    tombstonedCount: state.tombstonedEventIds.length,
  };
}

export function isForeignDatasetSwitch(
  prev?: MemoryLineageFields | null,
  next?: MemoryLineageFields | null,
): boolean {
  const a = extractLineageFields(prev);
  const b = extractLineageFields(next);
  return Boolean(a.datasetId && b.datasetId && a.datasetId !== b.datasetId);
}
