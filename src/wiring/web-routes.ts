import { createTaskTimelineRoutes } from '../adapters/channels/web-routes-task-timeline.js';
import { buildTaskTimeline } from '../runtime/tasks/task-timeline.js';
import type { WebRouteModule } from '../adapters/channels/web-http.js';
import { CdpLiveView } from '../adapters/browser/cdp-live-view.js';
import type { BrowserSessionCoordinator } from '../adapters/browser/browser-session-coordinator.js';
import type { LocalBrowserLauncher } from '../adapters/browser/local-browser-launcher.js';
import { probeBrowserSiteSessions } from '../adapters/browser/site-session-probe.js';
import type { ExternalMcpManager } from '../adapters/capabilities/mcp-manager.js';
import type { LocalToolsInspector } from '../adapters/capabilities/local-tools-inspector.js';
import type { SkillLoader } from '../adapters/capabilities/skill-loader.js';
import type { createImChannels } from '../adapters/channels/im-channels.js';
import { bindImChannelRoutes } from '../adapters/channels/im-routes.js';
import { createAuthSettingsRoutes } from '../adapters/channels/web-routes-auth-settings.js';
import { createBrowserRoutes } from '../adapters/channels/web-routes-browser.js';
import { createChatTaskRoutes } from '../adapters/channels/web-routes-chat-tasks.js';
import { createDiscoveryRoutes } from '../adapters/channels/web-routes-discovery.js';
import { createMailMandateRoutes } from '../adapters/channels/web-routes-mail-mandates.js';
import { createCsdnMandateRoutes } from '../adapters/channels/web-routes-csdn-mandates.js';
import { createEmailRoutes } from '../adapters/channels/web-routes-emails.js';
import { createKnowledgeRoutes } from '../adapters/channels/web-routes-knowledge.js';
import { createLocalConstraintRoutes } from '../adapters/channels/web-routes-local-constraints.js';
import { createMemoryServiceRoutes } from '../adapters/channels/web-routes-memory-service.js';
import { createModelRoutes } from '../adapters/channels/web-routes-models.js';
import { createMissionRoutes } from '../adapters/channels/web-routes-missions.js';
import { createMonitoringRoutes } from '../adapters/channels/web-routes-monitoring.js';
import { createOpsRoutes } from '../adapters/channels/web-routes-ops.js';
import { EmailAccounts } from '../adapters/config/email-accounts.js';
import type { SettingsStore } from '../adapters/config/settings-store.js';
import type { EmailService } from '../adapters/email/email-service.js';
import type { LangfuseObserver } from '../adapters/observability/langfuse-observer.js';
import type { LangfuseUiAuth } from '../adapters/observability/langfuse-ui-auth.js';
import type { SecretsStore } from '../adapters/secrets/secrets-store.js';
import type { createSqliteStorage } from '../adapters/storage/sqlite-database.js';
import type { WorkspaceBackup } from '../adapters/storage/workspace-backup.js';
import type { BillingService } from '../domain/billing/billing-service.js';
import type { EvolutionService } from '../domain/evolution/evolution-service.js';
import type { MemoryService } from '../domain/memory/memory-service.js';
import type { AuthService } from '../runtime/auth-service.js';
import type { ChatLane } from '../runtime/sessions/chat-lane.js';
import type { DiscoveryService } from '../runtime/discovery-service.js';
import type { MissionOrchestrator } from '../runtime/tasks/mission-orchestrator.js';
import type { MissionPromotionService } from '../runtime/tasks/mission-promotion.js';
import type { DoctorService } from '../runtime/doctor.js';
import type { LoginPromptManager } from '../runtime/sessions/login-prompt-manager.js';
import type { ModelService } from '../runtime/model-service.js';
import { createWorkerRoutes } from '../adapters/channels/web-routes-workers.js';
import { createGoalRoutes } from '../adapters/channels/web-routes-goals.js';
import { buildGoalOverview } from '../runtime/workstreams/goal-overview.js';
import { createGoalPermissionRoutes } from '../adapters/channels/web-routes-goal-permissions.js';
import type { ProactiveEngine } from '../runtime/proactive.js';
import type { ResourceLockManager } from '../runtime/tasks/resource-lock.js';
import { updateRuntimeSettings } from '../runtime/settings.js';
import type { TaskApprovalGate } from '../runtime/permissions/task-approval-gate.js';
import type { TaskLaneManager } from '../runtime/tasks/task-lane.js';
import type { TaskStoreService } from '../runtime/tasks/task-store-service.js';
import type { WorkstreamActivityTracker } from '../runtime/workstreams/workstream-activity.js';
import type { WorkstreamRuntime } from '../runtime/workstreams/workstream-runtime.js';
import type { WorkstreamService } from '../runtime/workstreams/workstream-service.js';
import { redactSecrets } from '../kernel/dlp.js';
import type { ExternalActionGuard } from '../runtime/tasks/external-action-guard.js';
import { mapRecallToSearchHits } from '../runtime/memory/memory-tool-handlers.js';
import type { MemoryServiceWiring } from './memory-wiring.js';

export interface WebRouteWiringDeps {
  routes: WebRouteModule[];
  storage: ReturnType<typeof createSqliteStorage>;
  settings: SettingsStore;
  secrets: SecretsStore;
  memory: MemoryService;
  skillLoader: SkillLoader;
  localTools: LocalToolsInspector;
  externalMcps: ExternalMcpManager;
  billing: BillingService;
  evolution: EvolutionService;
  proactive: ProactiveEngine;
  doctor: DoctorService;
  backup: WorkspaceBackup;
  observability: LangfuseObserver;
  observabilityUi: LangfuseUiAuth;
  authService: AuthService;
  models: ModelService;
  discovery: DiscoveryService;
  missions: MissionOrchestrator;
  missionPromotion: MissionPromotionService;
  chatLane: ChatLane;
  taskLane: TaskLaneManager;
  tasks: TaskStoreService;
  actionGuard?: Pick<ExternalActionGuard, 'reconcileByUser'>;
  approvalGate: TaskApprovalGate;
  locks: ResourceLockManager;
  workstreams: WorkstreamService;
  workstreamActivity: WorkstreamActivityTracker;
  workstreamRuntime: WorkstreamRuntime;
  loginPrompts: LoginPromptManager;
  emailService: EmailService;
  browserCoordinator: BrowserSessionCoordinator;
  browserLauncher: LocalBrowserLauncher;
  forScope: (scope: string) => LocalBrowserLauncher;
  signalWatcher: Parameters<typeof updateRuntimeSettings>[1]['signalWatcher'];
  qqBotChannel: ReturnType<typeof createImChannels>['qqBotChannel'];
  qqQrBind: ReturnType<typeof createImChannels>['qqQrBind'];
  weixinChannel: ReturnType<typeof createImChannels>['weixinChannel'];
  memoryService?: MemoryServiceWiring;
  getPermissionAudit?: () => unknown;
  syncWorkstreams?: () => Promise<unknown>;
}

/** Register all Web UI and IM channel HTTP routes onto the shared route table. */
export function registerWebRoutes(d: WebRouteWiringDeps): void {
  const counts = () => {
    const active = d.storage.tasks.listProgressTasks();
    return {
      finishingCount: active.filter((t) => t.status === 'running').length,
      needsCheckCount: active.filter((t) => t.status === 'needs_human_check').length,
      queuedCount: active.filter((t) => t.status === 'queued').length,
    };
  };
  const getStatus = () => ({ ...d.chatLane.getStatus(), activeLocks: d.locks.listActive() });

  d.routes.push(
    createChatTaskRoutes({
      chat: d.chatLane, loginPrompts: d.loginPrompts,
      tasks: {
        listProgressTasks: () => d.storage.tasks.listProgressTasks(),
        listTasks: (l) => d.tasks.listTasks(l),
        dispatchTask: (i, once, trusted) => d.tasks.dispatchTask(i, once, trusted ?? { origin: 'user_web' }),
        cancelTask: (id) => d.taskLane.cancelTask(id),
        getTaskTrace: (id) => { const t = d.tasks.inspectTask(id); return t ? d.workstreamActivity.readTaskTrace(t) : null; },
      },
      approvals: { listPending: () => d.approvalGate.listPending(), resolve: async (...args) => d.approvalGate.resolve(...args) },
      getSchedulerStatus: () => ({ ...d.storage.schedulerControl.getControlState(), ...counts() }),
      resumeScheduler: () => ({ ...d.taskLane.resumeAll(), ...counts(), finishingCount: 0 }),
      emergencyStopAll: async () => {
        const [cancelledTasks, chat] = await Promise.all([d.taskLane.emergencyStopAll(), d.chatLane.stopActive()]);
        return {
          stoppedChat: chat.stopped, cancelledTasks,
          stopGeneration: d.storage.schedulerControl.getControlState().stopGeneration,
          ...counts(), finishingCount: d.taskLane.activeRunCount(), state: 'stopped' as const,
        };
      },
    }),
    createKnowledgeRoutes({
      isMemoryServiceEnabled: () => Boolean(d.memoryService?.enabled),
      memory: {
        readCore: () => d.memory.readCore(),
        writeCore: (content, reason) => d.memory.writeCore(content, reason),
        isCoreMemoryRetired: () => d.memory.isCoreMemoryRetired(),
        readInbox: () => d.memory.readInbox(),
        listProjects: () => d.memory.listProjects(),
        search: async (query, limit = 10) => {
          const trimmed = query.trim();
          const local = d.memory.search(trimmed, limit);
          if (!trimmed || !d.memoryService?.enabled || !d.memoryService.client) return local;
          const recalled = await d.memoryService.client.recall({ query: trimmed, limit }, { role: 'supervisor' });
          return { memories: mapRecallToSearchHits(recalled, limit), lessons: local.lessons };
        },
        listLessons: (scope) => d.memory.listLessons(scope),
        recordLessonFeedback: (input) => d.memory.recordLessonFeedback(input),
        deleteLesson: (id) => d.memory.deleteLesson(id),
        forget: (topic) => d.memory.forget(topic),
        listHistory: (limit) => d.memory.listHistory(limit),
        getDiff: (hash) => d.memory.getDiff(hash),
        revertCommit: (hash) => d.memory.revertCommit(hash),
      },
      skills: d.skillLoader, artifacts: d.storage.artifacts,
      workstreams: {
        listWorkstreams: () => d.workstreams.listWorkstreams(),
        getWorkstreamDetail: (slug) => d.workstreams.getWorkstreamDetail(slug),
        createWorkstream: (i) => d.workstreams.createWorkstream(i),
        updateWorkstream: (slug, patch) => d.workstreamRuntime.updateAndResume(slug, patch),
        triggerWorkstream: (slug, note, autonomyLimit) => d.workstreamRuntime.triggerStep(slug, { source: 'user', actor: 'user', summary: note ?? '', autonomyLimit }),
        ingestWorkstreamEvent: (slug, input) => d.workstreamRuntime.ingestEvent(slug, input),
      },
    }),
    createOpsRoutes({
      proactive: d.proactive, evolution: d.evolution, billing: d.billing, getStatus,
      maintenance: d.storage.maintenance, archive: d.storage.archive, doctor: d.doctor,
      backup: d.backup, observability: d.observability, observabilityUi: d.observabilityUi,
    }),
    createModelRoutes(d.models),
    createMissionRoutes({
      listMissions: (l) => d.missions.listMissions(l),
      getMissionDetail: (id) => d.missions.getMissionDetail(id),
      cancelMission: (id, r) => d.missions.cancelMission(id, r),
      retryNode: (mid, nid) => d.missions.retryNode(mid, nid), reviewNode: (mid, nid) => d.missions.reviewNode(mid, nid),
      listTempRoleCandidates: () => d.missionPromotion.listTempRoleCandidates(),
      promoteTempRole: (i) => d.missionPromotion.promoteTempRole(i),
    }),
    createMonitoringRoutes({
      monitors: d.storage.monitors, subscriptions: d.storage.subscriptions, events: d.storage.events,
      actions: d.storage.actions, tasks: d.storage.tasks,
      getDetail: (s) => d.workstreams.getWorkstreamDetail(s), runPlanNow: (id) => d.workstreamRuntime.runMonitorPlanNow(id),
      confirmVerification: (s, input) => {
        const res = d.workstreamRuntime.confirmVerification(s, input);
        if (res.ok && res.settled) d.taskLane.kick();
        return res;
      },
      reconcileMainAction: (input, owner) => {
        if (d.actionGuard) return d.actionGuard.reconcileByUser(input, owner);
        const action = d.storage.actions.finish(
          { ...input, note: input.note ? redactSecrets(input.note).slice(0, 500) : undefined },
          owner,
          'uncertain',
          'user_reconcile',
        );
        return { updated: Boolean(action), action };
      },
      onEventRequeued: (s) => d.workstreamRuntime.flushEvents(s),
      onPlanChanged:s=>{d.taskLane.kick();d.workstreamRuntime.flushEvents(s);},
    }),
    createDiscoveryRoutes({
      getSettings: () => d.discovery.getSettings(),
      updateSettings: (patch) => d.settings.update({ discovery: { ...d.discovery.getSettings(), ...patch } }).discovery!,
      listDiscoveries: (q) => d.discovery.listDiscoveries(q), getDiscovery: (id) => d.discovery.getDiscovery(id),
      listCursors: () => d.discovery.listCursors(), listShareTargets: () => d.discovery.listShareTargets(),
      collectDueSources: (n, k) => d.discovery.collectDueSources(n, k),
      deliverSelectedShares: (n) => d.discovery.deliverSelectedShares(n),
      applyFeedback: (i) => d.discovery.recordFeedback({ ...i, scope: 'user' }),
      handoffToCreation: (i) => d.discovery.handoffToCreation({ ...i, triggeredBy: 'user' }),
      reviewCreationDelivery: (i) => d.discovery.reviewCreationDelivery(i),
    }),
    createAuthSettingsRoutes({
      settings: d.settings, auth: d.authService, externalMcps: d.externalMcps, localTools: d.localTools,
      updateSettings: (patch) => updateRuntimeSettings(patch, { settings: d.settings, chatLane: d.chatLane, signalWatcher: d.signalWatcher, qqBotChannel: d.qqBotChannel, weixinChannel: d.weixinChannel }),
      verifyBrowserSites: async (ensure) => {
        const r = await probeBrowserSiteSessions({ launcher: d.browserLauncher, settings: d.settings, secrets: d.secrets, ensureBrowser: ensure });
        d.loginPrompts.syncVerifiedSites(r.items);
        return r;
      },
      onMcpsSaved: () => { void d.chatLane.resetSession('mcp updated').then(() => d.chatLane.warmUp()); },
    }),
    createWorkerRoutes({workers:d.storage.workers, connections:()=>d.settings.get().models.connections,
      activeTaskIds:()=>d.taskLane.activeTaskIds(), schedulerStopped:()=>d.taskLane.isStopped(), onChanged:()=>d.taskLane.kick()}),
    createTaskTimelineRoutes(id=>{
      const source=d.storage.taskTimeline.read(id);
      if(!source)return null;
      const live=d.taskLane.activeTaskIds().has(id);
      return buildTaskTimeline(source,{live,waitingReason:d.taskLane.workerWaitReason(id),
        trace:d.workstreamActivity.readTaskTrace(source.task,!live),verifyArtifact:(rel,owner)=>d.storage.artifacts.verifyOwnedArtifact?.(rel,owner)===true});
    }),
    createGoalRoutes(() => buildGoalOverview(d.workstreams.listWorkstreams(),
      [...new Map([...d.missions.listMissions(100), ...d.storage.missions.listActiveMissions()].map(m=>[m.id,m])).values()].flatMap(m => d.missions.getMissionDetail(m.id) ?? []),
      {task:id=>d.storage.tasks.getById(id), waitingReason:id=>d.taskLane.workerWaitReason(id),
        monitorPlans:slug=>d.storage.monitors.listPlans(slug), subscriptions:slug=>d.storage.subscriptions.listSubscriptions(slug)})),
    createGoalPermissionRoutes({ localConstraints:d.storage.localConstraints, journal:d.storage.journal }),
    createMailMandateRoutes({
      store: d.storage.mailMandates, actions: d.storage.actions, localConstraints: d.storage.localConstraints,
      clearPermissionGrants: () => d.approvalGate.clearGrants(), senderIdentity: (id) => d.emailService.senderIdentity(id),
      scopeAvailable: scope => scope === 'main' || (scope.startsWith('ws:') && scope !== 'ws:discovery'
        && d.workstreams.listWorkstreams().some(w => 'ws:' + w.slug === scope && w.status === 'active')),
    }),
    createCsdnMandateRoutes({
      store: d.storage.csdnMandates, actions: d.storage.actions,
      scopeAvailable: scope => scope === 'main' || (scope.startsWith('ws:') && scope !== 'ws:discovery'
        && d.workstreams.listWorkstreams().some(w => 'ws:' + w.slug === scope && w.status === 'active')),
    }),
    createEmailRoutes({ bindings: new EmailAccounts(d.settings, d.secrets), email: d.emailService }),
    createBrowserRoutes((params) => CdpLiveView.forRequest(params, { coordinator: d.browserCoordinator, forScope: d.forScope, getLoginSession: (id) => d.loginPrompts.getSessionContext(id) })),
    createLocalConstraintRoutes({
      localConstraints: d.memoryService?.localConstraints ?? {
        listActive: () => d.storage.localConstraints.listActive(),
        listAll: (includeRevoked) => d.storage.localConstraints.listAll(includeRevoked),
        revokeConstraint: (id, revokedAt) => d.storage.localConstraints.revoke(id, revokedAt),
      },
      journal: d.storage.journal,
      clearPermissionGrants: () => d.approvalGate.clearGrants(),
    }),
    createMemoryServiceRoutes({
      isEnabled: () => Boolean(d.memoryService?.enabled),
      getClient: () => d.memoryService?.client,
      syncNow: () => d.memoryService ? d.memoryService.syncNow() : Promise.resolve({ enabled: false }),
      getOutboxStats: d.memoryService ? () => d.memoryService!.getOutboxStats() : undefined,
      getSyncStatus: d.memoryService?.getSyncStatus ? () => d.memoryService!.getSyncStatus!() : undefined,
      reconcile: d.memoryService?.reconcile ? (action) => d.memoryService!.reconcile!(action) : undefined,
      getPermissionAudit: d.getPermissionAudit,
      syncWorkstreams: d.syncWorkstreams,
    }),
    bindImChannelRoutes({ qqBot: d.qqBotChannel, qqQrBind: d.qqQrBind, weixin: d.weixinChannel }),
  );
}
