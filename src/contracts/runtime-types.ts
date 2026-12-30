export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';
export interface ApprovalRecord {
  id: string;
  taskId: string;
  attemptId?: string;
  toolName: string;
  title: string;
  rawInputJson?: string;
  actionDigest?: string;
  rule?: string;
  targetKey?: string;
  explanationJson?: string;
  expiresAt?: string;
  consumedAt?: string;
  consumedAttemptId?: string;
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

export function desktopTag(server: ExternalMcpConfig): string | undefined {
  if (server.name.toLowerCase() === 'freefall') return 'desktop:freefall';
  return server.tags.find(tag => tag.startsWith('desktop:')) ??
    (server.tags.includes('desktop') ? 'desktop:' + server.name : undefined);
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
  useHostHome?: boolean;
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
  status: 'queued' | 'delivered' | 'local' | 'uncertain' | 'drafted' | 'acked' | 'ignored';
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
  taskId?: string;
  skipIfLoggedIn?: boolean;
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

export interface TaskTraceView {
  taskId: string;
  durationMs?: number;
  checkpoint?: { stage?: string; detail?: string; updatedAt?: string };
  traceEvents: Array<Record<string, unknown>>;
}
