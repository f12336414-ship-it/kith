import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpLiveView } from './adapters/browser/cdp-live-view.js';
import { LocalBrowserLauncher } from './adapters/browser/local-browser-launcher.js';
import { createInternalToolSpecs, listTaskToolNames, toCapabilityDescriptors } from './adapters/capabilities/internal-tools.js';
import { KithMcpServer } from './adapters/capabilities/kith-mcp-server.js';
import { LocalToolsInspector } from './adapters/capabilities/local-tools-inspector.js';
import { ExternalMcpManager } from './adapters/capabilities/mcp-manager.js';
import { SkillLoader } from './adapters/capabilities/skill-loader.js';
import { CompositeNotifier, ImNotifier } from './adapters/channels/im-notifier.js';
import { bindImChannelRoutes } from './adapters/channels/im-routes.js';
import { QqBotChannel } from './adapters/channels/qqbot-channel.js';
import { QqQrBindManager } from './adapters/channels/qqbot-qr.js';
import { ToastNotifier } from './adapters/channels/toast-notifier.js';
import { WebChannel } from './adapters/channels/web-channel.js';
import { createAuthSettingsRoutes } from './adapters/channels/web-routes-auth-settings.js';
import { createBrowserRoutes } from './adapters/channels/web-routes-browser.js';
import { createChatTaskRoutes } from './adapters/channels/web-routes-chat-tasks.js';
import { createEmailRoutes } from './adapters/channels/web-routes-emails.js';
import { createKnowledgeRoutes } from './adapters/channels/web-routes-knowledge.js';
import { createOpsRoutes } from './adapters/channels/web-routes-ops.js';
import { WeixinChannel } from './adapters/channels/weixin-channel.js';
import { inspectAuthStatus, probeUpstreamNetwork } from './adapters/config/auth-inspector.js';
import { OAuthManager } from './adapters/config/oauth-manager.js';
import { DEFAULT_QQBOT_CONFIG, SettingsStore } from './adapters/config/settings-store.js';
import { AcpEngine } from './adapters/engines/acp/acp-engine.js';
import { ModelProviderEngine } from './adapters/engines/llm/model-provider-engine.js';
import { EngineRegistry, RouterEngine } from './adapters/engines/router-engine.js';
import { EmailService } from './adapters/email/email-service.js';
import { LangfuseObserver } from './adapters/observability/langfuse-observer.js';
import { LangfuseUiAuth } from './adapters/observability/langfuse-ui-auth.js';
import { WslDockerSandbox } from './adapters/sandbox/wsl-docker-sandbox.js';
import { SecretsStore } from './adapters/secrets/secrets-store.js';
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
import { ChatContextManager } from './runtime/chat-context-manager.js';
import { projectSlug } from './kernel/project-slug.js';
import { ChatLane } from './runtime/chat-lane.js';
import { DoctorService } from './runtime/doctor.js';
import { createInternalToolHandlers } from './runtime/internal-tool-handlers.js';
import { LoginPromptManager } from './runtime/login-prompt-manager.js';
import { LoginResumeCoordinator } from './runtime/login-resume-coordinator.js';
import { ProactiveEngine } from './runtime/proactive.js';
import { ResourceLockManager } from './runtime/resource-lock.js';
import { TaskApprovalGate } from './runtime/task-approval-gate.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from './runtime/task-completion-coordinator.js';
import { TaskLaneManager } from './runtime/task-lane.js';
import { TaskStoreService } from './runtime/task-store-service.js';
import { buildWorkstreamWorkerPrompt, stripWorkstreamNextBlock } from './runtime/workstream-protocol.js';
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
  const webChannel = new WebChannel(WEB_DIR, routes, eventBus, { getHealthStatus: () => getStatus(), isReady: () => ready });
  await webChannel.start();
  const releaseLease = acquireWorkspaceLease(WORKSPACE_DIR);
  const storage = createSqliteStorage(path.join(WORKSPACE_DIR, 'kith.db'), WORKSPACE_DIR, { sanitize: redactSecrets, projectSlug });
  const backup = new WorkspaceBackup(WORKSPACE_DIR);
  const memory = new MemoryService(WORKSPACE_DIR, storage.memory, eventBus);
  memory.init();
  const prompts = new PromptLoader(WORKSPACE_DIR);
  prompts.init();

  const chatRoDir = path.join(WORKSPACE_DIR, 'sandbox', 'chat-ro');
  fs.mkdirSync(chatRoDir, { recursive: true });
  const settings = new SettingsStore(WORKSPACE_DIR);
  const secrets = new SecretsStore(WORKSPACE_DIR);
  const billing = new BillingService(storage.usage);
  const externalMcps = new ExternalMcpManager(WORKSPACE_DIR, secrets);
  const skillLoader = new SkillLoader(WORKSPACE_DIR, parseFrontmatter);
  const localTools = new LocalToolsInspector(WORKSPACE_DIR, skillLoader);
  const sandbox = new WslDockerSandbox(settings.get().sandbox);
  const notifier = new CompositeNotifier([new ToastNotifier(), new ImNotifier(settings, secrets)]);
  const locks = new ResourceLockManager(storage.locks);
  const tasks = new TaskStoreService(storage.tasks, eventBus, undefined, storage.approvals);
  const evolution = new EvolutionService(ROOT_DIR, WORKSPACE_DIR, storage.evolution, sandbox, eventBus);
  const proactive = new ProactiveEngine(storage.proactive, memory, notifier, eventBus);
  const workstreamActivity = new WorkstreamActivityTracker({
    eventBus, artifacts: storage.artifacts, findWorkstreamByTaskId: (id) => storage.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  workstreamActivity.start();
  const workstreams = new WorkstreamService({
    memory, artifacts: storage.artifacts, tasks, proactive, skills: skillLoader,
    workstreamRepo: storage.workstreams, activity: workstreamActivity, messageRepo: storage.messages, eventBus,
  });
  tasks.reconcileOnStartup();
  const emailService = new EmailService(settings, secrets);
  const workstreamRuntime = new WorkstreamRuntime({
    workspaceDir: WORKSPACE_DIR, workstreams, activity: workstreamActivity, tasks, proactive, messageRepo: storage.messages,
    proactiveRepo: storage.proactive, sandbox: { name: sandbox.name, exec: (r) => taskLane.runSystemSandbox(r, 'monitor') }, email: emailService, artifacts: storage.artifacts, notifier, eventBus,
  });
  proactive.setWakeupHandler((w) => workstreamRuntime.onWakeup(w));
  workstreamRuntime.start(false);
  const browserLauncher = new LocalBrowserLauncher(WORKSPACE_DIR, undefined, () => settings.get().network.proxyUrl);
  const loginPrompts = new LoginPromptManager(browserLauncher, secrets, notifier, eventBus, undefined, settings);
  const chatContext = new ChatContextManager({
    messageRepo: storage.messages, maintenance: storage.maintenance,
    listWorkstreams: () => workstreams.listWorkstreams(),
    findWorkstreamByTaskId: (id) => storage.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  const approvalGate = new TaskApprovalGate(storage.tasks, storage.approvals, locks, notifier, eventBus, WORKSPACE_DIR, canonicalPath);
  const internalToolSpecs = createInternalToolSpecs(
    createInternalToolHandlers({
      workspaceDir: WORKSPACE_DIR, memory, tasks, sandbox, skillLoader, evolution, proactive, loginPrompts,
      email: emailService, contextLookup: chatContext, getActiveWorkstreamSlug: () => chatContext.getActiveWorkstreamSlug(),
      authorizeToolCall: (id, name, input) => approvalGate.authorizeToolCall(id, name, input), getTaskSignal: (id) => approvalGate.getTaskSignal(id),
    })
  );
  const mcpServer = new KithMcpServer(internalToolSpecs);
  await mcpServer.start();
  const observability = new LangfuseObserver(settings, secrets);
  const observabilityUi = new LangfuseUiAuth(settings, secrets);
  const oauthManager = new OAuthManager(WORKSPACE_DIR, settings);
  const engineRegistry = new EngineRegistry({
    acp: new AcpEngine(settings, secrets, (p, id) => oauthManager.resolveProfileHome(p, id)),
    'model-provider': new ModelProviderEngine(settings, secrets, internalToolSpecs),
  });
  const chatEngine = new RouterEngine('chat', settings, engineRegistry);
  const taskEngine = new RouterEngine('task', settings, engineRegistry);
  const chatLane = new ChatLane({
    chatRoDir, canonicalizePath: canonicalPath, workspaceDir: WORKSPACE_DIR, engine: chatEngine, capabilityServer: mcpServer, memory, tasks, billing,
    messageRepo: storage.messages, maintenance: storage.maintenance, eventBus, contextManager: chatContext,
    baseCapabilities: toCapabilityDescriptors(internalToolSpecs), prompts, observability,
    getDynamicCapabilities: () =>
      buildDynamicCapabilities({ externalMcps, skillLoader, localTools, formatWorkstreamsSummary: () => workstreams.formatActiveSummary(), settings, secrets }),
    getChatExternalMcps: () => externalMcps.getServersForLane('chat'),
    getPersona: () => settings.get().persona,
  });

  const unsubMemory = eventBus.on('memory.updated', (ev) => {
    if (ev.target === 'forget' || ev.detail.startsWith('reverted ')) void chatLane.resetSession('memory changed');
  });
  oauthManager.setOnAuthorized(async () => {
    await chatLane.resetSession('oauth completed');
    chatLane.warmUp();
  });
  const loginResume = new LoginResumeCoordinator({
    eventBus, wasLoginHandled: (id) => workstreamRuntime.wasLoginHandled(id), hasLoginWaiter: (site, scope) => workstreamRuntime.hasLoginWaiter(site, scope),
    sendChatMessage: (text, scopeId) => chatLane.sendMessage(text, { scopeId }),
  });
  loginResume.start();
  const taskCompletion = new TaskCompletionCoordinator({
    eventBus, outbox: storage.tasks, readArtifact: (file) => storage.maintenance.readArtifact(file),
    deliverWorkerReceipt: (receipt, raw) => {
      const scope = chatContext.recordTaskReceiptToScope(receipt);
      if (scope) chatLane.invalidateScope(scope);
      workstreamRuntime.onTaskCompleted(receipt, raw);
    },
    shouldAutoFollowup: (id) => tasks.inspectTask(id)?.kind !== 'workstream-step',
    onTaskFinished: () => localTools.invalidate(),
    sendSystemFollowup: (prompt, historyContent, { scopeId, taskId }) => chatLane.sendMessage(prompt, { scopeId, taskId, systemTrigger: true, historyContent }),
    deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: storage.messages, eventBus }, receipt, raw),
  });
  taskCompletion.start();
  const qqBotChannel = new QqBotChannel({ settings, secrets, sendMessage: (t) => chatLane.sendMessage(t, { scopeId: 'main' }), stopActive: () => chatLane.stopActive('main') });
  const qqQrBind = new QqQrBindManager({
    onBound: async (appId, secret) => {
      const cur = settings.get();
      const prev = cur.im.qqBot ?? DEFAULT_QQBOT_CONFIG;
      secrets.set(prev.appSecretName || 'QQBOT_APP_SECRET', secret);
      settings.update({ im: { ...cur.im, qqBot: { ...prev, enabled: true, mode: 'websocket', allowedOpenIds: prev.appId === appId ? prev.allowedOpenIds : [], appId } } });
      await qqBotChannel.reload();
    },
  });
  const weixinChannel = new WeixinChannel({
    workspaceDir: WORKSPACE_DIR, settings, secrets, sendMessage: (t, requestId) => chatLane.sendMessage(t, { scopeId: 'main', requestId }), stopActive: () => chatLane.stopActive('main'),
  });
  notifier.add(qqBotChannel);
  notifier.add(weixinChannel);
  const authService = new AuthService({
    settings, secrets, oauth: oauthManager,
    inspector: { inspectAuthStatus: (cfg, home) => inspectAuthStatus(cfg, secrets, undefined, home), probeUpstreamNetwork },
    onSessionReset: (reason) => chatLane.resetSession(reason),
    onWarmUp: () => chatLane.warmUp(),
    testChatConnection: () => chatEngine.testConnection!(),
    onSecretChanged: (key) => {
      if (key === (settings.get().im.qqBot?.appSecretName || 'QQBOT_APP_SECRET')) void qqBotChannel.reload();
    },
  });
  const taskLane = new TaskLaneManager({
    workspaceDir: WORKSPACE_DIR, canonicalizePath: canonicalPath, taskRepo: storage.tasks, approvalRepo: storage.approvals, locks,
    engine: taskEngine, sandbox, capabilityServer: mcpServer, externalMcps, skills: skillLoader,
    memory, billing, maintenance: storage.maintenance, notifier, eventBus, approvalGate, observability,
    taskToolNames: listTaskToolNames(internalToolSpecs),
    extraAllowedCwdRoots: [path.join(ROOT_DIR, '.kith-worktrees')],
    getLocalToolsSummary: () => localTools.formatSummary(),
    hooks: {
      enrichPrompt: (_t, p) => (_t.kind === 'workstream-step' && typeof p.project === 'string' && p.project.trim() ? [buildWorkstreamWorkerPrompt(p.project.trim(), { ...p, autonomy: workstreams.getWorkstreamMeta(p.project)?.autonomy ?? 'manual' })] : []),
      formatSummary: (_t, p, out) => (_t.kind === 'workstream-step' && typeof p.project === 'string' && p.project.trim() ? stripWorkstreamNextBlock(out) : out),
    },
  });
  taskLane.kick();
  const doctor = new DoctorService(settings, chatEngine, taskEngine, { name: sandbox.name, exec: (r) => taskLane.runSystemSandbox(r, 'doctor') }, storage.maintenance, locks);
  const signalWatcher = new SignalWatcher(settings.get().radar, async (sig) => {
    if ((await proactive.ingestSignal(sig)).accepted) workstreamRuntime.onExternalSignal(sig);
  });
  signalWatcher.start();
  const unsubChatDone = eventBus.on('chat.done', (ev) => proactive.onChatTurnFinished(ev.content));
  const unsubTaskDone = eventBus.on('task.completed', () => {
    void proactive.checkTransitionWindow().catch(() => console.warn('[kith] Wakeup deferred'));
  });
  const getStatus = () => ({ ...chatLane.getStatus(), activeLocks: locks.listActive() });
  routes.push(
    createChatTaskRoutes({
      chat: chatLane,
      tasks: {
        listProgressTasks: () => storage.tasks.listProgressTasks(),
        listTasks: (l) => tasks.listTasks(l), dispatchTask: (i) => tasks.dispatchTask(i),
        cancelTask: async (id) => ({ cancelled: await taskLane.cancelTask(id), task: tasks.inspectTask(id) }),
        getTaskTrace: (id) => { const t = tasks.inspectTask(id); return t ? workstreamActivity.readTaskTrace(t) : null; },
      },
      approvals: { listPending: () => storage.approvals.listPending(), resolve: (id, d, r) => taskLane.resolveApproval(id, d, r) },
      emergencyStopAll: async () => {
        const [cancelledTasks, chat] = await Promise.all([taskLane.emergencyStopAll(), chatLane.stopActive()]);
        return { stoppedChat: chat.stopped, cancelledTasks };
      },
      loginPrompts,
    }),
    createKnowledgeRoutes({
      memory, skills: skillLoader, artifacts: storage.artifacts,
      workstreams: {
        listWorkstreams: () => workstreams.listWorkstreams(), getWorkstreamDetail: (slug) => workstreams.getWorkstreamDetail(slug),
        createWorkstream: (i) => workstreams.createWorkstream(i), updateWorkstream: (slug, patch) => workstreamRuntime.updateAndResume(slug, patch),
        triggerWorkstream: (slug, note) => workstreamRuntime.triggerStep(slug, { source: 'user', summary: note?.trim() || '继续当前下一步并自主推进。', forceManual: true }),
        ingestWorkstreamEvent: (slug, input) => workstreamRuntime.ingestEvent(slug, input),
      },
    }),
    createOpsRoutes({
      proactive, evolution, billing, getStatus, maintenance: storage.maintenance,
      archive: storage.archive, doctor, backup, observability, observabilityUi,
    }),
    createAuthSettingsRoutes({
      settings, auth: authService, externalMcps, localTools,
      testEngineConnection: async (t) => (t === 'task' ? taskEngine.testConnection!() : chatEngine.testConnection!()),
      updateSettings: async (patch) => {
        const updated = settings.update(patch);
        signalWatcher.reload(updated.radar);
        await chatLane.resetSession('settings updated');
        if (patch.im?.qqBot !== undefined) void qqBotChannel.reload();
        if (patch.im?.weixin !== undefined) void weixinChannel.reload();
        return updated;
      },
      onMcpsSaved: () => { void chatLane.resetSession('mcp updated').then(() => chatLane.warmUp()); },
    }),
    createEmailRoutes({ settings, secrets, email: emailService }),
    createBrowserRoutes(new CdpLiveView(browserLauncher)),
    bindImChannelRoutes({ qqBot: qqBotChannel, qqQrBind, weixin: weixinChannel }),
  );
  ready = true;
  await qqBotChannel.start();
  await weixinChannel.start();
  console.log(`[kith] Web UI ready on http://127.0.0.1:${webChannel.getPort()}`);
  if (authService.getAuthStatus().authorized) chatLane.warmUp();
  const maintenanceTimer = setInterval(() => {
    try { storage.maintenance.runMaintenance(); storage.archive.archiveOlderThan(90); } catch {}
  }, 12 * 60 * 60 * 1000);
  maintenanceTimer.unref();
  const proactiveTimer = setInterval(() => {
    void proactive.checkTransitionWindow().catch(() => console.warn('[kith] Wakeup deferred'));
    void workstreamRuntime.tickMonitors().catch(() => console.warn('[kith] Monitor tick deferred'));
  }, 60_000);
  proactiveTimer.unref();
  const shutdown = async () => {
    for (const timer of [maintenanceTimer, proactiveTimer]) clearInterval(timer);
    for (const unsub of [unsubChatDone, unsubTaskDone, unsubMemory]) unsub();
    signalWatcher.stop();
    for (const svc of [taskCompletion, loginResume, workstreams, workstreamActivity, proactive, workstreamRuntime, loginPrompts, oauthManager, qqQrBind, browserLauncher]) svc.dispose();
    await Promise.all([webChannel.stop(), qqBotChannel.stop(), weixinChannel.stop(), taskLane.dispose(), chatLane.dispose(), mcpServer.stop(), engineRegistry.disposeAll()]);
    storage.close();
    releaseLease();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('[kith] Fatal startup error:', redactSecrets(err instanceof Error ? err.message : String(err)));
  process.exit(['EADDRINUSE', 'EBUSY'].includes(err?.code) ? 78 : 1);
});
