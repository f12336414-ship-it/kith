import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalBrowserLauncher } from './adapters/browser/local-browser-launcher.js';
import { createInternalToolSpecs, toCapabilityDescriptors } from './adapters/capabilities/internal-tools.js';
import { KithMcpServer } from './adapters/capabilities/kith-mcp-server.js';
import { ExternalMcpManager } from './adapters/capabilities/mcp-manager.js';
import { SkillLoader } from './adapters/capabilities/skill-loader.js';
import { CompositeNotifier, ImNotifier } from './adapters/channels/im-notifier.js';
import { QqBotChannel } from './adapters/channels/qqbot-channel.js';
import { QqQrBindManager } from './adapters/channels/qqbot-qr.js';
import { ToastNotifier } from './adapters/channels/toast-notifier.js';
import { WebChannel } from './adapters/channels/web-channel.js';
import { WeixinChannel } from './adapters/channels/weixin-channel.js';
import { AuthCoordinator } from './adapters/config/auth-coordinator.js';
import { OAuthManager } from './adapters/config/oauth-manager.js';
import { DEFAULT_QQBOT_CONFIG, SettingsStore } from './adapters/config/settings-store.js';
import { AcpEngine } from './adapters/engines/acp/acp-engine.js';
import { ModelProviderEngine } from './adapters/engines/llm/model-provider-engine.js';
import { RouterEngine } from './adapters/engines/router-engine.js';
import { LangfuseObserver } from './adapters/observability/langfuse-observer.js';
import { WslDockerSandbox } from './adapters/sandbox/wsl-docker-sandbox.js';
import { SecretsStore } from './adapters/secrets/secrets-store.js';
import { SignalWatcher } from './adapters/signals/signal-watcher.js';
import { SqliteArchive } from './adapters/storage/sqlite-archive.js';
import { SqliteProactiveStore } from './adapters/storage/sqlite-proactive-store.js';
import { SqliteRuntimeStore } from './adapters/storage/sqlite-runtime-store.js';
import { SqliteStore } from './adapters/storage/sqlite-store.js';
import { WorkspaceBackup } from './adapters/storage/workspace-backup.js';
import type { WebChannelHandlers } from './contracts/ports.js';
import { BillingService } from './domain/billing/billing-service.js';
import { EvolutionService } from './domain/evolution/evolution-service.js';
import { MemoryService } from './domain/memory/memory-service.js';
import { PromptLoader } from './domain/memory/prompt-loader.js';
import { EventBus } from './kernel/event-bus.js';
import { ChatLane } from './runtime/chat-lane.js';
import { DoctorService } from './runtime/doctor.js';
import { LoginPromptManager } from './runtime/login-prompt-manager.js';
import { ProactiveEngine } from './runtime/proactive.js';
import { ResourceLockManager } from './runtime/resource-lock.js';
import { TaskLaneManager } from './runtime/task-lane.js';
import { TaskStoreService } from './runtime/task-store-service.js';
import { createInternalToolHandlers, WorkspaceCoordinator } from './runtime/workspace-coordinator.js';
import { buildWorkstreamWorkerPrompt, stripWorkstreamNextBlock } from './runtime/workstream-protocol.js';
import { WorkstreamRuntime } from './runtime/workstream-runtime.js';
import { WorkstreamService } from './runtime/workstream-service.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_DIR = process.env.KITH_WORKSPACE_DIR ? path.resolve(process.env.KITH_WORKSPACE_DIR) : path.join(ROOT_DIR, 'workspace');
const WEB_DIR = path.join(ROOT_DIR, 'web');

async function bootstrap(): Promise<void> {
  const eventBus = new EventBus();
  const store = new SqliteStore(path.join(WORKSPACE_DIR, 'kith.db'), WORKSPACE_DIR);
  const runtimeStore = new SqliteRuntimeStore(store.getRawDb());
  const proactiveStore = new SqliteProactiveStore(store.getRawDb());
  const archiver = new SqliteArchive(store.getRawDb(), WORKSPACE_DIR);
  const backup = new WorkspaceBackup(WORKSPACE_DIR);

  const memory = new MemoryService(WORKSPACE_DIR, store, eventBus);
  memory.init();
  const prompts = new PromptLoader(WORKSPACE_DIR);
  prompts.init();

  const chatRoDir = path.join(WORKSPACE_DIR, 'sandbox', 'chat-ro');
  fs.mkdirSync(chatRoDir, { recursive: true });

  const settings = new SettingsStore(WORKSPACE_DIR);
  const secrets = new SecretsStore(WORKSPACE_DIR);
  const billing = new BillingService(store);
  const externalMcps = new ExternalMcpManager(WORKSPACE_DIR, secrets);
  const skillLoader = new SkillLoader(WORKSPACE_DIR);
  const sandbox = new WslDockerSandbox(settings.get().sandbox);
  const notifier = new CompositeNotifier([new ToastNotifier(), new ImNotifier(settings, secrets)]);
  const locks = new ResourceLockManager(runtimeStore);
  const tasks = new TaskStoreService(store, eventBus);
  const evolution = new EvolutionService(ROOT_DIR, WORKSPACE_DIR, proactiveStore, sandbox, eventBus);
  const proactive = new ProactiveEngine(proactiveStore, memory, notifier, eventBus);
  const workstreams = new WorkstreamService(memory, store, tasks, proactive, skillLoader, eventBus);
  tasks.reconcileOnStartup();

  const workstreamRuntime = new WorkstreamRuntime(WORKSPACE_DIR, workstreams, tasks, proactive, proactiveStore, sandbox, notifier, eventBus);
  proactive.setWakeupHandler((w) => workstreamRuntime.onWakeup(w));
  workstreamRuntime.start();

  const browserLauncher = new LocalBrowserLauncher(WORKSPACE_DIR, undefined, () => settings.get().network.proxyUrl);
  const loginPrompts = new LoginPromptManager(browserLauncher, secrets, notifier, eventBus, undefined, settings);
  const internalToolSpecs = createInternalToolSpecs(
    createInternalToolHandlers({ memory, tasks, sandbox, skillLoader, evolution, proactive, loginPrompts })
  );
  const mcpServer = new KithMcpServer(internalToolSpecs);
  await mcpServer.start();

  const observability = new LangfuseObserver(settings, secrets);
  const oauthManager = new OAuthManager(WORKSPACE_DIR, settings);
  const acpEngine = new AcpEngine(settings, secrets, (p, id) => oauthManager.resolveProfileHome(p, id));
  const modelProviderEngine = new ModelProviderEngine(settings, secrets, internalToolSpecs);
  const chatEngine = new RouterEngine('chat', settings, acpEngine, modelProviderEngine);
  const taskEngine = new RouterEngine('task', settings, acpEngine, modelProviderEngine);

  let coordinator: WorkspaceCoordinator;
  const chatLane = new ChatLane({
    chatRoDir,
    engine: chatEngine,
    capabilityServer: mcpServer,
    memory,
    tasks,
    billing,
    messageRepo: store,
    maintenance: store,
    eventBus,
    baseCapabilities: toCapabilityDescriptors(internalToolSpecs),
    prompts,
    observability,
    getDynamicCapabilities: () => coordinator.buildDynamicCapabilities(),
    getChatExternalMcps: () => externalMcps.getServersForLane('chat'),
    getPersona: () => settings.get().persona,
  });

  oauthManager.setOnAuthorized(async () => {
    await chatLane.resetSession('oauth completed');
    chatLane.warmUp();
  });

  coordinator = new WorkspaceCoordinator({
    memory, proactive, externalMcps, skillLoader, workstreams, workstreamRuntime, settings, secrets, chatLane, eventBus,
  });
  coordinator.start();

  const qqBotChannel = new QqBotChannel({ settings, secrets, sendMessage: (t) => chatLane.sendMessage(t), stopActive: () => chatLane.stopActive() });
  const qqQrBind = new QqQrBindManager({
    onBound: async (appId, secret) => {
      const cur = settings.get();
      const prev = cur.im.qqBot ?? DEFAULT_QQBOT_CONFIG;
      secrets.set(prev.appSecretName || 'QQBOT_APP_SECRET', secret);
      settings.update({ im: { ...cur.im, qqBot: { ...prev, enabled: true, mode: 'websocket', appId } } });
      qqBotChannel.armOwnerAutoPair();
      await qqBotChannel.reload();
    },
  });
  const weixinChannel = new WeixinChannel({ workspaceDir: WORKSPACE_DIR, settings, secrets, sendMessage: (t) => chatLane.sendMessage(t), stopActive: () => chatLane.stopActive() });
  notifier.add(qqBotChannel);
  notifier.add(weixinChannel);

  const authCoordinator = new AuthCoordinator({
    settings, secrets, oauthManager, testChatConnection: () => chatEngine.testConnection!(),
    onSessionReset: async (reason, warm) => {
      await chatLane.resetSession(reason);
      if (warm) chatLane.warmUp();
    },
  });

  const taskLane = new TaskLaneManager(
    WORKSPACE_DIR, store, runtimeStore, locks, taskEngine, sandbox,
    mcpServer, externalMcps, skillLoader, memory, billing, store, notifier, eventBus,
    {
      enrichPrompt: (_t, payload) =>
        typeof payload.project === 'string' && payload.project.trim()
          ? [buildWorkstreamWorkerPrompt(payload.project.trim(), payload)]
          : [],
      formatSummary: (_t, payload, rawOutput) =>
        typeof payload.project === 'string' && payload.project.trim()
          ? stripWorkstreamNextBlock(rawOutput)
          : rawOutput,
    }
  );
  taskLane.kick();

  const doctor = new DoctorService(settings, chatEngine, taskEngine, sandbox, store, locks);
  const signalWatcher = new SignalWatcher(settings.get().radar, async (sig) => {
    if ((await proactive.ingestSignal(sig)).accepted) workstreamRuntime.onExternalSignal(sig);
  });
  signalWatcher.start();

  const unsubChatDone = eventBus.on('chat.done', (ev) => proactive.onChatTurnFinished(ev.content));
  const unsubTaskDone = eventBus.on('task.completed', () => {
    void proactive.checkTransitionWindow();
  });

  const reloadQqIfSecretMatches = (key: string) => {
    const targetKey = settings.get().im.qqBot?.appSecretName || 'QQBOT_APP_SECRET';
    if (key === targetKey) void qqBotChannel.reload();
  };

  const webHandlers: WebChannelHandlers = {
    ...coordinator.getWebHandlers(),
    ...authCoordinator.getWebHandlers(),
    ...qqBotChannel.getWebHandlers(qqQrBind),
    ...weixinChannel.getWebHandlers(),
    setSecret: async (k, v) => {
      await authCoordinator.setSecret(k, v);
      reloadQqIfSecretMatches(k);
    },
    removeSecret: async (k) => {
      await authCoordinator.removeSecret(k);
      reloadQqIfSecretMatches(k);
    },
    getHistory: (l) => chatLane.getHistory(l),
    sendMessage: async (t) => ({ messageId: (await chatLane.sendMessage(t)).messageId }),
    stopActive: () => chatLane.stopActive(),
    emergencyStopAll: async () => ({
      stoppedChat: (await chatLane.stopActive()).stopped,
      cancelledTasks: await taskLane.emergencyStopAll(),
    }),
    listTasks: (l) => tasks.listTasks(l),
    dispatchTask: async (i) => tasks.dispatchTask(i),
    cancelTask: async (id) => {
      await taskLane.cancelTask(id);
      return { cancelled: true, task: tasks.inspectTask(id) };
    },
    readArtifact: (rel) => store.readArtifact(rel),
    readArtifactBinary: (rel) => store.readArtifactBinary(rel),
    listApprovals: () => runtimeStore.listPending(),
    resolveApproval: (id, d, r) => taskLane.resolveApproval(id, d, r),
    listEvolutionRuns: () => evolution.listRuns(),
    createL1Skill: async (n, d, s, c) => evolution.applyL1Skill(n, d, s, c),
    approveL3Run: async (id) => evolution.approveAndMergeL3(id),
    rejectL3Run: async (id) => evolution.rejectL3Run(id),
    getUsageSummary: () => billing.summary(),
    runMaintenance: () => store.runMaintenance(),
    runArchive: (days) => archiver.archiveOlderThan(days ?? 90),
    getSettings: () => settings.get(),
    updateSettings: async (patch) => {
      const updated = settings.update(patch);
      signalWatcher.reload(updated.radar);
      await chatLane.resetSession('settings updated');
      if (patch.im?.qqBot !== undefined) void qqBotChannel.reload();
      if (patch.im?.weixin !== undefined) void weixinChannel.reload();
      return updated;
    },
    testObservability: () => observability.testConnection(),
    openObservabilityUrl: (host, targetPath) => observability.createAutoLoginRedirect(host, targetPath),
    listLoginRequests: () => loginPrompts.listPending(),
    createLoginRequest: (input) => loginPrompts.request(input),
    relaunchLoginBrowser: (id) => loginPrompts.relaunchBrowser(id),
    completeLoginRequest: (id, input) => loginPrompts.complete(id, input),
    cancelLoginRequest: (id) => loginPrompts.cancel(id),
    testEngineConnection: async (target) => (target === 'task' ? taskEngine.testConnection!() : chatEngine.testConnection!()),
    listExternalMcps: () => externalMcps.listConfigs(),
    saveExternalMcps: (servers) => {
      externalMcps.saveConfigs(servers);
      void chatLane.resetSession('mcp updated').then(() => chatLane.warmUp());
    },
    runDoctor: () => doctor.run(),
    exportBackup: () => backup.exportWorkspaceArchive(),
    getStatus: () => ({ ...chatLane.getStatus(), activeLocks: locks.listActive() }),
  };

  const webChannel = new WebChannel(WEB_DIR, webHandlers, eventBus);
  await webChannel.start();
  await qqBotChannel.start();
  await weixinChannel.start();
  console.log(`[kith] Web UI ready on http://127.0.0.1:${webChannel.getPort()}`);
  if (authCoordinator.getAuthStatus().authorized) chatLane.warmUp();

  const maintenanceTimer = setInterval(() => {
    try {
      store.runMaintenance();
      archiver.archiveOlderThan(90);
    } catch {}
  }, 12 * 60 * 60 * 1000);
  maintenanceTimer.unref();

  const proactiveTimer = setInterval(() => {
    void proactive.checkTransitionWindow();
    void workstreamRuntime.tickMonitors();
  }, 60_000);
  proactiveTimer.unref();

  const shutdown = async () => {
    for (const timer of [maintenanceTimer, proactiveTimer]) clearInterval(timer);
    for (const unsub of [unsubChatDone, unsubTaskDone]) unsub();
    signalWatcher.stop();
    for (const svc of [coordinator, workstreams, proactive, workstreamRuntime, loginPrompts, oauthManager, qqQrBind]) svc.dispose();
    await Promise.all([webChannel.stop(), qqBotChannel.stop(), weixinChannel.stop(), taskLane.dispose(), chatLane.dispose(), mcpServer.stop(), acpEngine.dispose(), modelProviderEngine.dispose()]);
    store.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('[kith] Fatal startup error:', err);
  process.exit(1);
});
