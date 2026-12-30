import type { ModelChoice, ModelPin } from '../../contracts/model-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { EmailPort } from '../../contracts/email-types.js';
import type {
  EventInboxRepo, EventSubscriptionRepo, ExternalActionRepo, MessageRepo, MonitorPlanRepo,
  PendingWorkAction, ProactivePort, ProactiveRepo, SandboxPort, SchedulerControlRepo, TaskDispatchPort, TaskRepo, TaskVerificationRepo, WorkstreamMetaRow, WorkstreamScheduleRepo,
} from '../../contracts/ports.js';
import type { WorkstreamActivityTracker } from './workstream-activity.js';
import type { WorkstreamService } from './workstream-service.js';
import { EventRouter } from './event-router.js';
import { MonitorCoordinator } from './monitor-coordinator.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';
import type { TaskLifecycleService } from '../tasks/task-lifecycle-service.js';

export interface WorkstreamRuntimeDeps {
  workspaceDir: string;
  workstreams: WorkstreamService;
  activity?: WorkstreamActivityTracker;
  tasks: TaskDispatchPort;
  taskRepo?: Pick<TaskRepo, 'listActive'> & Partial<TaskRepo>;
  taskLifecycle?: TaskLifecycleService;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listByTask'> & { finish?: ExternalActionRepo['finish']; getById?: ExternalActionRepo['getById'] };
  verifications?: TaskVerificationRepo;
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  schedulerControl?: SchedulerControlRepo;
  readToolScript?: (relPath: string) => { content: string; sha256: string } | null;
  proactive: Pick<ProactivePort, 'recordDirectNotice'> & { kickDeliveries?: () => void; checkTransitionWindow?: () => Promise<unknown> };
  proactiveRepo: ProactiveRepo;
  schedule: WorkstreamScheduleRepo;
  sandbox: SandboxPort;
  email?: EmailPort;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  eventBus: EventBusPort;
  failoverModel?: (pin: ModelPin, reason: string, scopeId?: string) => ModelChoice | null;
  retryBaseMs?: number;
  halfOpenDelayMs?: number;
}

export interface MonitoringBridge {
  router: EventRouter;
  coordinator: MonitorCoordinator;
  tick(nowMs?: number): Promise<number>;
  reconcileOnStartup(taskRepo: (Pick<TaskRepo, 'listActive'> & Partial<Pick<TaskRepo,'listPendingDeliveries'>>) | undefined, activeSlugs: string[]): number;
}

export function createMonitoringBridge(deps: {
  workspaceDir: string;
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listByTask'>;
  listPendingActions?: () => PendingWorkAction[];
  sandbox: SandboxPort;
  proactiveRepo: ProactiveRepo;
  email?: EmailPort;
  readToolScript?: (relPath: string) => { content: string; sha256: string } | null;
  isStopped?: () => boolean;
  listWorkstreams: () => WorkstreamMetaRow[];
  enqueueWork: (slug: string, key: string, opts: WorkstreamTriggerOptions, dueAt?: number) => void;
  triggerStep: (slug: string, opts: WorkstreamTriggerOptions) => { accepted: boolean };
  onDirectNotify: (slug: string, title: string, body: string, dedupeKey?: string) => void;
  onMonitorTick?: (slug: string, info: { script: string; ok: boolean; triggered: boolean; summary: string; durationMs: number; at: string }) => void;
}): MonitoringBridge {
  const router = new EventRouter({
    events: deps.events,
    subscriptions: deps.subscriptions,
    monitors:deps.monitors,
    actionRepo: deps.actionRepo,
    listPendingActions: deps.listPendingActions,
    enqueueWork: deps.enqueueWork,
    notifyUser: (slug, title, body) => deps.onDirectNotify(slug, title, body),
  });

  const coordinator = new MonitorCoordinator({
    workspaceDir: deps.workspaceDir,
    monitors: deps.monitors,
    subscriptions: deps.subscriptions,
    events: deps.events,
    actionRepo: deps.actionRepo,
    router,
    sandbox: deps.sandbox,
    proactiveRepo: deps.proactiveRepo,
    email: deps.email,
    readToolScript: deps.readToolScript,
    isStopped: deps.isStopped,
    listWorkstreams: deps.listWorkstreams,
    onWakeMailWorker: (slug, summary, data) =>
      deps.triggerStep(slug, { source: 'monitor', priority: 1, summary, data }).accepted,
    onDirectNotify: deps.onDirectNotify,
    onMonitorTick: deps.onMonitorTick,
  });

  return {
    router,
    coordinator,
    tick: (nowMs) => coordinator.tick(nowMs),
    reconcileOnStartup(taskRepo, activeSlugs) {
      const activeIds = new Set([...(taskRepo?.listActive()??[]).map(t=>t.id),...(taskRepo?.listPendingDeliveries?.()??[]).map(r=>r.receipt.taskId)]);
      return router.reconcileOnStartup((id) => activeIds.has(id), activeSlugs);
    },
  };
}
