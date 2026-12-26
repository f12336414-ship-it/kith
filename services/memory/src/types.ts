export type ArtifactCategory = 'user_attachment' | 'deliverable' | 'ephemeral_ui';
export type MemoryStatus = 'active' | 'superseded' | 'withdrawn';
export type MemoryBasis = 'user_explicit' | 'verified_receipt' | 'model_inferred';
export type EngineStatus = 'ok' | 'lagging' | 'quarantined' | 'offline';
export type Role = 'sync-writer' | 'supervisor-reader' | 'work-scoped-reader' | 'mutator' | 'admin';
export type EntityKind = 'event' | 'memory' | 'artifact' | 'identity';
export type Sensitivity = 'public' | 'work' | 'private' | 'sensitive';
export const SENSITIVITY_LEVELS: ReadonlySet<string> = new Set<Sensitivity>(['public', 'work', 'private', 'sensitive']);
export const SUPPORTED_CRITICAL_EXTENSIONS: ReadonlySet<string> = new Set<string>([]);

export class MemoryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400
  ) {
    super(message);
    this.name = 'MemoryError';
  }
}

export function assertValidSensitivity(value: string | undefined): Sensitivity | undefined {
  if (value === undefined) return undefined;
  if (!SENSITIVITY_LEVELS.has(value)) throw new MemoryError('INVALID_SENSITIVITY', `Invalid sensitivity: ${value}`, 400);
  return value as Sensitivity;
}

export function assertSupportedCriticalExtensions(ext: Record<string, unknown> | null | undefined): void {
  if (ext === null || ext === undefined) return;
  if (typeof ext !== 'object' || Array.isArray(ext)) {
    throw new MemoryError('INVALID_PARAM', 'criticalExtensions must be a JSON object', 400);
  }
  for (const key of Object.keys(ext)) {
    if (!SUPPORTED_CRITICAL_EXTENSIONS.has(key)) {
      throw new MemoryError('UNSUPPORTED_CRITICAL_EXTENSION', `Unsupported critical extension: ${key}`, 400);
    }
  }
}

export interface AuthContext {
  ownerId: string;
  role: Role;
  sourceId?: string;
  workId?: string;
  grantedEventIds?: string[];
  grantedArtifactIds?: string[];
  restrictedNoPrivate?: boolean;
}

export interface EventContext {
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
}

export interface RelationInput {
  fromKind?: EntityKind;
  fromId?: string;
  type: string;
  toKind: EntityKind;
  toId?: string;
  targetSourceId?: string;
  targetSourceEventId?: string;
}

export interface EventInput {
  sourceEventId: string; kind: string; actor: string; body: string;
  occurredAt: string; occurredTz?: string; context?: EventContext;
  relations?: RelationInput[]; artifactDigests?: string[];
  metadata?: Record<string, unknown>; sensitivity?: Sensitivity;
  extensions?: Record<string, unknown> | null;
  criticalExtensions?: Record<string, unknown> | null;
}

export interface EventRecord {
  eventId: string; ownerId: string; sourceId: string; sourceEventId: string;
  kind: string; actor: string; body: string | null; contentHash: string;
  occurredAt: string; occurredTz: string | null; recordedAt: string; seq: number;
  deletedAt: string | null; metadata: Record<string, unknown> | null;
  sensitivity: Sensitivity;
  extensions: Record<string, unknown> | null;
  criticalExtensions: Record<string, unknown> | null;
  context: EventContext | null;
}

export interface AppendEventResult {
  sourceEventId: string;
  status: 'inserted' | 'deduplicated' | 'conflict' | 'tombstoned' | 'missing_artifact';
  eventId?: string;
  seq?: number;
  error?: string;
}

export interface MemoryInput {
  memoryId?: string; kind: string; subjectKey: string; subject: string; value: string;
  appliesTo: string; basis: MemoryBasis; generatorVersion: string;
  validFrom: string; validTo?: string | null; sourceEventIds: string[];
  artifactIds?: string[]; metadata?: Record<string, unknown> | null;
  sensitivity?: Sensitivity; extensions?: Record<string, unknown> | null;
  criticalExtensions?: Record<string, unknown> | null;
}

export interface MemoryCorrectionInput {
  memoryId: string; expectedRevision: number; value: string; subject?: string;
  appliesTo?: string; basis: MemoryBasis; effectiveFrom: string;
  retroactive?: boolean; generatorVersion?: string; sourceEventIds: string[];
  artifactIds?: string[]; metadata?: Record<string, unknown> | null;
  sensitivity?: Sensitivity; extensions?: Record<string, unknown> | null;
  criticalExtensions?: Record<string, unknown> | null;
}

export interface MemoryRecord {
  memoryId: string; revision: number; ownerId: string; kind: string;
  subjectKey: string; subject: string; value: string; appliesTo: string;
  basis: MemoryBasis; status: MemoryStatus; generatorVersion: string;
  validFrom: string; validTo: string | null; recordedAt: string; recordedTo: string | null; seq: number;
  sourceEventIds: string[]; artifactIds: string[];
  metadata?: Record<string, unknown> | null;
  sensitivity: Sensitivity;
  extensions: Record<string, unknown> | null;
  criticalExtensions: Record<string, unknown> | null;
}

export interface ArtifactInput {
  digest: string; bytes: number; mediaType: string; filename: string;
  category: ArtifactCategory; sensitivity?: Sensitivity;
  extensions?: Record<string, unknown> | null;
  criticalExtensions?: Record<string, unknown> | null;
}

export interface ArtifactRecord {
  artifactId: string; ownerId: string; digest: string; bytes: number;
  mediaType: string; filename: string; category: ArtifactCategory;
  status: string; recordedAt: string; deletedAt: string | null;
  sensitivity: Sensitivity;
  extensions: Record<string, unknown> | null;
  criticalExtensions: Record<string, unknown> | null;
}

export interface ChangeRecord {
  ownerId: string;
  seq: number;
  targetKind: EntityKind;
  targetId: string;
  revision: number | null;
  operation: string;
  tombstoneKeyHash: string | null;
  recordedAt: string;
}

export interface EngineState {
  ownerId: string;
  indexedThrough: number;
  extractedThrough: number;
  engineStatus: EngineStatus;
  updatedAt: string;
}

export interface SidecarCandidate {
  targetKind: 'memory' | 'event';
  targetId: string;
  revision?: number;
  score: number;
  final?: number;
  semantic?: number | null;
  keyword?: number | null;
  reranker?: number | null;
}

export interface RecallRequest {
  query: string;
  workHint?: string;
  asOf?: string;
  knownAt?: string;
  limit?: number;
  maxChars?: number;
  includePlaybookHistory?: boolean;
}

export interface RecallItem {
  targetKind: 'memory' | 'event';
  id: string;
  revision?: number;
  kind: string;
  text: string;
  basis: MemoryBasis | 'event_record';
  historicalOnly: boolean;
  lifecycleStatus?: string;
  sourceEventIds: string[];
  artifactIds: string[];
  occurredAt: string;
  source: 'primary' | 'sidecar' | 'tail_fts' | 'unextracted_recency';
}

export interface RecallResponse {
  items: RecallItem[];
  activeConstraints?: RecallItem[];
  recentUnextractedEvents: RecallItem[];
  suppressedStaleMemoryIds: string[];
  committedSeq: number;
  indexedThrough: number;
  extractedThrough: number;
  indexLagSeq: number;
  tailScanned: boolean;
  engineStatus: EngineStatus;
  degraded: boolean;
}

export type ConstraintActionCategory =
  | 'publish' | 'draft' | 'reply' | 'mail' | 'delete' | 'sandbox' | 'external_write' | 'general';
export type ConstraintEnforcement = 'forbid' | 'require_approval' | 'allow';

export interface ConstraintRecord {
  constraintId: string; ownerId: string; sourceEventId: string; originWorkId: string | null;
  appliesTo: string; actionKey: string; actionCategory: ConstraintActionCategory;
  polarity: 'forbid' | 'allow'; enforcement: ConstraintEnforcement; excludedScopes: string[];
  summary: string; status: 'active' | 'superseded' | 'withdrawn'; version: number; seq: number;
  occurredAt: string; recordedAt: string;
}
export interface TombstoneCheckpoint {
  formatVersion: string; createdAt: string; ownerIds: string[];
  count: number; maxSeq: number; chainHash: string;
}

export interface TimelineRequest {
  workHint?: string;
  conversationId?: string;
  fromIso?: string;
  toIso?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  cursor?: string;
  includePlaybookHistory?: boolean;
}

export interface SourceRequest {
  targetKind: EntityKind;
  targetId: string;
  offset?: number;
  maxChars?: number;
}

export interface ForgetRequest {
  targetKind: 'event' | 'memory' | 'artifact';
  targetId: string;
  operationId: string;
  reason?: string;
}

export interface ForgetResult {
  operationId: string;
  deduplicated: boolean;
  affectedEventIds: string[];
  revokedMemoryIds: string[];
  updatedMemoryIds: string[];
  deletedBlobDigests: string[];
  tombstoneHashes: string[];
}

export interface ArchiveFileEntry { path: string; bytes: number; sha256: string; }
export interface ArchiveManifest {
  formatVersion: string; canonicalSource: 'jsonl'; snapshotSeq: number; createdAt: string;
  counts: Record<string, number>; files: ArchiveFileEntry[]; mirror?: ArchiveFileEntry;
}
export interface VerifyArchiveResult {
  ok: boolean; snapshotSeq: number; mirrorPresent: boolean;
  warnings: string[]; errors: string[]; counts: Record<string, number>;
}
