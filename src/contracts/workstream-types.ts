import type { ExternalActionRecord } from './external-action-types.js';
import type { TaskRecord } from './types.js';
import type { SkillSummary } from './runtime-types.js';
import type {
  BusinessHealthRow,
  EventInboxRecord,
  EventSubscriptionRecord,
  MonitorPlanRecord,
} from './monitoring-types.js';

export type WorkstreamStatus = 'active' | 'paused' | 'done' | 'archived';
export type WorkstreamAutonomy = 'full' | 'draft' | 'manual';
export type WorkstreamPhase = 'ready' | 'running' | 'waiting_event' | 'waiting_user' | 'circuit_open' | 'done';
export type WorkstreamMood = 'working' | 'attention' | 'slacking' | 'sick';
export type WorkstreamBlockerKind = 'login' | 'user' | 'capability' | 'signal' | 'time_unregistered';
export type WorkstreamRecoveryOwner =
  | 'none'
  | 'task_lane'
  | 'approval_gate'
  | 'verification'
  | 'circuit_breaker'
  | 'login_manager'
  | 'user'
  | 'evolution'
  | 'signal_watcher'
  | 'scheduler';

export interface WorkstreamBlocker {
  kind: WorkstreamBlockerKind;
  code: string;
  reason?: string;
  recoveryOwner: 'login_manager' | 'user' | 'evolution' | 'signal_watcher' | 'scheduler';
}

export interface WorkstreamCircuitView {
  taskId: string;
  reason: 'effect_started' | 'transient' | 'failed' | 'burst';
  detail?: string;
  openedAt?: string;
}

export interface WorkstreamRuntimeState {
  control: { status: WorkstreamStatus; autonomy: WorkstreamAutonomy };
  blocker: WorkstreamBlocker | null;
  circuit: WorkstreamCircuitView | null;
  activeTasks: {
    total: number;
    running: number;
    queued: number;
    waitingApproval: number;
    needsHumanCheck: number;
  };
  unverifiedActionCount: number;
  hasScheduledWakeup: boolean;
  hasRecurringMonitor: boolean;
  phase: WorkstreamPhase;
  recoveryOwner: WorkstreamRecoveryOwner;
}

export interface WorkstreamArtifact {
  name: string;
  relPath: string;
  kind: 'doc' | 'image' | 'video' | 'file';
  sizeBytes: number;
  updatedAt: string;
}

export interface WorkstreamPlatformHealth {
  platform: string;
  status: 'ok' | 'running' | 'warn' | 'error' | 'idle';
  detail?: string;
  updatedAt?: string;
  taskId?: string;
  uncertainActionId?: string;
}

export type WorkstreamFixActionKind =
  | 'set_wakeup'
  | 'clear_wait'
  | 'open_login'
  | 'open_live_browser'
  | 'open_monitoring'
  | 'retry_now'
  | 'ask_fix'
  | 'open_approvals'
  | 'open_trace';

export interface WorkstreamFixAction {
  kind: WorkstreamFixActionKind;
  label: string;
  primary?: boolean;
  platform?: string;
  taskId?: string;
  prompt?: string;
}

export interface WorkstreamDiagnosis {
  code:
    | 'missing_timer'
    | 'login_required'
    | 'circuit_open'
    | 'platform_issue'
    | 'uncertain_action'
    | 'approval_pending'
    | 'human_check'
    | 'task_failed';
  severity: 'warn' | 'error';
  title: string;
  cause: string;
  guide: string;
  platforms?: string[];
  recoverySummary?: string;
  actions: WorkstreamFixAction[];
}

export interface WorkstreamRecord {
  revision: string;
  slug: string;
  title: string;
  status: WorkstreamStatus;
  autonomy: WorkstreamAutonomy;
  phase: WorkstreamPhase;
  waitFor?: string;
  waitReason?: string;
  blocker?: WorkstreamBlocker | null;
  circuit?: WorkstreamCircuitView | null;
  runtimeState?: WorkstreamRuntimeState;
  legacyWakeAtWarning?: boolean;
  monitor?: string;
  monitorIntervalSec?: number;
  monitorNetwork?: boolean;
  maxTurnsPerBurst: number;
  platforms: string[];
  browserProfile?: string;
  cadence: string;
  focus: string;
  progress: string[];
  nextStep: string;
  artifactDir?: string;
  skillIds: string[];
  keywords: string[];
  controlRevision?: number;
  bodyRevision?: string;
  frontmatterDiff?: Record<string, { sql: string; file: string }>;
  projectionPending?: boolean;
  rawContent: string;
  updatedAt: string;
  activeRunCount: number;
  failedRunCount: number;
  totalRunCount: number;
  goalRunCount?: number;
  goalReceiptCount?: number;
  recentRuns: TaskRecord[];
  artifacts: WorkstreamArtifact[];
  skills: SkillSummary[];
  nextWakeup: { topicKey: string; wakeAtIso: string; note: string } | null;
  latestActivity?: WorkstreamActivityItem;
  chatMessageCount?: number;
  platformHealth?: WorkstreamPlatformHealth[];
  businessHealth?: BusinessHealthRow[];
  diagnosis?: WorkstreamDiagnosis | null;
  mood?: WorkstreamMood;
  statusLabel?: string;
}

export type WorkstreamActivityKind = 'monitor' | 'trigger' | 'tool' | 'task_status' | 'receipt' | 'chat' | 'recovery';

export interface WorkstreamActivityItem {
  id: string;
  slug: string;
  kind: WorkstreamActivityKind;
  summary: string;
  detail?: string;
  taskId?: string;
  platform?: string;
  status?: 'ok' | 'running' | 'warn' | 'error';
  at: string;
}

export interface WorkstreamDetailRecord {
  workstream: WorkstreamRecord;
  scopeId: string;
  chatMessages: Array<{ id: string; role: 'user' | 'assistant' | 'system'; content: string; artifactPath?: string; createdAt: string }>;
  scopeSummary?: string;
  scopeSummaryUpdatedAt?: string;
  activity: WorkstreamActivityItem[];
  lastMonitor?: WorkstreamActivityItem | null;
  monitorPlans?: MonitorPlanRecord[];
  subscriptions?: EventSubscriptionRecord[];
  pendingEvents?: EventInboxRecord[];
  unverifiedActions?: ExternalActionRecord[];
}

interface WorkstreamSettings {
  wakeAt?: string | null;
  autonomy?: WorkstreamAutonomy;
  platforms?: string[];
  browserProfile?: string;
  cadence?: string;
  artifactDir?: string;
  monitor?: string;
  monitorIntervalSec?: number;
  monitorNetwork?: boolean;
  maxTurnsPerBurst?: number;
}

export interface CreateWorkstreamInput extends WorkstreamSettings {
  title: string;
  slug?: string;
  goal?: string;
  nextStep?: string;
}

export interface UpdateWorkstreamInput extends WorkstreamSettings {
  revision?: string;
  title?: string;
  status?: WorkstreamStatus;
  waitFor?: string;
  waitReason?: string;
  content?: string;
}

export interface ReconcileAuthContext {
  rootTaskId?: string;
  initiatedBy: 'user' | 'startup' | 'login' | 'system';
  initiatedControlRevision: number;
  initiatedWaitFor?: string;
  initiatedStopGeneration: number;
}

/** Coordinator-issued immutable execution fragment, not a worker-authored plan. */
export interface WorkstreamExecutionSlice {
  goalId: string;
  planBodyRevision?: string;
  objective: string;
  acceptanceCriteria: string[];
}
