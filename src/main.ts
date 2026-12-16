import fs from 'node:fs'; import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBackgroundJobs } from './runtime/background-jobs.js';
import { CdpLiveView } from './adapters/browser/cdp-live-view.js';
import { BrowserSessionCoordinator } from './adapters/browser/browser-session-coordinator.js';
import { BrowserProfiles } from './adapters/browser/browser-profiles.js';
import { probeBrowserSiteSessions, probeSingleSiteCookie } from './adapters/browser/site-session-probe.js';
import { parseWorkstreamScopeSlug } from './contracts/context-types.js';
import { DEFAULT_DISCOVERY_SETTINGS } from './contracts/discovery-types.js';
import { createInternalToolSpecs, listTaskToolNames, toCapabilityDescriptors } from './adapters/capabilities/internal-tools.js';
import { KithMcpServer } from './adapters/capabilities/kith-mcp-server.js';
import { createMonitorScriptReader } from './adapters/capabilities/monitor-script-reader.js';
import { LocalToolsInspector } from './adapters/capabilities/local-tools-inspector.js';
import { ExternalMcpManager } from './adapters/capabilities/mcp-manager.js';
import { SkillLoader } from './adapters/capabilities/skill-loader.js';
import { CompositeNotifier, ImNotifier } from './adapters/channels/im-notifier.js';
import { bindImChannelRoutes } from './adapters/channels/im-routes.js';
import { ToastNotifier } from './adapters/channels/toast-notifier.js';
import { WebSessions } from './adapters/channels/web-sessions.js';
import { WebChannel } from './adapters/channels/web-channel.js';
import { createAuthSettingsRoutes } from './adapters/channels/web-routes-auth-settings.js';
import { createBrowserRoutes } from './adapters/channels/web-routes-browser.js';
import { createChatTaskRoutes } from './adapters/channels/web-routes-chat-tasks.js';
import { createDiscoveryRoutes } from './adapters/channels/web-routes-discovery.js';
import { createEmailRoutes } from './adapters/channels/web-routes-emails.js';
import { createKnowledgeRoutes } from './adapters/channels/web-routes-knowledge.js';
import { createMonitoringRoutes } from './adapters/channels/web-routes-monitoring.js';
import { createOpsRoutes } from './adapters/channels/web-routes-ops.js';
import { EmailAccounts } from './adapters/config/email-accounts.js';
import { inspectAuthStatus, probeUpstreamNetwork } from './adapters/config/auth-inspector.js';
import { OAuthManager } from './adapters/config/oauth-manager.js';
import { createImChannels } from './adapters/channels/im-channels.js';
import { SettingsStore } from './adapters/config/settings-store.js';
import { probeConnectionQuota } from './adapters/engines/connection-quota.js';
import { createEngineFactory } from './adapters/engines/engine-factory.js';
import { createModelRoutes } from './adapters/channels/web-routes-models.js';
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
import { updateRuntimeSettings } from './runtime/settings.js';
import { ChatContextManager } from './runtime/chat-context-manager.js';
import { projectSlug } from './kernel/project-slug.js';
import { ChatLane } from './runtime/chat-lane.js';
import { DiscoveryService } from './runtime/discovery-service.js'; import { buildCreationDispatchContext, createPrivateShareDeliveryHooks } from './runtime/discovery-wiring.js';
import { DoctorService } from './runtime/doctor.js'; import { ExternalActionGuard } from './runtime/external-action-guard.js';
import { createInternalToolHandlers } from './runtime/internal-tool-handlers.js';
import { LoginPromptManager } from './runtime/login-prompt-manager.js'; import { LoginResumeCoordinator } from './runtime/login-resume-coordinator.js';
import { ProactiveEngine } from './runtime/proactive.js'; import { ResourceLockManager } from './runtime/resource-lock.js';
import { PermissionReview } from './runtime/permission-review.js';
import { TaskApprovalGate } from './runtime/task-approval-gate.js';
import { createChatNoticeRecorder, createImApprovalHandler } from './runtime/im-approval-reply.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from './runtime/task-completion-coordinator.js';
import { TaskLaneManager } from './runtime/task-lane.js';
import { TaskStoreService } from './runtime/task-store-service.js';
import { WorkstreamActivityTracker } from './runtime/workstream-activity.js';
import { WorkstreamRuntime } from './runtime/workstream-runtime.js';
import { WorkstreamService } from './runtime/workstream-service.js';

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
  const memory = new MemoryService(WORKSPACE_DIR, storage.memory, eventBus); memory.init();
  const prompts = new PromptLoader(WORKSPACE_DIR); prompts.init();
  const chatRoDir = path.join(WORKSPACE_DIR, 'sandbox', 'chat-ro'); fs.mkdirSync(chatRoDir, { recursive: true });
  const settings = new SettingsStore(WORKSPACE_DIR), secrets = new SecretsStore(WORKSPACE_DIR);
  const billing = new BillingService(storage.usage), externalMcps = new ExternalMcpManager(WORKSPACE_DIR, secrets);
  const skillLoader = new SkillLoader(WORKSPACE_DIR, parseFrontmatter), localTools = new LocalToolsInspector(WORKSPACE_DIR, skillLoader);
  const sandbox = new WslDockerSandbox(() => settings.get().sandbox), locks = new ResourceLockManager(storage.locks);
  const notifier = new CompositeNotifier([new ToastNotifier(), new ImNotifier(settings, secrets, 'feishu'), new ImNotifier(settings, secrets, 'telegram')]);
  const isSchedulerStopped = () => storage.schedulerControl.getControlState().state === 'stopped';
  const tasks = new TaskStoreService(storage.tasks, eventBus, undefined, storage.approvals, (s, p, o) => models.pinTask(s, p, o), { workstreams: storage.workstreams, schedulerControl: storage.schedulerControl });
  const evolution = new EvolutionService(ROOT_DIR, WORKSPACE_DIR, storage.evolution, sandbox, eventBus);
  const proactive = new ProactiveEngine(storage.proactive, memory, notifier, eventBus, undefined, undefined, isSchedulerStopped);
  const workstreamActivity = new WorkstreamActivityTracker({ eventBus, artifacts: storage.artifacts, findWorkstreamByTaskId: (id) => storage.workstreams.findSlugByTaskId?.(id) ?? null });
  workstreamActivity.start();
  const workstreams = new WorkstreamService({ memory, artifacts: storage.artifacts, tasks, proactive, skills: skillLoader, workstreamRepo: storage.workstreams, actionRepo: storage.actions, monitorRepo: storage.monitors, subscriptionRepo: storage.subscriptions, eventRepo: storage.events, activity: workstreamActivity, messageRepo: storage.messages, eventBus });
  tasks.reconcileOnStartup();
  const emailService = new EmailService(settings, secrets);
  const workstreamRuntime: WorkstreamRuntime = new WorkstreamRuntime({
    workspaceDir: WORKSPACE_DIR, workstreams, activity: workstreamActivity, tasks, taskRepo: storage.tasks, actionRepo: storage.actions,
    monitors: storage.monitors, subscriptions: storage.subscriptions, events: storage.events, schedulerControl: storage.schedulerControl,
    readToolScript: createMonitorScriptReader(WORKSPACE_DIR), proactive, messageRepo: storage.messages,
    schedule: storage.schedule, proactiveRepo: storage.proactive, email: emailService, eventBus,
    sandbox: { name: sandbox.name, exec: (r) => taskLane.runSystemSandbox(r, 'monitor') },
    failoverModel: (pin, reason, scopeId) => models.reportConnectionLimit(pin.connectionId, reason, scopeId, Boolean(pin.requiresBrowser)),
  });
  proactive.setWakeupHandler((w) => workstreamRuntime.onWakeup(w));
  const browserCoordinator = new BrowserSessionCoordinator({ locks, onLockReleased: () => taskLane.kick() });
  const browsers = new BrowserProfiles(WORKSPACE_DIR, () => settings.get().network.proxyUrl, browserCoordinator), browserLauncher = browsers.get();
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
  let invalidateChatScope: ((scopeId: string) => void) | undefined, isChatBusy = () => false;
  const recordChatNotice = createChatNoticeRecorder(storage.messages, s => invalidateChatScope?.(s));
  const review = new PermissionReview(storage, WORKSPACE_DIR);
  const approvalGate = new TaskApprovalGate(
    storage.tasks, storage.approvals, locks, notifier, eventBus, WORKSPACE_DIR, canonicalPath,
    { getPolicy: () => settings.get().approvals, savePolicy: approvals => settings.update({ approvals }),
      journal: storage.journal, lookup: id => storage.actions.getById(id),
      autonomy: id => storage.workstreams.getBySlug(parseWorkstreamScopeSlug(id) ?? '')?.autonomy,
      workstreamStatus: id => storage.workstreams.getBySlug(parseWorkstreamScopeSlug(id) ?? '')?.status,
      senderIdentity: selector => emailService.senderIdentity(selector), recordChatNotice },
  );
  const actionGuard = new ExternalActionGuard({ repo: storage.actions, eventBus, notifier });
  actionGuard.reconcileOnStartup(); actionGuard.start();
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
      workspaceDir: WORKSPACE_DIR, workstreams, memory, tasks, sandbox, skillLoader, evolution, proactive, loginPrompts,
      cancelTask: (id, caller) => taskLane.cancelTask(id, caller), reportPlatform: (id, step) => taskLane.reportPlatform(id, step),
      email: emailService, contextLookup: chatContext, actionGuard, monitorRepo: storage.monitors, subscriptionRepo: storage.subscriptions,
      discoveryRepo: storage.discovery, discoveryFeedback: (i, _ctx) => Promise.resolve({ ok: true, ...discovery.recordFeedback({ ...i, scope: 'kith' }) }),
      recordChatNotice, getActiveWorkstreamSlug: () => chatContext.getActiveWorkstreamSlug(),
      authorizeToolCall: (id, name, input) => approvalGate.authorizeToolCall(id, name, input), getTaskSignal: (id) => approvalGate.getTaskSignal(id),
    }),
    { workspaceDir: WORKSPACE_DIR, localTools, browser: browserLauncher, notifier, proxyUrl: () => settings.get().network.proxyUrl, run: (id, tool, input, fn) => approvalGate.runTaskTool(id, tool, input, fn) },
  );
  const mcpServer = new KithMcpServer(internalToolSpecs);
  await mcpServer.start();
  const observability = new LangfuseObserver(settings, secrets);
  const observabilityUi = new LangfuseUiAuth(settings, secrets);
  const oauthManager = new OAuthManager(WORKSPACE_DIR, settings);
  const factory = createEngineFactory(oauthManager, secrets.modelKeys, internalToolSpecs);
  const models = new ModelService({ settings, factory, oauth: oauthManager, keys: secrets.modelKeys, mcps: externalMcps,
    tasks: storage.tasks, workstreams: storage.workstreams, usage: storage.usage, quotaProbe: probeConnectionQuota, onChange: () => taskLane.kick() });
  const chatEngine = new ModelRouter('chat', settings, factory, externalMcps, { resolveChatPin: (s) => models.pinChat(s), onChatLimit: (p, r, s) => models.reportConnectionLimit(p.connectionId, r, s, false, 'chat') });
  const taskEngine = new ModelRouter('task', settings, factory, externalMcps);
  const chatLane = new ChatLane({
    chatRoDir, canonicalizePath: canonicalPath, workspaceDir: WORKSPACE_DIR, engine: chatEngine, capabilityServer: mcpServer, memory, tasks, billing,
    messageRepo: storage.messages, maintenance: storage.maintenance, eventBus, contextManager: chatContext,
    baseCapabilities: toCapabilityDescriptors(internalToolSpecs), prompts, observability,
    getDynamicCapabilities: () =>
      buildDynamicCapabilities({ externalMcps, skillLoader, localTools, settings, secrets }),
    getChatExternalMcps: () => externalMcps.getServersForLane('chat'),
    getPersona: () => settings.get().persona,
    resolveDiscoveryHint: (t, s) => (s === 'main' ? discovery.resolveChatContext(t) : undefined),
    onChatFailover: (p, r, s) => models.reportConnectionLimit(p.connectionId, r, s, false, 'chat'),
  });
  invalidateChatScope = (s) => chatLane.invalidateScope(s); isChatBusy = () => chatLane.getStatus().busy;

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
    onReceiptSettled: (receipt, raw, payloadJson) => { discovery.onTaskCompleted(receipt, raw, payloadJson); },
    recordScopeMirror: (receipt, raw) => { const s = chatContext.recordTaskReceiptToScope(receipt, raw); if (s) chatLane.invalidateScope(s); },
    onTaskFinished: () => localTools.invalidate(),
    sendSystemFollowup: (prompt, historyContent, { scopeId, taskId }) => chatLane.sendMessage(prompt, { scopeId, taskId, systemTrigger: true, historyContent }),
    notifyCompleted: (task, receipt, replyText) => proactive.recordDirectNotice(receipt.scopeId ?? 'main', `任务${receipt.status === 'done' ? '完成' : '异常'} · ${task.title.slice(0, 48)}`, (replyText || receipt.summary).slice(0, 320), receipt.status === 'failed' ? 'urgent' : 'normal'),
    deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus }, receipt, raw),
  });
  const { qqBotChannel, qqQrBind, weixinChannel } = createImChannels({
    workspaceDir: WORKSPACE_DIR, settings, secrets, stopActive: () => chatLane.stopActive('main'),
    sendMessage: (text, requestId) => chatLane.sendMessage(text, { scopeId: 'main', requestId }),
    tryHandleApproval: createImApprovalHandler({ listPending: () => storage.approvals.listPending(), resolveApproval: (id, d, r) => taskLane.resolveApproval(id, d, r), recordChatNotice }),
  });
  notifier.add(qqBotChannel); notifier.add(weixinChannel);
  discovery.reconcilePendingDeliveries((id) => storage.tasks.getById(id), (p) => storage.maintenance.readArtifact(p));
  taskCompletion.start();
  const authService = new AuthService({
    settings, secrets, oauth: oauthManager,
    inspector: { inspectAuthStatus: (cfg, home) => inspectAuthStatus(cfg, secrets.modelKeys, undefined, home), probeUpstreamNetwork },
    onSecretChanged: (key) => { if (key === (settings.get().im.qqBot?.appSecretName || 'QQBOT_APP_SECRET')) void qqBotChannel.reload(); loginPrompts.syncSecretSaved(key); },
  });
  const taskLane = new TaskLaneManager({
    workspaceDir: WORKSPACE_DIR, canonicalizePath: canonicalPath, taskRepo: storage.tasks, approvalRepo: storage.approvals, locks,
    schedulerControl: storage.schedulerControl, onResume: () => workstreamRuntime.resumeScheduling(),
    launchProfile: async name => {
      const l = browsers.get(name);
      if (!await l.ensureRunning()) throw new Error('独立浏览器未就绪，请核对档案和本机桥接服务'); return l.cdpUrl;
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
  });
  workstreamRuntime.start(); workstreamRuntime.recoverInterruptedOnStartup();
  taskLane.kick();
  const doctor = new DoctorService(settings, chatEngine, taskEngine, { name: sandbox.name, exec: (r) => taskLane.runSystemSandbox(r, 'doctor') }, storage.maintenance, locks);
  const signalWatcher = new SignalWatcher(settings.get().radar, async (sig) => { workstreamRuntime.onExternalSignal(sig); await proactive.ingestSignal(sig); }); signalWatcher.start();
  const stopJobs = startBackgroundJobs(eventBus, proactive, workstreamRuntime, storage, discovery, () => storage.schedulerControl.getControlState().state === 'stopped');
  const getStatus = () => ({ ...chatLane.getStatus(), activeLocks: locks.listActive() });
  routes.push(
    createChatTaskRoutes({
      chat: chatLane, loginPrompts,
      tasks: {
        listProgressTasks: () => storage.tasks.listProgressTasks(), listTasks: (l) => tasks.listTasks(l),
        dispatchTask: (i, once, trusted) => tasks.dispatchTask(i, once, trusted ?? { origin: 'user_web' }), cancelTask: (id) => taskLane.cancelTask(id),
        getTaskTrace: (id) => { const t = tasks.inspectTask(id); return t ? workstreamActivity.readTaskTrace(t) : null; },
      },
      approvals: { listPending: () => approvalGate.listPending(), resolve: async (...args) => approvalGate.resolve(...args) },
      getSchedulerStatus: () => ({ ...storage.schedulerControl.getControlState(), finishingCount: storage.tasks.listProgressTasks().filter(t => t.status === 'running').length, needsCheckCount: storage.tasks.listProgressTasks().filter(t => t.status === 'needs_human_check').length, queuedCount: storage.tasks.listProgressTasks().filter(t => t.status === 'queued').length }),
      resumeScheduler: () => ({ ...taskLane.resumeAll(), finishingCount: 0, needsCheckCount: storage.tasks.listProgressTasks().filter(t => t.status === 'needs_human_check').length, queuedCount: storage.tasks.listProgressTasks().filter(t => t.status === 'queued').length }),
      emergencyStopAll: async () => { const [cancelledTasks, chat] = await Promise.all([taskLane.emergencyStopAll(), chatLane.stopActive()]); return { stoppedChat: chat.stopped, cancelledTasks, stopGeneration: storage.schedulerControl.getControlState().stopGeneration, finishingCount: taskLane.activeRunCount(), needsCheckCount: storage.tasks.listProgressTasks().filter(t => t.status === 'needs_human_check').length, state: 'stopped' as const }; },
    }),
    createKnowledgeRoutes({
      memory, skills: skillLoader, artifacts: storage.artifacts,
      workstreams: {
        listWorkstreams: () => workstreams.listWorkstreams(), getWorkstreamDetail: (slug) => workstreams.getWorkstreamDetail(slug),
        createWorkstream: (i) => workstreams.createWorkstream(i), updateWorkstream: (slug, patch) => workstreamRuntime.updateAndResume(slug, patch),
        triggerWorkstream: (slug, note, autonomyLimit) => workstreamRuntime.triggerStep(slug, { source: 'user', actor: 'user', summary: note ?? '', autonomyLimit }),
        ingestWorkstreamEvent: (slug, input) => workstreamRuntime.ingestEvent(slug, input),
      },
    }),
    createOpsRoutes({ proactive, evolution, billing, getStatus, maintenance: storage.maintenance, archive: storage.archive, doctor, backup, observability, observabilityUi }),
    createModelRoutes(models),
    createMonitoringRoutes({ monitors: storage.monitors, subscriptions: storage.subscriptions, events: storage.events, getDetail: (s) => workstreams.getWorkstreamDetail(s), runPlanNow: (id) => workstreamRuntime.runMonitorPlanNow(id) }),
    createDiscoveryRoutes({
      getSettings: () => discovery.getSettings(), updateSettings: (patch) => settings.update({ discovery: { ...discovery.getSettings(), ...patch } }).discovery!,
      listDiscoveries: (q) => discovery.listDiscoveries(q), getDiscovery: (id) => discovery.getDiscovery(id),
      listCursors: () => discovery.listCursors(), listShareTargets: () => discovery.listShareTargets(),
      collectDueSources: (n, k) => discovery.collectDueSources(n, k), deliverSelectedShares: (n) => discovery.deliverSelectedShares(n),
      applyFeedback: (i) => discovery.recordFeedback({ ...i, scope: 'user' }),
      handoffToCreation: (i) => discovery.handoffToCreation({ ...i, triggeredBy: 'user' }), reviewCreationDelivery: (i) => discovery.reviewCreationDelivery(i),
    }),
    createAuthSettingsRoutes({
      settings, auth: authService, externalMcps, localTools, previewPolicy: (...args) => review.preview(...args),
      updateSettings: patch => updateRuntimeSettings(patch, { settings, chatLane, signalWatcher, qqBotChannel, weixinChannel }),
      verifyBrowserSites: async (ensure) => {
        const r = await probeBrowserSiteSessions({ launcher: browserLauncher, settings, secrets, ensureBrowser: ensure });
        loginPrompts.syncVerifiedSites(r.items); return r;
      },
      onMcpsSaved: () => { void chatLane.resetSession('mcp updated').then(() => chatLane.warmUp()); },
    }),
    createEmailRoutes({ bindings: new EmailAccounts(settings, secrets), email: emailService }),
    createBrowserRoutes(params => CdpLiveView.forRequest(params, { coordinator: browserCoordinator, forScope, getLoginSession: id => loginPrompts.getSessionContext(id) })),
    bindImChannelRoutes({ qqBot: qqBotChannel, qqQrBind, weixin: weixinChannel }),
  );
  ready = true; await Promise.all([qqBotChannel.start(), weixinChannel.start()]);
  console.log(`[kith] Web UI ready on http://127.0.0.1:${webChannel.getPort()}`);
  if (authService.getAuthStatus().authorized) chatLane.warmUp(); browserLauncher.warmUp();
  const shutdown = async () => {
    stopJobs(); signalWatcher.stop();
    for (const svc of [actionGuard, taskCompletion, loginResume, workstreams, workstreamActivity, proactive, workstreamRuntime, loginPrompts, oauthManager, qqQrBind, browserCoordinator, browsers]) svc.dispose();
    await Promise.all([webChannel.stop(), qqBotChannel.stop(), weixinChannel.stop(), taskLane.dispose(), chatLane.dispose(), mcpServer.stop()]);
    storage.close(); releaseLease();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown()); process.once('SIGTERM', () => void shutdown());
}
bootstrap().catch((err) => { console.error('[kith] Fatal startup error:', redactSecrets(err instanceof Error ? err.message : String(err))); process.exit(['EADDRINUSE', 'EBUSY'].includes(err?.code) ? 78 : 1); });
