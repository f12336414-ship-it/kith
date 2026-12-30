import type { MemoryDelegationLineage } from './memory-delegation-types.js';
import type { TaskVerificationRecord } from './external-action-types.js';
import type { EventResolutionOp } from './monitoring-types.js';
import type { ScopeContextState } from './context-types.js';
import type { ConnectionUsageStats } from './model-types.js';
import type {
  ChatMessage,
  LessonRecord,
  LessonStatus,
  LessonUpsertInput,
  TaskRecord,
  TaskReceipt,
  UsageRecord,
  UsageSummary,
} from './types.js';
import type { TaskAttemptRecord, TaskTransitionPlan, TaskTransitionResult } from './task-lifecycle.js';
import type {
  ApprovalRecord,
  ApprovalStatus,
  ArchiveResult,
  EvolutionRunRecord,
  LockAcquireResult,
  ProactiveItem, ProactiveStateRecord,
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
  kind: 'image' | 'video' | 'doc' | 'file';
}

export interface ArtifactInspectResult {
  exists: boolean;
  sizeBytes: number;
  sha256: string;
  kind: 'video' | 'image' | 'script' | 'other';
  validMedia: boolean;
  reason?: string;
}
export interface ArtifactReadOptions { includeDiagnostics?: boolean } // Trusted host caller only.
export interface ArtifactStorePort {
  offloadArtifact(taskOrSessionId: string, filename: string, content: string): string;
  readArtifact(relPath: string, options?: ArtifactReadOptions): string | null;
  listScopedArtifacts(query: ArtifactListQuery): ScopedArtifactInfo[];
  readArtifactBinary(relPath: string, options?: ArtifactReadOptions): { contentType: string; data: Buffer } | null;
  hashArtifact?(relPath: string): string | null;
  inspectArtifact?(relPath: string): ArtifactInspectResult | null;
  verifyOwnedArtifact?(relPath: string, owner: import('./artifact-ownership.js').ArtifactOwner): boolean;
}
export interface MessageSearchInput {
  query: string;
  scopeId?: string;
  beforeIso?: string;
  limit?: number;
  shortScanLimit?: number;
}

export interface MessageRepo {
  append(message: ChatMessage, searchText?: string): void;
  listRecent(limit: number, scopeId?: string, afterIso?: string): ChatMessage[];
  contextPage(scopeId: string, through?: string, since?: string): ChatMessage[];
  getById?(id: string): ChatMessage | null;
  listAround?(messageId: string, radius?: number): ChatMessage[];
  searchMessages?(input: MessageSearchInput): ChatMessage[];
  getScopeContext?(scopeId: string): ScopeContextState | null;
  saveScopeContext?(state: ScopeContextState): void;
  listScopeStats?(): Array<{ scopeId: string; messageCount: number; lastMessageAt?: string }>;
}

export interface TaskRepo {
  create(task: TaskRecord): void;
  getById(id: string): TaskRecord | null;
  runTransitionTx(taskId: string, decide: (current: TaskRecord, activeAttempt: TaskAttemptRecord | null, now: string) => TaskTransitionPlan | null): TaskTransitionResult;
  markSideEffect(id: string, attemptId?: string): boolean;
  listPendingDeliveries(): Array<{ receipt: TaskReceipt; rawOutput?: string }>;
  ackDelivery(taskId: string): void;
  findByActiveIdempotencyKey(key: string, scopeId?: string): TaskRecord | null;
  list(limit?: number): TaskRecord[];
  listActive(): TaskRecord[];
  listProgressTasks(): TaskRecord[];
  updateCheckpoint(id: string, checkpointJson: string, attemptId?: string): boolean;
  updateExecutionLineage?(id: string, lineage: MemoryDelegationLineage | null): void;
  listAttempts?(taskId: string): TaskAttemptRecord[];
  getActiveAttempt?(taskId: string): TaskAttemptRecord | null;
}

export interface ApprovalRepo {
  create(record: ApprovalRecord): void;
  getById(id: string): ApprovalRecord | null;
  listByTask?(taskId: string): ApprovalRecord[];
  listPending(): ApprovalRecord[];
  listAll(limit?: number): ApprovalRecord[];
  resolve(id: string, status: ApprovalStatus, reason?: string): ApprovalRecord | null;
  findUnconsumedApproved?(taskId: string, toolName: string, actionDigest: string, nowIso?: string): ApprovalRecord | null;
  consumeApproved?(id: string, taskId: string, attemptId: string, nowIso?: string): boolean;
  markConsumed?(id: string, attemptId?: string, nowIso?: string): boolean;
}

export interface ResourceLockRepo {
  acquireBatch(taskId: string, sortedKeys: string[], ttlMs: number): LockAcquireResult;
  renewTaskLocks(taskId: string, ttlMs: number): number;
  releaseTaskLocks(taskId: string): number;
  listActive(): ResourceLockRecord[];
  purgeExpired(): number;
}

export type NoticeChannelStatus =
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'sent'
  | 'uncertain'
  | 'skipped'
  | 'failed'
  | 'suspended'
  | 'local';

export interface NoticeJob {
  deferred?: boolean;
  dedupeKey?: string;
  audience?: 'system' | 'private_share' | 'main_chat';
  fixedRecipient?: { channelId: string; fingerprint: string; configVersion?: number };
  item: ProactiveItem;
  channels: Record<string, NoticeChannelStatus>;
  attempts: number;
  dueAt: number;
}

export interface ProactiveRepo {
  saveNotice(job: NoticeJob, policy?: Record<string, string>): void;
  listNotices(): NoticeJob[];
  deleteNotice(id: string): void;
  getSettledNotice?(dedupeKey: string): { noticeId: string; status: string; recipient?: string; settledAt: string } | null;
  markNoticeSettled?(id: string, dedupeKey: string | undefined, status: string, recipient?: string): void;
  getSignalCursor(signalKey: string): string | undefined;
  recordSignalIfNew(signalKey: string, source: string, cursorValue?: string): boolean;
  addSalience(topicKey: string, delta: number): number;
  getTopicState(topicKey: string): ProactiveStateRecord | null;
  listTopics(): ProactiveStateRecord[];
  setWakeWhen(topicKey: string, note: string, wakeAtIso: string): void;
  listDueWakeups(nowIso: string): Array<{ topicKey: string; note: string; wakeAtIso: string }>;
  clearWakeWhen(topicKey: string, expectedWakeAt?: string): void;
}

export interface EvolutionRepo {
  create(run: EvolutionRunRecord): void;
  getById(id: string): EvolutionRunRecord | null;
  list(limit?: number): EvolutionRunRecord[];
  update(
    id: string,
    patch: Partial<Pick<EvolutionRunRecord, 'status' | 'checksPassed' | 'stableCommit' | 'verifiedCommit' | 'diffSummary'>>
  ): EvolutionRunRecord | null;
}

export interface MemoryIndexRepo {
  rebuild(
    lessons: Array<LessonUpsertInput & { hitCount: number; trials?: number; wins?: number; fails?: number; lastOutcomeAt?: string }>
  ): void;
  upsertLesson(input: LessonUpsertInput): LessonRecord;
  upsertLessonWithAutoRetire?(
    input: LessonUpsertInput,
    opts?: { maxActivePerScope?: number; retireReason?: string }
  ): { lesson: LessonRecord; retiredIds: string[] };
  getLessonById(id: string): LessonRecord | null;
  updateLessonGovernance(
    id: string,
    patch: { status: LessonStatus; trials: number; wins: number; fails: number; pinned: boolean; lastOutcomeAt?: string }
  ): LessonRecord | null;
  applyLessonFeedbackAtomic?(
    id: string,
    patch: { status: LessonStatus; trials: number; wins: number; fails: number; pinned: boolean; lastOutcomeAt?: string },
    dedupe?: { sourceTaskId: string; outcome: 'win' | 'fail' | 'neutral' }
  ): { applied: boolean; lesson: LessonRecord | null };
  listLessons(scope?: string): LessonRecord[];
  markLessonSuperseded(id: string, supersededBy: string): void;
  deleteLesson(id: string): boolean;
}

export interface UsageRepo {
  record(entry: UsageRecord): void;
  summary(): UsageSummary;
  summaryByConnection?(): Record<string, ConnectionUsageStats>;
}

export interface MaintenancePort {
  runMaintenance(): { checkpointed: boolean; vacuumed: boolean; optimized: boolean; prunedSystemTasks?: number };
  offloadArtifact(taskOrSessionId: string, filename: string, content: string): string;
  offloadArtifactBinary?(taskOrSessionId: string, filename: string, data: Uint8Array): string;
  rewriteInlineImages?(text: string, ownerId: string): string;
  readArtifact(relPath: string): string | null;
  getDbStats(): { dbSizeBytes: number; messageCount: number; taskCount: number; lessonCount: number };
}

export interface ArchivePort {
  archiveOlderThan(retentionDays: number, now?: Date): ArchiveResult;
}

export interface WorkstreamMetaRow {
  slug: string; workId?: string; title: string; status: string; autonomy: string;
  controlRevision?: number; bodyRevision?: string; waitFor?: string; waitReason?: string;
  monitor?: string; monitorIntervalSec: number; monitorNetwork: boolean; maxTurnsPerBurst: number;
  platforms: string[]; browserProfile?: string; cadence: string; artifactDir?: string;
  skillIds: string[]; keywords: string[]; updatedAt: string;
}

export interface WorkstreamRuns {
  total: number;
  goalTotal?: number;
  goalCompleted?: number;
  active: number;
  running: boolean;
  failed: number;
  recent: TaskRecord[];
  artifactPaths: string[];
}

export interface WorkstreamRepo {
  upsert(row: WorkstreamMetaRow): void;
  upsertContent?(row: WorkstreamMetaRow): void;
  updateControl?(slug: string, patch: Partial<Pick<WorkstreamMetaRow, 'status' | 'autonomy' | 'waitFor' | 'waitReason' | 'browserProfile' | 'platforms' | 'bodyRevision'>>): WorkstreamMetaRow | null;
  getBySlug(slug: string): WorkstreamMetaRow | null;
  list(): WorkstreamMetaRow[];
  findSlugByTaskId?(taskId: string): string | null;
  recentRuns(slug: string, limit: number): TaskRecord[];
  runSummary(slug: string): WorkstreamRuns;
  nextRunIndex?(slug: string): number;
  getRunSeq?(slug: string): number;
  getCircuit?(slug: string): WorkstreamCircuitRecord | null;
  delete(slug: string): boolean;
}

export type CircuitReason = 'effect_started' | 'transient' | 'failed' | 'burst';

export interface WorkstreamCircuitRecord {
  taskId: string;
  reason: CircuitReason;
  detail?: string;
  openedAt?: string;
}

export interface PendingWorkAction {
  slug: string;
  key: string;
  dueAt: number;
  priority?: number;
  payloadJson: string;
}

export interface StepSettlementCommit {
  taskId: string;
  expectedControlRevision?: number;
  settleHumanCheckTasks?: {
    slug: string;
    taskIds: string[];
    reason: string;
    releaseEventTaskIds?: string[];
  };
  recordVerifications?: Array<Omit<TaskVerificationRecord, 'updatedAt'>>;
  eventOps?: EventResolutionOp[];
  enqueue?: { action: PendingWorkAction; source: string };
  openCircuit?: { slug: string; taskId: string; reason: CircuitReason; detail?: string };
  clearCircuitSlug?: string;
  controlPatch?: {
    slug: string;
    status?: string;
    autonomy?: string;
    waitFor?: string;
    waitReason?: string;
  };
  wakeUp?: { topicKey: string; note: string; wakeAtIso: string } | { topicKey: string; clear: true };
  notices?: Array<{ job: NoticeJob; dedupeKey?: string }>;
}

export interface WorkstreamScheduleRepo {
  canApplyStep(slug: string, id: string): boolean;
  markStepApplied(id: string): void;
  enqueueAction(action: PendingWorkAction, source: string): void;
  commitStepSettlement?(input: StepSettlementCommit): boolean | 'conflict' | void;
  pendingActions(): PendingWorkAction[];
  finishAction(slug: string, key: string): void;
  cancelActions(slug?: string, source?: string): void;
  openCircuit(slug: string, taskId: string, reason: CircuitReason, detail?: string): void;
  getCircuit(slug: string): WorkstreamCircuitRecord | null;
  clearCircuit(slug: string): void;
}
export type { SchedulerControlRepo, SchedulerControlState } from './task-control-types.js';
