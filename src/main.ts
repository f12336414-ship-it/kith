import fs from 'node:fs'; import path from 'node:path';
import { scheduledTaskState } from './runtime/workstreams/scheduled-task-state.js';
import { pinTaskForWorkerPool } from './runtime/tasks/worker-model-routing.js'; import { isLiveWorkstreamSlice } from './runtime/workstreams/workstream-task-contract.js';
import { fileURLToPath } from 'node:url';
import { startBackgroundJobs } from './runtime/background-jobs.js';
import { BrowserSessionCoordinator } from './adapters/browser/browser-session-coordinator.js';
import { BrowserProfiles } from './adapters/browser/browser-profiles.js';
import { probeSingleSiteCookie } from './adapters/browser/site-session-probe.js';
import { parseWorkstreamScopeSlug } from './contracts/context-types.js';
import { DEFAULT_DISCOVERY_SETTINGS } from './contracts/discovery-types.js';
import { createInternalToolSpecs, listTaskToolNames, toCapabilityDescriptors } from './adapters/capabilities/internal-tools.js';
import { KithMcpServer } from './adapters/capabilities/kith-mcp-server.js';
import { createMonitorScriptReader } from './adapters/capabilities/monitor-script-reader.js';
import { createSiteCredentialProbe } from './adapters/capabilities/site-credential-probe.js';
import { buildTaskCredentialEnv } from './runtime/tasks/task-site-credentials.js';
import { LocalToolsInspector } from './adapters/capabilities/local-tools-inspector.js';
import { ExternalMcpManager } from './adapters/capabilities/mcp-manager.js';
import { SkillLoader } from './adapters/capabilities/skill-loader.js';
import { CompositeNotifier, ImNotifier } from './adapters/channels/im-notifier.js';
import { ToastNotifier } from './adapters/channels/toast-notifier.js';
import { WebSessions } from './adapters/channels/web-sessions.js';
import { WebChannel } from './adapters/channels/web-channel.js';
import { inspectAuthStatus, probeUpstreamNetwork } from './adapters/config/auth-inspector.js';
import { OAuthManager } from './adapters/config/oauth-manager.js';
import { createImChannels } from './adapters/channels/im-channels.js';
import { SettingsStore } from './adapters/config/settings-store.js';
import { probeConnectionQuota } from './adapters/engines/connection-quota.js';
import { createEngineFactory } from './adapters/engines/engine-factory.js';
import { ModelRouter, modelAdmission } from './runtime/model-routing.js';
import { ModelService } from './runtime/model-service.js';
import { EmailService } from './adapters/email/email-service.js';
import { LangfuseObserver } from './adapters/observability/langfuse-observer.js';
import { LangfuseUiAuth } from './adapters/observability/langfuse-ui-auth.js';
import { WslDockerSandbox } from './adapters/sandbox/wsl-docker-sandbox.js';
import { SecretsStore } from './adapters/secrets/secrets-store.js';
import { createDefaultDiscoveryCollectors } from './adapters/signals/discovery-collectors.js';
import { SignalWatcher } from './adapters/signals/signal-watcher.js';
import { canonicalPath } from './adapters/storage/canonical-path.js';
import { redactSecrets } from './kernel/dlp.js';
import { acquireWorkspaceLease, createSqliteStorage } from './adapters/storage/sqlite-database.js';
import { WorkspaceBackup } from './adapters/storage/workspace-backup.js';
import { BillingService } from './domain/billing/billing-service.js';
import { EvolutionService } from './domain/evolution/evolution-service.js';
import { parseFrontmatter } from './domain/memory/frontmatter.js';
import { MemoryService } from './domain/memory/memory-service.js';
import { PromptLoader } from './domain/memory/prompt-loader.js';
import { EventBus } from './kernel/event-bus.js';
import { AuthService } from './runtime/auth-service.js';
import { buildDynamicCapabilities } from './runtime/capability-catalog.js';
import { ChatContextManager } from './runtime/sessions/chat-context-manager.js';
import { projectSlug } from './kernel/project-slug.js';
import { registerWebRoutes } from './wiring/web-routes.js';
import { createMemoryServiceWiring } from './wiring/memory-wiring.js';
import { wireWorkstreamSyncAndAudit } from './wiring/workstream-sync-wiring.js';
import { ChatLane } from './runtime/sessions/chat-lane.js';
import { DiscoveryService } from './runtime/discovery-service.js'; import { buildCreationDispatchContext, createPrivateShareDeliveryHooks } from './runtime/discovery-wiring.js';
import { DoctorService } from './runtime/doctor.js'; import { ExternalActionGuard } from './runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from './runtime/internal-tool-handlers.js';
import { LoginPromptManager } from './runtime/sessions/login-prompt-manager.js'; import { LoginResumeCoordinator } from './runtime/sessions/login-resume-coordinator.js';
import { MissionOrchestrator } from './runtime/tasks/mission-orchestrator.js'; import { MissionPromotionService } from './runtime/tasks/mission-promotion.js';
import { createMissionToolHandlers } from './runtime/tasks/mission-tool-handlers.js';
import { ProactiveEngine } from './runtime/proactive.js'; import { ResourceLockManager } from './runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from './runtime/permissions/task-approval-gate.js';
import { createChatNoticeRecorder, createImApprovalHandler } from './runtime/permissions/im-approval-reply.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from './runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from './runtime/tasks/task-lane.js'; import { TaskLifecycleService } from './runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from './runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from './runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from './runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from './runtime/workstreams/workstream-service.js';
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_DIR = process.env.KITH_WORKSPACE_DIR ? path.resolve(process.env.KITH_WORKSPACE_DIR) : path.join(ROOT_DIR, 'workspace');
const WEB_DIR = path.join(ROOT_DIR, 'web');
async function bootstrap(): Promise<void> {
  const eventBus = new EventBus();
  const routes: ConstructorParameters<typeof WebChannel>[1] = [];
  let ready = false;
  const webChannel = new WebChannel(WEB_DIR, routes, eventBus, { sessions: new WebSessions(WORKSPACE_DIR), getHealthStatus: () => getStatus(), isReady: () => ready });
  await webChannel.start();
  const releaseLease = acquireWorkspaceLease(WORKSPACE_DIR);
  const storage = createSqliteStorage(path.join(WORKSPACE_DIR, 'kith.db'), WORKSPACE_DIR, { sanitize: redactSecrets, projectSlug });
  const backup = new WorkspaceBackup(WORKSPACE_DIR);
  const settings = new SettingsStore(WORKSPACE_DIR, storage.localConstraints), secrets = new SecretsStore(WORKSPACE_DIR);
  const memory = new MemoryService(WORKSPACE_DIR, storage.memory, eventBus, true, () => Boolean(settings.get().memoryService?.enabled)); memory.init();
  const prompts = new PromptLoader(WORKSPACE_DIR); prompts.init();
  const chatRoDir = path.join(WORKSPACE_DIR, 'sandbox', 'chat-ro'); fs.mkdirSync(chatRoDir, { recursive: true });
  const billing = new BillingService(storage.usage), externalMcps = new ExternalMcpManager(WORKSPACE_DIR, secrets);
  const skillLoader = new SkillLoader(WORKSPACE_DIR, parseFrontmatter), localTools = new LocalToolsInspector(WORKSPACE_DIR, skillLoader);
  const sandbox = new WslDockerSandbox(() => settings.get().sandbox, { onImageActivated: (image) => settings.update({ sandbox: { ...settings.get().sandbox, image } }) }), locks = new ResourceLockManager(storage.locks);
  const notifier = new CompositeNotifier([new ToastNotifier(), new ImNotifier(settings, secrets, 'feishu'), new ImNotifier(settings, secrets, 'telegram')]);
  const isSchedulerStopped = () => storage.schedulerControl.getControlState().state === 'stopped';
  const taskLifecycle = new TaskLifecycleService(storage.tasks);
  const tasks = new TaskStoreService(storage.tasks, eventBus, undefined, storage.approvals, (s,p,o,r) => pinTaskForWorkerPool(settings.get().models,storage.workers,models.pinTask.bind(models),s,p,o,r,id=>models.canOfferWorkerModel(id)), { workstreams: storage.workstreams, actionRepo: storage.actions, schedulerControl: storage.schedulerControl, locks, lifecycle: taskLifecycle });
  const evolution = new EvolutionService(ROOT_DIR, WORKSPACE_DIR, storage.evolution, sandbox, eventBus);
  const proactive = new ProactiveEngine(storage.proactive, memory, notifier, eventBus, undefined, undefined, isSchedulerStopped);
  const workstreamActivity = new WorkstreamActivityTracker({ eventBus, artifacts: storage.artifacts, findWorkstreamByTaskId: (id) => storage.workstreams.findSlugByTaskId?.(id) ?? null });
  workstreamActivity.start();
  const workstreams = new WorkstreamService({ memory, artifacts: storage.artifacts, tasks, proactive, skills: skillLoader, workstreamRepo: storage.workstreams, scheduleRepo: storage.schedule, actionRepo: storage.actions, monitorRepo: storage.monitors, subscriptionRepo: storage.subscriptions, eventRepo: storage.events, activity: workstreamActivity, messageRepo: storage.messages, eventBus });
  tasks.reconcileOnStartup();
  const emailService = new EmailService(settings, secrets);
  const workstreamRuntime: WorkstreamRuntime = new WorkstreamRuntime({
    workspaceDir: WORKSPACE_DIR, workstreams, activity: workstreamActivity, tasks, taskRepo: storage.tasks, taskLifecycle, actionRepo: storage.actions, verifications: storage.verifications,
    monitors: storage.monitors, subscriptions: storage.subscriptions, events: storage.events, schedulerControl: storage.schedulerControl,
    readToolScript: createMonitorScriptReader(WORKSPACE_DIR), proactive, messageRepo: storage.messages,
    schedule: storage.schedule, proactiveRepo: storage.proactive, email: emailService, eventBus,
    sandbox: { name: sandbox.name, exec: (r) => taskLane.runSystemSandbox(r, 'monitor') },
    failoverModel: (pin, reason, scopeId) => models.reportConnectionLimit(pin.connectionId, reason, scopeId, Boolean(pin.requiresBrowser)),
  });
  proactive.setWakeupHandler((w) => workstreamRuntime.onWakeup(w));
  const browserCoordinator = new BrowserSessionCoordinator({ locks, onLockReleased: () => taskLane.kick() });
  const browsers = new BrowserProfiles(WORKSPACE_DIR, () => settings.get().network.proxyUrl, browserCoordinator), browserLauncher = browsers.get();
  const builtinBrowserScript = path.join(ROOT_DIR, 'dist', 'adapters', 'browser', 'cdp-browser-mcp.js');
  if (fs.existsSync(builtinBrowserScript)) externalMcps.ensureBuiltinBrowser({ command: process.execPath, scriptPath: builtinBrowserScript, cdpUrl: browserLauncher.cdpUrl, workspaceDir: WORKSPACE_DIR });
  const forScope = (scope: string) => {
    const slug = parseWorkstreamScopeSlug(scope);
    if (!slug) return browserLauncher;
    const ws = storage.workstreams.getBySlug(slug);
    if (!ws) throw new Error('工位不存在');
    return browsers.get(ws.browserProfile);
  };
  const loginPrompts: LoginPromptManager = new LoginPromptManager(forScope, secrets, notifier, eventBus, undefined, settings, (site) => workstreamRuntime.hasLoginWaiter(site), browserCoordinator); loginPrompts.setSessionProbe(probeSingleSiteCookie);
  const chatContext = new ChatContextManager({
    messageRepo: storage.messages, maintenance: storage.maintenance,
    workstreams,
    findWorkstreamByTaskId: (id) => storage.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  let invalidateChatScope: ((scopeId: string) => void) | undefined, isChatBusy = () => false, getActiveTurnMessageId: () => string | undefined = () => undefined, clearPermissionGrants: (() => void) | undefined;
  const resolveWorkId = (slug: string) => storage.workstreams.getBySlug(slug)?.workId;
  const memoryService = createMemoryServiceWiring({
    getSettings: () => settings.get().memoryService, secrets, outbox: storage.outbox, artifacts: storage.artifacts,
    localConstraints: storage.localConstraints, listKnownWorkstreams: () => storage.workstreams.list(), listOpenTasks: (s) => storage.tasks.listActive().filter((t) => t.scopeId !== 'ws:discovery' && t.kind !== 'system-sandbox' && !t.kind.startsWith('discovery-') && (s === 'main' || t.scopeId === s)).map((t) => ({ id: t.id, title: t.title, status: t.status, scopeId: t.scopeId, updatedAt: t.updatedAt })),
    onClearPermissionGrants: () => clearPermissionGrants?.(),
    onGenerationChange: () => { eventBus.emit('memory.updated', { target: 'restore', detail: 'memory generation changed' }); },
    onRemoteChange: () => { eventBus.emit('memory.updated', { target: 'restore', detail: 'remote memory change' }); },
    onError: (err) => console.warn('[kith] Memory sync error:', redactSecrets(err instanceof Error ? err.message : String(err))),
  });
  const localPolicy = memoryService.constraintGuard;
  if (!localPolicy) throw new Error('Local execution policy store is required');
  const recordChatNotice = createChatNoticeRecorder(storage.messages, s => invalidateChatScope?.(s));
  const approvalGate: TaskApprovalGate = new TaskApprovalGate(
    storage.tasks, storage.approvals, locks, notifier, eventBus, WORKSPACE_DIR, canonicalPath,
    { getNotices: () => settings.get().approvalNotices,
      journal: storage.journal, lookup: id => storage.actions.getById(id),
      autonomy: id => storage.workstreams.getBySlug(parseWorkstreamScopeSlug(id) ?? '')?.autonomy,
      workstreamStatus: id => storage.workstreams.getBySlug(parseWorkstreamScopeSlug(id) ?? '')?.status,
      senderIdentity: selector => emailService.senderIdentity(selector), mailMandates: storage.mailMandates, csdnMandates: storage.csdnMandates, recordChatNotice, resolveWorkId,
      checkMemoryConstraint: i => localPolicy.checkAction(i),
      isTaskPlanActive: (task): boolean => task.kind === 'workstream-step'
        ? isLiveWorkstreamSlice(task, workstreams.getWorkContext(parseWorkstreamScopeSlug(task.scopeId) ?? '')) && scheduledTaskState(task,{events:storage.events,monitors:storage.monitors})==='active'
        : missions.isActiveTask(task) },
    taskLifecycle,
  );
  clearPermissionGrants = () => approvalGate.clearGrants();
  const actionGuard = new ExternalActionGuard({ repo: storage.actions, mailMandates: storage.mailMandates, csdnMandates: storage.csdnMandates, eventBus, notifier });
  actionGuard.reconcileOnStartup(); actionGuard.start();
  const missions: MissionOrchestrator = new MissionOrchestrator({ workspaceDir: WORKSPACE_DIR, missionRepo: storage.missions, tasks, cancelTask: (id, caller) => taskLane.cancelTask(id, caller), workstreams: storage.workstreams, messageRepo: storage.messages, proactive, eventBus, schedulerControl: storage.schedulerControl, readArtifact: (p) => storage.maintenance.readArtifact(p), listTaskActions: id => storage.actions.listByTask!(id), verifyArtifact: (p, owner) => storage.artifacts.verifyOwnedArtifact?.(p, owner) === true, ackTaskDelivery: (id) => storage.tasks.ackDelivery(id), invalidateChatScope: (s) => invalidateChatScope?.(s), ensureDir: (dir) => fs.mkdirSync(dir, { recursive: true }) });
  const missionPromotion = new MissionPromotionService({ missionRepo: storage.missions, workers: storage.workers, messageRepo: storage.messages, proactive, eventBus, invalidateChatScope: (s) => invalidateChatScope?.(s) });
  const discovery = new DiscoveryService({
    repo: storage.discovery,
    getSettings: () => settings.get().discovery ?? DEFAULT_DISCOVERY_SETTINGS,
    collectors: createDefaultDiscoveryCollectors({ getSecret: (k) => secrets.get(k), isPaidApisEnabled: () => Boolean(settings.get().discovery?.paidApisEnabled), getProxyUrl: () => settings.get().network.proxyUrl }),
    messageRepo: storage.messages, eventBus, notifier, enqueuePrivateNotice: (o) => proactive.enqueuePrivateNotice(o),
    invalidateChatScope: (s) => invalidateChatScope?.(s),
    dispatchResearchTask: (input) => tasks.dispatchTask(input, undefined, { origin: 'discovery', readOnly: true, denyPlatformWrites: true, allowDiscoveryReadOnly: true }),
    dispatchCreationTask: (input, persist) => tasks.dispatchTask(input, undefined, buildCreationDispatchContext(WORKSPACE_DIR, input, persist)),
    getWorkstreamAutonomy: (s) => storage.workstreams.getBySlug(s)?.autonomy, hashArtifact: (rel) => storage.artifacts.hashArtifact?.(rel) ?? null, inspectArtifact: (rel) => storage.artifacts.inspectArtifact?.(rel) ?? null,
    isSystemBusy: () => storage.tasks.listProgressTasks().length > 0 || isChatBusy(),
  }); proactive.setPrivateDeliveryHooks(createPrivateShareDeliveryHooks({ repo: storage.discovery, getSettings: () => discovery.getSettings() }));
  const internalToolSpecs = createInternalToolSpecs(
    createInternalToolHandlers({
      workspaceDir: WORKSPACE_DIR, canonicalizePath: canonicalPath, workstreams, memory, tasks, sandbox, skillLoader, evolution, proactive, loginPrompts,
      siteCredentialProbe: createSiteCredentialProbe({ settings, secrets, redact: redactSecrets, getProxyUrl: () => settings.get().network.proxyUrl }),
      cancelTask: (id, caller) => taskLane.cancelTask(id, caller), reportPlatform: (id, step, attemptId) => taskLane.reportPlatform(id, step, attemptId),
      email: emailService, contextLookup: chatContext, actionGuard, monitorRepo: storage.monitors, subscriptionRepo: storage.subscriptions, onPlanChanged:s=>{taskLane.kick();workstreamRuntime.flushEvents(s);},
      discoveryRepo: storage.discovery, discoveryFeedback: (i, _ctx) => Promise.resolve({ ok: true, ...discovery.recordFeedback({ ...i, scope: 'kith' }) }),
      recordChatNotice, getActiveWorkstreamSlug: () => chatLane.getActiveWorkstreamSlug(), isVerifiedCoordinatorTurn: () => chatLane.isVerifiedCoordinatorTurn(),
      memoryServiceClient: memoryService.client, memoryDelegation: memoryService.delegationManager, resolveWorkId,
      getActiveTurnMessageId: () => getActiveTurnMessageId(), getActiveTurnMemoryLineage: () => chatLane.getActiveTurnMemoryLineage(), isMemoryServiceEnabled: () => memoryService.enabled,
      missionHandlers: createMissionToolHandlers(missions, missionPromotion, (ctx) => ctx?.taskId ? (tasks.inspectTask(ctx.taskId)?.scopeId ?? 'main') : chatLane.getActiveWorkstreamSlug() ? `ws:${chatLane.getActiveWorkstreamSlug()}` : 'main', () => chatLane.isVerifiedCoordinatorTurn()),
      checkCoordinatorPolicy: i => localPolicy.checkAction(i), authorizeToolCall: (id, name, input, attemptId) => approvalGate.authorizeToolCall(id, name, input, attemptId), getTaskSignal: (id, attemptId) => approvalGate.getTaskSignal(id, attemptId),
    }),
    { workspaceDir: WORKSPACE_DIR, localTools, browser: browserLauncher, notifier, proxyUrl: () => settings.get().network.proxyUrl, run: (id, tool, input, fn, attemptId?: string) => approvalGate.runTaskTool(id, tool, input, fn, attemptId) },
  );
  const mcpServer = new KithMcpServer(internalToolSpecs);
  await mcpServer.start();
  const observability = new LangfuseObserver(settings, secrets);
  const observabilityUi = new LangfuseUiAuth(settings, secrets);
  const oauthManager = new OAuthManager(WORKSPACE_DIR, settings);
  const factory = createEngineFactory(oauthManager, secrets.modelKeys, internalToolSpecs, { workspaceDir: WORKSPACE_DIR });
  const models = new ModelService({ settings, factory, oauth: oauthManager, keys: secrets.modelKeys, mcps: externalMcps,
    tasks: storage.tasks, workstreams: storage.workstreams, usage: storage.usage, quotaProbe: probeConnectionQuota, onChange: () => taskLane.kick() });
  const chatEngine = new ModelRouter('chat', settings, factory, externalMcps, { resolveChatPin: (s) => models.pinChat(s), onChatLimit: (p, r, s) => models.reportConnectionLimit(p.connectionId, r, s, false, 'chat') });
  const taskEngine = new ModelRouter('task', settings, factory, externalMcps);
  const chatLane: ChatLane = new ChatLane({
    chatRoDir, canonicalizePath: canonicalPath, workspaceDir: WORKSPACE_DIR, engine: chatEngine, capabilityServer: mcpServer, memory, tasks, billing,
    messageRepo: storage.messages, maintenance: storage.maintenance, eventBus, contextManager: chatContext,
    baseCapabilities: toCapabilityDescriptors(internalToolSpecs), prompts, observability,
    getDynamicCapabilities: () =>
      buildDynamicCapabilities({ externalMcps, skillLoader, localTools, settings, secrets }),
    getPersona: () => settings.get().persona,
    resolveDiscoveryHint: (t, s) => (s === 'main' ? discovery.resolveChatContext(t) : undefined),
    memoryRecall: memoryService.recallBridge, memoryDelegation: memoryService.delegationManager, resolveWorkId, isMemoryServiceEnabled: () => memoryService.enabled,
    onVerifiedUserMessage: ({ text, scopeId, messageId }) => memoryService.localConstraints?.captureFromVerifiedUserTurn(text, { scopeId, sourceMessageId: messageId }),
    onChatFailover: (p, r, s) => models.reportConnectionLimit(p.connectionId, r, s, false, 'chat'),
  });
  invalidateChatScope = (s) => chatLane.invalidateScope(s); isChatBusy = () => chatLane.getStatus().busy;
  getActiveTurnMessageId = () => chatLane.getActiveTurnMessageId();
  const loginResume = new LoginResumeCoordinator({ eventBus, wasLoginHandled: (id) => workstreamRuntime.wasLoginHandled(id),
    hasLoginWaiter: (site, scope) => workstreamRuntime.hasLoginWaiter(site, scope), sendChatMessage: (text, scopeId) => chatLane.sendMessage(text, { scopeId }) });
  loginResume.start();
  const taskCompletion = new TaskCompletionCoordinator({
    eventBus, outbox: storage.tasks, readArtifact: (file) => storage.maintenance.readArtifact(file),
    deliverWorkerReceipt: (task, receipt, raw) => {
      const s = chatContext.recordTaskReceiptToScope(receipt, raw);
      if (s) chatLane.invalidateScope(s);
      workstreamRuntime.onTaskCompleted(task, receipt, raw);
    },
    onReceiptSettled: (receipt, raw, payloadJson) => {
      discovery.onTaskCompleted(receipt, raw, payloadJson);
      const t = storage.tasks.getById(receipt.taskId);
      if (t?.kind !== 'workstream-step' && receipt.status === 'done' && receipt.scopeId?.startsWith('ws:')) workstreamRuntime.settleCompletedWorkstreamRecovery(receipt);
    },
    handleMissionCompleted: (task, receipt, raw) => missions.onTaskSettled(task, receipt, raw),
    handleMissionNonTerminal: (taskId, status) => missions.onTaskNonTerminal(taskId, status),
    recordScopeMirror: (receipt, raw) => { const s = chatContext.recordTaskReceiptToScope(receipt, raw); if (s) chatLane.invalidateScope(s); },
    onTaskFinished: () => localTools.invalidate(),
    sendSystemFollowup: (prompt, historyContent, { scopeId, taskId }) => chatLane.sendMessage(prompt, { scopeId, taskId, systemTrigger: true, historyContent }),
    notifyCompleted: (task, receipt, replyText) => proactive.recordDirectNotice(receipt.scopeId ?? 'main', `任务${receipt.status === 'done' ? '完成' : '异常'} · ${task.title.slice(0, 48)}`, (replyText || receipt.summary).slice(0, 320), receipt.status === 'failed' ? 'urgent' : 'normal'),
    deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus }, receipt, raw),
  });
  const { qqBotChannel, qqQrBind, weixinChannel } = createImChannels({
    workspaceDir: WORKSPACE_DIR, settings, secrets, stopActive: () => chatLane.stopActive('main'),
    sendMessage: (text, requestId) => chatLane.sendMessage(text, { scopeId: 'main', requestId, ownerInput: true }),
    tryHandleApproval: createImApprovalHandler({ listPending: () => storage.approvals.listPending(), resolveApproval: (id, d, r) => taskLane.resolveApproval(id, d, r), recordChatNotice }),
  });
  notifier.add(qqBotChannel); notifier.add(weixinChannel);
  discovery.reconcilePendingDeliveries((id) => storage.tasks.getById(id), (p) => storage.maintenance.readArtifact(p));
  const authService = new AuthService({
    settings, secrets, oauth: oauthManager,
    inspector: { inspectAuthStatus: (cfg, home) => inspectAuthStatus(cfg, secrets.modelKeys, undefined, home), probeUpstreamNetwork },
    onSecretChanged: (key) => { if (key === (settings.get().im.qqBot?.appSecretName || 'QQBOT_APP_SECRET')) void qqBotChannel.reload(); loginPrompts.syncSecretSaved(key); },
  });
  const taskLane: TaskLaneManager = new TaskLaneManager({
    workspaceDir: WORKSPACE_DIR, canonicalizePath: canonicalPath, taskRepo: storage.tasks, lifecycle: taskLifecycle, approvalRepo: storage.approvals, locks, workerProfiles: storage.workers,
    actionRepo: storage.actions, scheduleRepo: storage.schedule,
    scheduledTaskState:task=>scheduledTaskState(task,{events:storage.events,monitors:storage.monitors}), schedulerControl: storage.schedulerControl, onResume: () => { workstreamRuntime.resumeScheduling(); try { missions.reconcileOnStartup(); } catch {} },
    launchProfile: async name => {
      const l = browsers.get(name);
      if (!await l.ensureRunning()) throw new Error('独立浏览器未就绪，请核对档案和本机桥接服务'); return l.cdpUrl;
    },
    ensureBrowserRunning: async (cdpUrl) => {
      if (cdpUrl === browserLauncher.cdpUrl && !await browserLauncher.ensureRunning()) throw new Error('内置浏览器未就绪，请核对 Chrome 安装或代理配置');
    },
    beginBrowserLease: (cdpUrl) => browserCoordinator.beginTaskLease(cdpUrl, 2),
    isWaitingLogin: (id) => loginPrompts.hasPendingForTask(id), cancelTaskLogins: (id) => loginPrompts.cancelForTask(id),
    admission: (task, active) => modelAdmission(settings.get().models, task, active),
    engine: taskEngine, sandbox, capabilityServer: mcpServer, externalMcps, skills: skillLoader,
    memory, workstreams, messageRepo: storage.messages, billing, maintenance: storage.maintenance, notifier, eventBus, approvalGate, observability,
    taskToolNames: listTaskToolNames(internalToolSpecs),
    listTaskActions: taskId => storage.actions.listRecent({ taskId }),
    extraAllowedCwdRoots: [path.join(ROOT_DIR, '.kith-worktrees')],
    getLocalToolsSummary: () => localTools.formatSummary(),
    memoryRecall: memoryService.recallBridge, memoryDelegation: memoryService.delegationManager, resolveWorkId, isMemoryServiceEnabled: () => memoryService.enabled,
    resolveSiteCredentialEnv: (sites) => buildTaskCredentialEnv(sites, (k) => secrets.get(k)),
  });
  workstreamRuntime.start(); taskCompletion.start();
  workstreamRuntime.recoverInterruptedOnStartup();
  try { missions.reconcileOnStartup(); } catch (err) { console.warn('[kith] Mission startup reconcile error:', redactSecrets(err instanceof Error ? err.message : String(err))); }
  taskLane.kick();
  const workstreamSync = wireWorkstreamSyncAndAudit({
    rootDir: ROOT_DIR, workspaceDir: WORKSPACE_DIR, eventBus, memoryService, workstreamRepo: storage.workstreams, settings, secrets, localConstraints:storage.localConstraints, journal:storage.journal,
  });
  const doctor = new DoctorService(settings, chatEngine, taskEngine, { name: sandbox.name, exec: (r) => taskLane.runSystemSandbox(r, 'doctor') }, storage.maintenance, locks, workstreamSync.doctorExtraChecks);
  const signalWatcher = new SignalWatcher(settings.get().radar, async (sig) => { workstreamRuntime.onExternalSignal(sig); await proactive.ingestSignal(sig); }); signalWatcher.start();
  const stopJobs = startBackgroundJobs(eventBus, proactive, workstreamRuntime, storage, discovery, () => storage.schedulerControl.getControlState().state === 'stopped');
  const getStatus = () => ({ ...chatLane.getStatus(), activeLocks: locks.listActive() });
  registerWebRoutes({
    routes, storage, settings, secrets, memory, skillLoader, localTools, externalMcps, billing, evolution,
    proactive, doctor, backup, observability, observabilityUi, authService, models, discovery,
    chatLane, taskLane, tasks, actionGuard, approvalGate, locks, workstreams, workstreamActivity, workstreamRuntime,
    missions, missionPromotion, loginPrompts, emailService, browserCoordinator, browserLauncher, forScope, signalWatcher,
    qqBotChannel, qqQrBind, weixinChannel, memoryService,
    getPermissionAudit: workstreamSync.getPermissionAudit,
    syncWorkstreams: workstreamSync.syncAllWorkstreams,
  });
  ready = true; await Promise.all([qqBotChannel.start(), weixinChannel.start()]);
  console.log(`[kith] Web UI ready on http://127.0.0.1:${webChannel.getPort()}`);
  if (authService.getAuthStatus().authorized) chatLane.warmUp(); browserLauncher.warmUp();
  const shutdown = async () => {
    stopJobs(); signalWatcher.stop();
    workstreamSync.dispose(); memoryService.dispose();
    for (const svc of [actionGuard, taskCompletion, loginResume, workstreams, workstreamActivity, proactive, workstreamRuntime, loginPrompts, oauthManager, qqQrBind, browserCoordinator, browsers]) svc.dispose();
    await Promise.all([webChannel.stop(), qqBotChannel.stop(), weixinChannel.stop(), taskLane.dispose(), chatLane.dispose(), mcpServer.stop()]);
    storage.close(); releaseLease();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown()); process.once('SIGTERM', () => void shutdown());
}
bootstrap().catch((err) => { console.error('[kith] Fatal startup error:', redactSecrets(err instanceof Error ? err.message : String(err))); process.exit(['EADDRINUSE', 'EBUSY'].includes(err?.code) ? 78 : 1); });
