import type { MemoryDelegationLineage } from './memory-delegation-types.js';
import type { MemorySensitivity } from './memory-lineage-types.js';
import type { ModelPin } from './model-types.js';
import type { TaskCapabilityCeiling, TaskTrustedOrigin } from './task-control-types.js';
export type ChatRole = 'user' | 'assistant' | 'system';

export type EffortTier = 'low' | 'medium' | 'high';

export interface ChatMessage {
  id: string;
  sessionId: string;
  scopeId?: string;
  role: ChatRole;
  content: string;
  artifactPath?: string;
  turnId?: string;
  sensitivity?: MemorySensitivity;
  memoryLineage?: MemoryDelegationLineage;
  createdAt: string;
}

export type TaskQueueProfile = 'fast' | 'workspace' | 'heavy';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'needs_human_check'
  | 'done'
  | 'failed'
  | 'cancelled';

export type TaskHumanCheckReason =
  | 'approval_interrupted'
  | 'crash_interrupted'
  | 'model_review'
  | 'receipt_unavailable';

export interface PlatformStep {
  platform: string;
  status: 'running' | 'done' | 'failed' | 'blocked';
  detail: string;
}

/** Host-parsed worker observation, not a verified business outcome or plan instruction. */
export type TaskExecutionReport =
  | { status: 'completed' | 'incomplete'; summary: string }
  | { status: 'blocked'; summary: string; blocker: string };

export interface TaskReceipt {
  reportedOutcome?: TaskExecutionReport;
  execution?: ModelPin;
  platformIssues?: PlatformStep[];
  scopeId?: string;
  attemptId?: string;
  taskId: string;
  status: TaskStatus;
  summary: string;
  artifactPath?: string;
  changedFiles?: string[];
  finishedAt: string;
}

export interface TaskRecord {
  scopeId?: string;
  workerAssignment?: import('./worker-types.js').WorkerAssignment;
  id: string;
  kind: string;
  title: string;
  queueProfile: TaskQueueProfile;
  status: TaskStatus;
  stateVersion?: number;
  activeAttemptId?: string;
  attemptSeq?: number;
  humanCheckReason?: TaskHumanCheckReason;
  idempotencyKey: string;
  sideEffect: boolean;
  effectStarted?: boolean;
  payloadJson: string;
  resourceKeys?: string[];
  checkpointJson?: string;
  deliveryStatus?: 'pending' | 'delivered';
  receipt?: TaskReceipt;
  originKind?: TaskTrustedOrigin;
  originMessageId?: string;
  parentTaskId?: string;
  stopGeneration?: number;
  capabilityCeiling?: TaskCapabilityCeiling;
  memoryLineage?: MemoryDelegationLineage;
  executionLineage?: MemoryDelegationLineage;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchTaskInput {
  scopeId?: string;
  originScopeId?: string;
  kind: string;
  title: string;
  queueProfile?: TaskQueueProfile;
  payload: Record<string, unknown>;
  sideEffect?: boolean;
  idempotencyKey?: string;
  forceRerun?: boolean;
  resourceKeys?: string[];
  skillIds?: string[];
  project?: string;
  cwd?: string;
  sandboxCommand?: string;
  allowNetwork?: boolean;
}

export interface DispatchTaskResult {
  task: TaskRecord;
  deduplicated: boolean;
}

export interface MemorySearchHit {
  path: string;
  title: string;
  snippet: string;
  rank: number;
}

export type LessonKind = 'invariant' | 'playbook' | 'antipattern';

export type LessonStatus = 'trial' | 'verified' | 'retired';

export interface LessonRecord {
  id: string;
  scope: string;
  kind: LessonKind;
  status: LessonStatus;
  niche: string;
  avoidWhen?: string;
  summary: string;
  detail: string;
  sourceTaskId?: string;
  hitCount: number;
  trials: number;
  wins: number;
  fails: number;
  pinned: boolean;
  lastOutcomeAt?: string;
  supersededBy?: string;
  version?: number;
  createdAt: string;
  updatedAt: string;
}

export interface LessonUpsertInput {
  scope: string;
  summary: string;
  detail: string;
  sourceTaskId?: string;
  kind?: LessonKind;
  status?: LessonStatus;
  niche?: string;
  avoidWhen?: string;
  pinned?: boolean;
  replaceLessonId?: string;
}

export interface LessonFeedbackInput {
  lessonId: string;
  outcome?: 'win' | 'fail' | 'neutral';
  status?: LessonStatus;
  pinned?: boolean;
  note?: string;
  sourceTaskId?: string;
  byHuman?: boolean;
}

export interface MemorySaveToolInput {
  target: 'core' | 'inbox' | 'lesson' | 'project';
  content: string;
  scope?: string;
  summary?: string;
  reason?: string;
  projectName?: string;
  kind?: LessonKind;
  niche?: string;
  avoidWhen?: string;
  replaceLessonId?: string;
}

export type BillingMode = 'api_token' | 'acp_subscription';

export interface UsageRecord {
  id: string;
  lane: 'chat' | 'task' | 'proactive';
  taskId?: string;
  connectionId?: string;
  engine: string;
  model?: string;
  billingMode: BillingMode;
  inputTokens: number;
  outputTokens: number;
  turns: number;
  toolCalls: number;
  durationMs: number;
  costUsd: number;
  createdAt: string;
}

export interface UsageDailyPoint {
  day: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  durationMs: number;
}

export interface UsageBreakdownItem {
  key: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  durationMs: number;
}

export interface UsageSummary {
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  apiInputTokens: number;
  apiOutputTokens: number;
  subscriptionInputTokens: number;
  subscriptionOutputTokens: number;
  totalTurns: number;
  totalToolCalls: number;
  totalDurationMs: number;
  totalCostUsd: number;
  daily: UsageDailyPoint[];
  byLane: UsageBreakdownItem[];
  byModel: UsageBreakdownItem[];
}

export interface PermissionOptionInfo {
  optionId: string;
  kind: string;
  name: string;
}

export interface PermissionRequest {
  toolCallId?: string;
  sessionId: string;
  toolName: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  options: PermissionOptionInfo[];
}

export type PermissionDecision =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled'; reason: string };

export type AcpMcpServerConfig =
  | { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> }
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };

export interface ContextSlotConfig {
  identityTokens: number;
  coreMemoryTokens: number;
  dynamicScopeTokens: number;
  maxSessionTurns: number;
  maxSessionChars: number;
  recentTailChars?: number;
  compactTriggerChars?: number;
  singleMsgFoldChars?: number;
}

export interface CapabilityDescriptor {
  id: string;
  lane: 'chat' | 'task';
  summary: string;
}

export interface ChatAttachmentInput {
  name: string;
  mimeType: string;
  dataBase64: string;
  savedRelPath?: string;
}
