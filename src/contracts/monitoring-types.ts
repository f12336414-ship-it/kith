export type EventPriority = 0 | 1 | 2 | 3;

export type MonitorPlanKind = 'builtin_email' | 'l2_script' | 'scheduled_task';

export type MonitorPlanStatus = 'active' | 'paused' | 'error' | 'disabled';

export type EventRequiredOutcome = 'action_confirmed' | 'read_only' | 'count_check' | 'dismissed' | 'scheduled_execution' | 'trigger_execution';

export interface MonitorPlanRecord {
  id: string;
  slug: string;
  name: string;
  platform: string;
  kind: MonitorPlanKind;
  target: string;
  eventType: string;
  intervalSec: number;
  scheduleLocalTime?: string;
  scheduleTimeZone?: string;
  priority: EventPriority;
  allowNetwork: boolean;
  configJson?: string;
  status: MonitorPlanStatus;
  planRevision?: number;
  /** Stable execution generation; schedule changes/revocations rotate it, polling and pauses do not. */
  scheduleGeneration?: string;
  cursor?: string;
  consecutiveFailures: number;
  lastCheckAt?: string;
  lastSuccessAt?: string;
  lastEventAt?: string;
  lastError?: string;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertMonitorPlanInput {
  id?: string;
  slug: string;
  name: string;
  platform: string;
  kind: MonitorPlanKind;
  target: string;
  eventType: string;
  intervalSec?: number;
  /** Supply both fields to define a daily schedule; both null switches to interval. */
  scheduleLocalTime?: string | null;
  scheduleTimeZone?: string | null;
  priority?: EventPriority;
  allowNetwork?: boolean;
  configJson?: string;
  status?: MonitorPlanStatus;
  nextRunAt?: string;
}

export type EventInboxStatus =
  | 'discovered'
  | 'queued'
  | 'dispatched'
  | 'verified'
  | 'deduplicated'
  | 'failed'
  | 'needs_check';

export interface EventInboxRecord {
  id: string;
  source: string;
  sourceAccount: string;
  eventType: string;
  platform?: string;
  rawEventId: string;
  businessKey?: string;
  targetSlug?: string;
  planId?: string;
  priority: EventPriority;
  title: string;
  summary: string;
  payloadJson: string;
  status: EventInboxStatus;
  taskId?: string;
  externalActionId?: string;
  requiredOutcome?: EventRequiredOutcome;
  attemptVersion?: number;
  settlementReason?: string;
  attempts: number;
  lastError?: string;
  discoveredAt: string;
  dispatchedAt?: string;
  resolvedAt?: string;
  updatedAt: string;
}

export interface IngestEventInput {
  source: string;
  sourceAccount: string;
  eventType: string;
  platform?: string;
  rawEventId: string;
  businessKey?: string;
  targetSlug?: string;
  planId?: string;
  priority?: EventPriority;
  requiredOutcome?: EventRequiredOutcome;
  title: string;
  summary: string;
  payload?: unknown;
}

export interface EventSubscriptionRecord {
  id: string;
  source: string;
  eventType: string;
  platform?: string;
  matchPattern?: string;
  targetSlug: string;
  priority: EventPriority;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertSubscriptionInput {
  id?: string;
  source: string;
  eventType: string;
  platform?: string;
  matchPattern?: string;
  targetSlug: string;
  priority?: EventPriority;
  enabled?: boolean;
}

export type BusinessHealthStatus = 'ok' | 'processing' | 'error' | 'unconfigured' | 'paused';
export type HumanEventDecision = 'verified' | 'queued' | 'dismissed';

export interface BusinessHealthRow {
  platform: string;
  planId?: string;
  planName?: string;
  monitorConfigured: boolean;
  status: BusinessHealthStatus;
  lastCheckAt?: string;
  lastSuccessAt?: string;
  consecutiveFailures: number;
  pendingEvents: number;
  needsCheckCount?: number;
  unresolvedActionCount?: number;
  oldestPendingAt?: string;
  detail?: string;
}

export interface MonitorPollCommitInput {
  planId: string;
  expectedRevision?: number;
  expectedNextRunAt?: string;
  ok: boolean;
  checkedAt: string;
  nextRunAt: string;
  cursor?: string;
  error?: string;
  events: IngestEventInput[];
  signalCursors?: Array<{ key: string; source: string; previous?: string; next: string }>;
}

export interface EventVerificationAuditRow {
  eventId: string;
  slug?: string;
  platform?: string;
  title: string;
  status: EventInboxStatus;
  externalActionId?: string;
  classification: 'verified_with_action' | 'missing_action_link' | 'needs_check' | 'completed_execution';
  updatedAt: string;
}

export interface MonitorPlanRepo {
  upsertPlan(input: UpsertMonitorPlanInput, ownerSlug?: string): MonitorPlanRecord;
  getPlan(id: string): MonitorPlanRecord | null;
  listPlans(slug?: string): MonitorPlanRecord[];
  listDuePlans(nowIso: string): MonitorPlanRecord[];
  deletePlan(id: string, ownerSlug?: string): boolean;
  setPlanStatus(id: string, status: MonitorPlanStatus, nextRunAt?: string): MonitorPlanRecord | null;
  commitPoll(input: MonitorPollCommitInput): {
    plan: MonitorPlanRecord;
    inserted: EventInboxRecord[];
    deduplicatedCount: number;
    stale?: boolean;
  };
}

export interface EventSubscriptionRepo {
  upsertSubscription(input: UpsertSubscriptionInput, ownerSlug?: string): EventSubscriptionRecord;
  listSubscriptions(targetSlug?: string): EventSubscriptionRecord[];
  findMatchingSubscriptions(source: string, eventType: string, platform?: string): EventSubscriptionRecord[];
  deleteSubscription(id: string, ownerSlug?: string): boolean;
}

export interface EventResolutionOp {
  eventIds: string[];
  status: 'verified' | 'needs_check' | 'queued' | 'failed';
  error?: string;
  externalActionId?: string;
  expectedTaskId?: string;
  expectedAttempts?: Record<string, number>;
  settlementReason?: string;
}

export interface EventInboxRepo {
  ingest(input: IngestEventInput): { record: EventInboxRecord; deduplicated: boolean };
  listBySlug(slug: string, opts?: { status?: EventInboxStatus; limit?: number }): EventInboxRecord[];
  listPendingBySlug(slug: string): EventInboxRecord[];
  listDispatchedByTask(taskId: string): EventInboxRecord[];
  listByTask(taskId: string): EventInboxRecord[];
  countPendingByPlatform(slug: string): Array<{ platform: string; count: number; oldestAt: string }>;
  markDispatched(eventIds: string[], taskId: string): void;
  resolveByIds(
    eventIds: string[],
    status: 'verified' | 'needs_check' | 'queued' | 'failed',
    error?: string,
    externalActionId?: string,
    expected?: { taskId?: string; attempts?: Record<string, number>; settlementReason?: string }
  ): number;
  resolveByTask(taskId: string, status: 'verified' | 'needs_check' | 'queued' | 'failed', error?: string, externalActionId?: string, settlementReason?: string): number;
  recoverOrphanedDispatched(isTaskActive: (taskId: string) => boolean): number;
  supersedeStaleCountEvents?(): number;
  auditEvents?(slug?: string): EventVerificationAuditRow[];
  resolveHumanCheck?(slug: string, eventId: string, decision: HumanEventDecision, note?: string): EventInboxRecord | null;
}
