import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KithMcpServer } from './adapters/capabilities/kith-mcp-server.js';
import { ExternalMcpManager } from './adapters/capabilities/mcp-manager.js';
import { SkillLoader } from './adapters/capabilities/skill-loader.js';
import { CompositeNotifier, ImNotifier } from './adapters/channels/im-notifier.js';
import { ToastNotifier } from './adapters/channels/toast-notifier.js';
import { WebChannel } from './adapters/channels/web-channel.js';
import { SettingsStore } from './adapters/config/settings-store.js';
import { inspectAuthStatus, probeUpstreamNetwork } from './adapters/config/auth-inspector.js';
import { OAuthManager } from './adapters/config/oauth-manager.js';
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
import type { InternalToolHandlers, WebChannelHandlers } from './contracts/ports.js';
import { BillingService } from './domain/billing/billing-service.js';
import { EvolutionService } from './domain/evolution/evolution-service.js';
import { MemoryService } from './domain/memory/memory-service.js';
import { EventBus } from './kernel/event-bus.js';
import { ChatLane } from './runtime/chat-lane.js';
import { DoctorService } from './runtime/doctor.js';
import { ProactiveEngine } from './runtime/proactive.js';
import { ResourceLockManager } from './runtime/resource-lock.js';
import { TaskLaneManager } from './runtime/task-lane.js';
import { TaskStoreService } from './runtime/task-store-service.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE_DIR = process.env.KITH_WORKSPACE_DIR ? path.resolve(process.env.KITH_WORKSPACE_DIR) : path.join(ROOT_DIR, 'workspace');
const WEB_DIR = path.join(ROOT_DIR, 'web');
const KNOWN_SECRET_KEYS = [
  'GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY',
  'FEISHU_WEBHOOK_URL', 'TELEGRAM_BOT_TOKEN', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY',
];

async function bootstrap(): Promise<void> {
  const eventBus = new EventBus();
  const store = new SqliteStore(path.join(WORKSPACE_DIR, 'kith.db'), WORKSPACE_DIR);
  const runtimeStore = new SqliteRuntimeStore(store.getRawDb());
  const proactiveStore = new SqliteProactiveStore(store.getRawDb());
  const archiver = new SqliteArchive(store.getRawDb(), WORKSPACE_DIR);
  const backup = new WorkspaceBackup(WORKSPACE_DIR);

  const memory = new MemoryService(WORKSPACE_DIR, store, eventBus);
  memory.init();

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
  tasks.reconcileOnStartup();

  let taskLaneRef: TaskLaneManager | null = null;
  const toolHandlers: InternalToolHandlers = {
    memorySearch: async (query, limit) => memory.search(query, limit),
    memorySave: async (input) => {
      if (input.target === 'core') { memory.writeCore(input.content, input.reason ?? 'agent update'); return { ok: true, detail: 'Updated core.md' }; }
      if (input.target === 'project') { memory.writeProject(input.projectName || input.summary || 'default', input.content); return { ok: true, detail: `Saved project ${input.projectName || input.summary || 'default'}` }; }
      if (input.target === 'inbox') { memory.appendInbox(input.content, input.reason ?? 'agent draft'); return { ok: true, detail: 'Appended to inbox.md' }; }
      const lesson = memory.upsertLesson({ scope: input.scope ?? 'general', summary: input.summary ?? input.content.slice(0, 80), detail: input.content });
      return { ok: true, detail: `Saved lesson ${lesson.id} (hits=${lesson.hitCount})` };
    },
    dispatchTask: async (input) => tasks.dispatchTask(input),
    inspectTask: async (taskId) => tasks.inspectTask(taskId),
    cancelTask: async (taskId) => { if (taskLaneRef) await taskLaneRef.cancelTask(taskId); return tasks.cancelTask(taskId); },
    sandboxExec: async (req) => sandbox.exec(req),
    skillRead: async (id) => skillLoader.readSkill(id),
    skillSave: async (i) => evolution.applyL1Skill(i.name, i.description, i.scope, i.content),
    registerL2Tool: async (i) => evolution.validateAndRegisterL2Tool(i.toolName, i.scriptFilename, i.scriptContent, i.testCommand),
    scheduleWakeup: async (i) => { proactive.scheduleWakeup(i); return { ok: true, topicKey: i.topicKey, wakeAtIso: i.wakeAtIso }; },
  };

  const mcpServer = new KithMcpServer(toolHandlers);
  await mcpServer.start();

  let chatLaneRef: ChatLane | null = null;
  const observability = new LangfuseObserver(settings, secrets);
  const oauthManager = new OAuthManager(WORKSPACE_DIR, settings, async () => {
    await chatLaneRef?.resetSession('oauth completed');
    chatLaneRef?.warmUp();
  });
  const acpEngine = new AcpEngine(settings, secrets, (preset, profileId) => oauthManager.resolveProfileHome(preset, profileId));
  const modelProviderEngine = new ModelProviderEngine(settings, secrets, toolHandlers);
  const chatEngine = new RouterEngine('chat', settings, acpEngine, modelProviderEngine);
  const taskEngine = new RouterEngine('task', settings, acpEngine, modelProviderEngine);

  const chatLane = new ChatLane(
    WORKSPACE_DIR, chatEngine, mcpServer, memory, tasks, billing, store, store, eventBus, undefined, observability,
    () => {
      const mcps = externalMcps.listConfigs();
      const mcpDesc = mcps.length
        ? mcps.map((m) => `${m.name} (${m.transport}, ${m.enabled ? 'enabled' : 'disabled'}, ${m.transport === 'stdio' ? m.command : m.url})`).join('; ')
        : '暂未配置任何外部 MCP（未接入 browser-use / playwright 等外部浏览器工具）';
      const skills = skillLoader.listSkills().map((s) => `${s.id}:${s.name}`).join(', ') || 'none';
      return [
        { id: 'external_mcp_status', lane: 'task', summary: `外部 MCP: ${mcpDesc}` },
        { id: 'loaded_skills', lane: 'task', summary: `Skills: ${skills}` },
      ];
    },
    () => externalMcps.getServersForLane('chat')
  );
  chatLaneRef = chatLane;
  const taskLane = new TaskLaneManager(
    WORKSPACE_DIR, store, runtimeStore, locks, taskEngine, sandbox,
    mcpServer, externalMcps, skillLoader, memory, billing, store, notifier, eventBus
  );
  taskLaneRef = taskLane;
  taskLane.kick();

  const doctor = new DoctorService(settings, chatEngine, taskEngine, sandbox, store, locks);
  const signalWatcher = new SignalWatcher(settings.get().radar, async (sig) => { await proactive.ingestSignal(sig); });
  signalWatcher.start();

  const unsubChatDone = eventBus.on('chat.done', (ev) => proactive.onChatTurnFinished(ev.content));
  const unsubTaskDone = eventBus.on('task.completed', () => { void proactive.checkTransitionWindow(); });

  const webHandlers: WebChannelHandlers = {
    getHistory: (limit) => chatLane.getHistory(limit),
    sendMessage: (text) => chatLane.sendMessage(text),
    stopActive: () => chatLane.stopActive(),
    emergencyStopAll: async () => ({ stoppedChat: (await chatLane.stopActive()).stopped, cancelledTasks: await taskLane.emergencyStopAll() }),
    listTasks: (limit) => tasks.listTasks(limit),
    dispatchTask: async (input) => tasks.dispatchTask(input),
    cancelTask: async (taskId) => { await taskLane.cancelTask(taskId); return { cancelled: true, task: tasks.inspectTask(taskId) }; },
    readArtifact: (rel) => store.readArtifact(rel),
    listApprovals: () => runtimeStore.listPending(),
    resolveApproval: (id, decision, reason) => taskLane.resolveApproval(id, decision, reason),
    getCoreMemory: () => memory.readCore(),
    saveCoreMemory: (content, reason) => memory.writeCore(content, reason),
    getInboxMemory: () => memory.readInbox(),
    listProjects: () => memory.listProjects(),
    readProject: (name) => memory.readProject(name),
    writeProject: (name, content) => memory.writeProject(name, content),
    searchMemory: async (query, limit) => memory.search(query, limit),
    listLessons: (scope) => memory.listLessons(scope),
    deleteLesson: (id) => memory.deleteLesson(id),
    forgetTopic: async (topic) => memory.forget(topic),
    listMemoryHistory: (limit) => memory.listHistory(limit),
    getMemoryDiff: (hash) => memory.getDiff(hash),
    revertMemoryCommit: (hash) => memory.revertCommit(hash),
    listSkills: () => skillLoader.listSkills(),
    readSkill: (id) => skillLoader.readSkill(id),
    listProactive: () => proactive.listState(),
    ingestSignal: (signal) => proactive.ingestSignal(signal),
    ackProactive: (topicKey, outcome) => proactive.recordFeedback(topicKey, outcome),
    listEvolutionRuns: () => evolution.listRuns(),
    createL1Skill: async (name, description, scope, content) => evolution.applyL1Skill(name, description, scope, content),
    approveL3Run: async (runId) => evolution.approveAndMergeL3(runId),
    rejectL3Run: async (runId) => evolution.rejectL3Run(runId),
    getUsageSummary: () => billing.summary(),
    runMaintenance: () => store.runMaintenance(),
    runArchive: (days) => archiver.archiveOlderThan(days ?? 90),
    getSettings: () => settings.get(),
    updateSettings: async (patch) => {
      const updated = settings.update(patch);
      signalWatcher.reload(updated.radar);
      await chatLane.resetSession('settings updated');
      return updated;
    },
    detectClis: () => settings.detectAcpClis(),
    getAuthStatus: () => {
      const cur = settings.get();
      return inspectAuthStatus(cur, secrets, undefined, oauthManager.resolveProfileHome(cur.acp.preset, cur.acp.profileId));
    },
    authorizeAndTest: async (input) => {
      if (input.apiKey?.key?.trim() && input.apiKey?.value?.trim()) {
        secrets.set(input.apiKey.key.trim(), input.apiKey.value.trim());
      }
      const cur = settings.get();
      const updated = settings.update({
        chatEngine: input.chatEngine ?? cur.chatEngine,
        taskEngine: input.taskEngine ?? cur.taskEngine,
        acp: input.acp ? { ...cur.acp, ...input.acp } : cur.acp,
        modelProvider: input.modelProvider ? { ...cur.modelProvider, ...input.modelProvider } : cur.modelProvider,
        network: input.network ? { ...cur.network, ...input.network } : cur.network,
        observability: input.observability ? { ...cur.observability, ...input.observability } : cur.observability,
      });
      await chatLane.resetSession('authorized');
      const test = await chatEngine.testConnection!();
      if (test.ok) chatLane.warmUp();
      return {
        settings: updated,
        authStatus: inspectAuthStatus(updated, secrets, undefined, oauthManager.resolveProfileHome(updated.acp.preset, updated.acp.profileId)),
        clis: settings.detectAcpClis(),
        secrets: secrets.listMasked([...KNOWN_SECRET_KEYS, updated.modelProvider.apiKeySecretName]),
        test,
      };
    },
    listAuthProfiles: (preset) => {
      const cur = settings.get();
      const p = preset ?? cur.acp.preset;
      return oauthManager.listProfiles(p, cur.acp.preset === p ? cur.acp.profileId : 'default');
    },
    startOAuthFlow: (input) => oauthManager.startFlow(input),
    getOAuthFlow: (flowId) => oauthManager.getFlow(flowId),
    submitOAuthCode: (flowId, code) => oauthManager.submitCode(flowId, code),
    cancelOAuthFlow: (flowId) => oauthManager.cancelFlow(flowId),
    selectAuthProfile: async (preset, profileId) => {
      const cur = settings.get();
      const updated = settings.update({
        chatEngine: 'acp',
        acp: { ...cur.acp, preset, profileId, authMethod: preset === 'gemini' ? 'oauth-personal' : '' },
      });
      await chatLane.resetSession('profile switched');
      chatLane.warmUp();
      return {
        settings: updated,
        authStatus: inspectAuthStatus(updated, secrets, undefined, oauthManager.resolveProfileHome(preset, profileId)),
        profiles: oauthManager.listProfiles(preset, profileId),
      };
    },
    deleteAuthProfile: (preset, profileId) => {
      const deleted = oauthManager.deleteProfile(preset, profileId);
      const cur = settings.get();
      return { deleted, profiles: oauthManager.listProfiles(preset, cur.acp.preset === preset ? cur.acp.profileId : 'default') };
    },
    probeNetwork: (proxyUrl) => probeUpstreamNetwork(proxyUrl ?? settings.get().network.proxyUrl),
    testObservability: () => observability.testConnection(),
    listMaskedSecrets: () => secrets.listMasked([...KNOWN_SECRET_KEYS, settings.get().modelProvider.apiKeySecretName]),
    setSecret: async (k, v) => { secrets.set(k, v); await chatLane.resetSession('secret updated'); },
    removeSecret: async (k) => { secrets.remove(k); await chatLane.resetSession('secret removed'); },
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
  console.log(`[kith] Web UI ready on http://127.0.0.1:${webChannel.getPort()}`);
  if (webHandlers.getAuthStatus().authorized) chatLane.warmUp();

  const maintenanceTimer = setInterval(() => { try { store.runMaintenance(); archiver.archiveOlderThan(90); } catch {} }, 12 * 60 * 60 * 1000);
  maintenanceTimer.unref();
  const proactiveTimer = setInterval(() => { void proactive.checkTransitionWindow(); }, 60_000);
  proactiveTimer.unref();

  const shutdown = async () => {
    clearInterval(maintenanceTimer);
    clearInterval(proactiveTimer);
    unsubChatDone();
    unsubTaskDone();
    signalWatcher.stop();
    proactive.dispose();
    oauthManager.dispose();
    await webChannel.stop();
    await taskLane.dispose();
    await chatLane.dispose();
    await mcpServer.stop();
    await acpEngine.dispose();
    await modelProviderEngine.dispose();
    store.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

void bootstrap().catch((err) => { console.error('[kith] fatal startup error:', err); process.exit(1); });
