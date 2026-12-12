import type { TaskRecord } from './types.js';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRecord {
  id: string;
  taskId: string;
  toolName: string;
  title: string;
  rawInputJson?: string;
  status: ApprovalStatus;
  decisionReason?: string;
  createdAt: string;
  resolvedAt?: string;
}

export interface ResourceLockRecord {
  resourceKey: string;
  ownerTaskId: string;
  leaseExpiresAt: string;
  acquiredAt: string;
}

export interface LockAcquireResult {
  acquired: boolean;
  blockedBy?: { resourceKey: string; ownerTaskId: string };
}

export interface ExternalMcpConfig {
  name: string;
  transport: 'http' | 'stdio';
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  envSecrets?: Record<string, string>;
  allowedLanes: Array<'chat' | 'task'>;
  tags: string[];
  riskLevel: 'low' | 'medium' | 'high';
  lockKey?: string;
  enabled: boolean;
  headerSecrets?: Record<string, string>;
}

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  scope: string;
  filePath: string;
}

export interface SkillDocument extends SkillSummary {
  content: string;
}

export type ProactiveUrgency = 'low' | 'normal' | 'urgent';

export interface ProactiveSignalInput {
  signalKey: string;
  source: string;
  topicKey: string;
  title: string;
  detail: string;
  urgency?: ProactiveUrgency;
  salienceDelta?: number;
  cursorValue?: string;
}

export interface ProactiveWakeupInput {
  topicKey: string;
  note: string;
  wakeAtIso: string;
}

export interface ProactiveItem {
  id: string;
  topicKey: string;
  title: string;
  body: string;
  urgency: ProactiveUrgency;
  createdAt: string;
  status: 'queued' | 'delivered' | 'drafted' | 'acked' | 'ignored';
}

export interface ProactiveStateRecord {
  signalKey: string;
  source: string;
  cursorValue?: string;
  salience: number;
  wakeWhen?: string;
  updatedAt: string;
}

export interface QuietGateConfig {
  quietStartHour: number;
  quietEndHour: number;
  maxDailyNonUrgent: number;
  cooldownMs: number;
  salienceThreshold: number;
  idleReflectionMs: number;
}

export type EvolutionTier = 'L1' | 'L2' | 'L3';

export type EvolutionStatus =
  | 'pending'
  | 'verified'
  | 'waiting_approval'
  | 'applied'
  | 'rejected'
  | 'failed';

export interface EvolutionRunRecord {
  id: string;
  tier: EvolutionTier;
  branchName?: string;
  summary: string;
  checksPassed: boolean;
  status: EvolutionStatus;
  verifiedCommit?: string;
  stableCommit?: string;
  diffSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ArchiveResult {
  archivedMessages: number;
  archivedTasks: number;
  archivePaths: string[];
}

export interface UsageGcCandidate {
  scope: string;
  item: string;
  lastUsedAt: string;
  hitCount: number;
}

export interface BrowserLaunchResult {
  targetId?: string;
  launched: boolean;
  alreadyRunning: boolean;
  cdpUrl: string;
  message: string;
}

export interface LoginRequestInput {
  scopeId?: string;
  site: string;
  url: string;
  reason: string;
  secretPrefix?: string;
  waitForCompletion?: boolean;
  timeoutMs?: number;
  autoLaunch?: boolean;
}

export interface LoginRequestRecord {
  scopeId?: string;
  browserTargetId?: string;
  id: string;
  site: string;
  url: string;
  reason: string;
  secretPrefix: string;
  cdpUrl: string;
  browserReady: boolean;
  browserMessage: string;
  status: 'pending' | 'completed' | 'cancelled' | 'timed_out';
  createdAt: string;
  savedSecretKeys?: string[];
}

export interface LoginCompleteInput {
  username?: string;
  password?: string;
  cookie?: string;
  note?: string;
}

export interface LoginResolveResult {
  requestId: string;
  status: 'pending' | 'completed' | 'cancelled' | 'timed_out';
  method?: 'browser' | 'credentials';
  browserReady?: boolean;
  browserConnected?: boolean;
  savedSecretKeys?: string[];
  note?: string;
  message: string;
}

export type WorkstreamStatus = 'active' | 'paused' | 'done' | 'archived';
export type WorkstreamAutonomy = 'full' | 'draft' | 'manual';
export type WorkstreamPhase = 'ready' | 'running' | 'waiting_event' | 'waiting_user' | 'circuit_open' | 'done';

export interface WorkstreamArtifact {
  name: string;
  relPath: string;
  kind: 'doc' | 'image' | 'file';
  sizeBytes: number;
  updatedAt: string;
}

export interface WorkstreamRecord {
  slug: string;
  title: string;
  status: WorkstreamStatus;
  autonomy: WorkstreamAutonomy;
  phase: WorkstreamPhase;
  waitFor?: string;
  waitReason?: string;
  monitor?: string;
  monitorIntervalSec?: number;
  monitorNetwork?: boolean;
  maxTurnsPerBurst: number;
  platforms: string[];
  cadence: string;
  focus: string;
  progress: string[];
  nextStep: string;
  artifactDir?: string;
  skillIds: string[];
  keywords: string[];
  rawContent: string;
  updatedAt: string;
  activeRunCount: number;
  failedRunCount: number;
  totalRunCount: number;
  recentRuns: TaskRecord[];
  artifacts: WorkstreamArtifact[];
  skills: SkillSummary[];
  nextWakeup: { topicKey: string; wakeAtIso: string; note: string } | null;
  latestActivity?: WorkstreamActivityItem;
  chatMessageCount?: number;
}

export type WorkstreamActivityKind = 'monitor' | 'trigger' | 'tool' | 'task_status' | 'receipt' | 'chat';

export interface WorkstreamActivityItem {
  id: string;
  slug: string;
  kind: WorkstreamActivityKind;
  summary: string;
  detail?: string;
  taskId?: string;
  status?: 'ok' | 'running' | 'warn' | 'error';
  at: string;
}

export interface TaskTraceView {
  taskId: string;
  durationMs?: number;
  checkpoint?: { stage?: string; detail?: string; updatedAt?: string };
  traceEvents: Array<Record<string, unknown>>;
}

export interface WorkstreamDetailRecord {
  workstream: WorkstreamRecord;
  scopeId: string;
  chatMessages: Array<{ id: string; role: 'user' | 'assistant' | 'system'; content: string; artifactPath?: string; createdAt: string }>;
  scopeSummary?: string;
  scopeSummaryUpdatedAt?: string;
  activity: WorkstreamActivityItem[];
  lastMonitor?: WorkstreamActivityItem | null;
}

export interface CreateWorkstreamInput {
  title: string;
  slug?: string;
  autonomy?: WorkstreamAutonomy;
  platforms?: string[];
  cadence?: string;
  goal?: string;
  nextStep?: string;
  artifactDir?: string;
  monitor?: string;
  monitorIntervalSec?: number;
  monitorNetwork?: boolean;
  maxTurnsPerBurst?: number;
}

export interface UpdateWorkstreamInput {
  title?: string;
  status?: WorkstreamStatus;
  autonomy?: WorkstreamAutonomy;
  waitFor?: string;
  waitReason?: string;
  platforms?: string[];
  cadence?: string;
  artifactDir?: string;
  monitor?: string;
  monitorIntervalSec?: number;
  monitorNetwork?: boolean;
  maxTurnsPerBurst?: number;
  content?: string;
}
