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
