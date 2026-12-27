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

export interface WorkstreamRuntimeDeps {
  workspaceDir: string;
  workstreams: WorkstreamService;
  activity?: WorkstreamActivityTracker;
  tasks: TaskDispatchPort;
  taskRepo?: Pick<TaskRepo, 'listActive' | 'updateStatus'> & { getById?: TaskRepo['getById'] };
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listByTask'> & { finish?: ExternalActionRepo['finish']; getById?: ExternalActionRepo['getById'] };
  verifications?: TaskVerificationRepo;
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  schedulerControl?: SchedulerControlRepo;
  readToolScript?: (relPath: string) => { content: string; sha256: string } | null;
  proactive: Pick<ProactivePort, 'recordDirectNotice'> & { kickDeliveries?: () => void };
  proactiveRepo: ProactiveRepo;
  schedule: WorkstreamScheduleRepo;
  sandbox: SandboxPort;
  email?: EmailPort;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  eventBus: EventBusPort;
  failoverModel?: (pin: ModelPin, reason: string, scopeId?: string) => ModelChoice | null;
  retryBaseMs?: number;
  halfOpenDelayMs?: number;
  defaultWakeFallbackMs?: number;
}

export interface MonitoringBridge {
  router: EventRouter;
  coordinator: MonitorCoordinator;
  tick(nowMs?: number): Promise<number>;
  reconcileOnStartup(taskRepo: Pick<TaskRepo, 'listActive'> | undefined, activeSlugs: string[]): number;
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
    onTriggerScheduled: (plan) =>
      deps.triggerStep(plan.slug, {
        source: 'wakeup',
        priority: plan.priority,
        summary: `[定时计划 ${plan.name}] 执行 ${plan.platform} 例行运营工作。`,
      }).accepted,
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
      const activeIds = new Set((taskRepo?.listActive() ?? []).map((t) => t.id));
      return router.reconcileOnStartup((id) => activeIds.has(id), activeSlugs);
    },
  };
}
