import type { ScopeContextState } from './context-types.js';
import type {
  ChatMessage,
  LessonRecord,
  LessonUpsertInput,
  MemorySearchHit,
  TaskRecord,
  TaskStatus,
  UsageRecord,
  UsageSummary,
} from './types.js';
import type {
  ApprovalRecord,
  ApprovalStatus,
  ArchiveResult,
  EvolutionRunRecord,
  LockAcquireResult,
  ProactiveStateRecord,
  ResourceLockRecord,
} from './runtime-types.js';

export interface ArtifactListQuery {
  explicitDir?: string;
  matchTokens?: string[];
  extraRelPaths?: string[];
  limit?: number;
}

export interface ScopedArtifactInfo {
  relPath: string;
  name: string;
  sizeBytes: number;
  updatedAt: string;
  kind: 'image' | 'doc' | 'file';
}

export interface ArtifactStorePort {
  offloadArtifact(taskOrSessionId: string, filename: string, content: string): string;
  readArtifact(relPath: string): string | null;
  listScopedArtifacts(query: ArtifactListQuery): ScopedArtifactInfo[];
  readArtifactBinary(relPath: string): { contentType: string; data: Buffer } | null;
}

export interface MessageSearchInput {
  query: string;
  scopeId?: string;
  beforeIso?: string;
  limit?: number;
  shortScanLimit?: number;
}

export interface MessageRepo {
  append(message: ChatMessage): void;
  listRecent(limit: number, scopeId?: string, afterIso?: string): ChatMessage[];
  getById?(id: string): ChatMessage | null;
  listAround?(messageId: string, radius?: number): ChatMessage[];
  searchMessages?(input: MessageSearchInput): ChatMessage[];
  getScopeContext?(scopeId: string): ScopeContextState | null;
  saveScopeContext?(state: ScopeContextState): void;
  listScopeStats?(): Array<{ scopeId: string; messageCount: number; lastMessageAt?: string }>;
}

export interface TaskRepo {
  create(task: TaskRecord): void;
  createWithWorkstreamLink?(task: TaskRecord, workstreamSlug?: string): void;
  getById(id: string): TaskRecord | null;
  listByIds(ids: string[]): TaskRecord[];
  findByActiveIdempotencyKey(key: string): TaskRecord | null;
  list(limit?: number): TaskRecord[];
  listActive(): TaskRecord[];
  updateStatus(id: string, status: TaskStatus, receiptJson?: string): void;
  updateCheckpoint(id: string, checkpointJson: string): void;
}

export interface ApprovalRepo {
  create(record: ApprovalRecord): void;
  getById(id: string): ApprovalRecord | null;
  listPending(): ApprovalRecord[];
  listAll(limit?: number): ApprovalRecord[];
  resolve(id: string, status: ApprovalStatus, reason?: string): ApprovalRecord | null;
}

export interface ResourceLockRepo {
  acquireBatch(taskId: string, sortedKeys: string[], ttlMs: number): LockAcquireResult;
  renewTaskLocks(taskId: string, ttlMs: number): number;
  releaseTaskLocks(taskId: string): number;
  listActive(): ResourceLockRecord[];
  purgeExpired(): number;
}

export interface ProactiveRepo {
  recordSignalIfNew(signalKey: string, source: string, cursorValue?: string): boolean;
  addSalience(topicKey: string, delta: number): number;
  getTopicState(topicKey: string): ProactiveStateRecord | null;
  listTopics(): ProactiveStateRecord[];
  setWakeWhen(topicKey: string, note: string, wakeAtIso: string): void;
  listDueWakeups(nowIso: string): Array<{ topicKey: string; note: string; wakeAtIso: string }>;
  clearWakeWhen(topicKey: string): void;
}

export interface EvolutionRepo {
  create(run: EvolutionRunRecord): void;
  getById(id: string): EvolutionRunRecord | null;
  list(limit?: number): EvolutionRunRecord[];
  update(
    id: string,
    patch: Partial<Pick<EvolutionRunRecord, 'status' | 'checksPassed' | 'stableCommit' | 'diffSummary'>>
  ): EvolutionRunRecord | null;
}

export interface MemoryIndexRepo {
  upsertDocument(path: string, title: string, content: string): void;
  removeDocument(path: string): void;
  searchDocuments(query: string, limit: number): MemorySearchHit[];
  upsertLesson(input: LessonUpsertInput): LessonRecord;
  listLessons(scope?: string): LessonRecord[];
  markLessonSuperseded(id: string, supersededBy: string): void;
  deleteLesson(id: string): boolean;
}

export interface UsageRepo {
  record(entry: UsageRecord): void;
  summary(): UsageSummary;
}

export interface MaintenancePort {
  runMaintenance(): { checkpointed: boolean; vacuumed: boolean; optimized: boolean };
  offloadArtifact(taskOrSessionId: string, filename: string, content: string): string;
  offloadArtifactBinary?(taskOrSessionId: string, filename: string, data: Uint8Array): string;
  readArtifact(relPath: string): string | null;
  getDbStats(): { dbSizeBytes: number; messageCount: number; taskCount: number; lessonCount: number };
}

export interface ArchivePort {
  archiveOlderThan(retentionDays: number, now?: Date): ArchiveResult;
}

export interface WorkstreamMetaRow {
  slug: string;
  title: string;
  status: string;
  autonomy: string;
  waitFor?: string;
  waitReason?: string;
  monitor?: string;
  monitorIntervalSec: number;
  monitorNetwork: boolean;
  maxTurnsPerBurst: number;
  platforms: string[];
  cadence: string;
  artifactDir?: string;
  skillIds: string[];
  keywords: string[];
  updatedAt: string;
}

export interface WorkstreamRepo {
  upsert(row: WorkstreamMetaRow): void;
  getBySlug(slug: string): WorkstreamMetaRow | null;
  list(): WorkstreamMetaRow[];
  linkTask(slug: string, taskId: string): void;
  findSlugByTaskId?(taskId: string): string | null;
  listTaskIds(slug: string, limit?: number): string[];
  listTaskIdsBySlug(): Map<string, string[]>;
  delete(slug: string): boolean;
}
