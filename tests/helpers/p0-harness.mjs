import {scheduledTaskState} from '../../dist/runtime/workstreams/scheduled-task-state.js';
import {runContextSearch,runContextExpand} from '../../dist/runtime/sessions/chat-context-lookup.js';
import {taskExecutionSlice} from '../../dist/runtime/workstreams/workstream-task-contract.js';
import { MemoryConstraintGuard } from '../../dist/runtime/memory/memory-constraint-guard.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createInternalToolSpecs } from '../../dist/adapters/capabilities/internal-tools.js';
import { createMonitorScriptReader } from '../../dist/adapters/capabilities/monitor-script-reader.js';
import { SkillLoader } from '../../dist/adapters/capabilities/skill-loader.js';
import { CompositeNotifier } from '../../dist/adapters/channels/im-notifier.js';
import { createChatTaskRoutes } from '../../dist/adapters/channels/web-routes-chat-tasks.js';
import { createMonitoringRoutes } from '../../dist/adapters/channels/web-routes-monitoring.js';
import { SettingsStore } from '../../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../../dist/adapters/secrets/secrets-store.js';
import { createDefaultDiscoveryCollectors } from '../../dist/adapters/signals/discovery-collectors.js';
import { createSqliteStorage } from '../../dist/adapters/storage/sqlite-database.js';
import { parseWorkstreamScopeSlug } from '../../dist/contracts/context-types.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../../dist/contracts/discovery-types.js';
import { parseFrontmatter } from '../../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../../dist/domain/memory/memory-service.js';
import { EventBus } from '../../dist/kernel/event-bus.js';
import { DiscoveryService } from '../../dist/runtime/discovery-service.js';
import { buildCreationDispatchContext, createPrivateShareDeliveryHooks } from '../../dist/runtime/discovery-wiring.js';
import { ExternalActionGuard } from '../../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../../dist/runtime/internal-tool-handlers.js';
import { ProactiveEngine } from '../../dist/runtime/proactive.js';
import { ResourceLockManager } from '../../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../../dist/runtime/permissions/task-approval-gate.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from '../../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../../dist/runtime/workstreams/workstream-service.js';

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p0-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

/** Execute a callback with a temporary SQLite trigger installed to inject exact write faults. */
export async function withSqliteFault(dbPath, triggerName, createSql, fn) {
  const db = new DatabaseSync(dbPath);
  db.exec(createSql);
  db.close();
  try {
    return await fn();
  } finally {
    const clean = new DatabaseSync(dbPath);
    try { clean.exec(`DROP TRIGGER IF EXISTS ${triggerName};`); } finally { clean.close(); }
  }
}

export async function invokeRoute(routeModule, method, pathname, body, query = '', ownerSessionKey) {
  let statusCode = 0;
  let payload = null;
  const handled = await routeModule.handle({
    method, ownerSessionKey,
    url: new URL(`http://127.0.0.1${pathname}${query ? `?${query}` : ''}`),
    readJson: async () => body ?? {},
    sendJson: (code, data) => { statusCode = code; payload = data; },
  });
  return { handled, statusCode, payload };
}

/** Boot a production-wired Kith runtime backed by real SQLite v15 with crash/reopen support. */
export function bootP0Harness(ws, opts = {}) {
  const dbPath = path.join(ws, 'kith.db');
  let nowMs = opts.initialNowMs ?? Date.parse('2026-12-15T10:00:00.000Z');
  const deliveries = opts.deliveries ?? [];
  const sandboxCalls = opts.sandboxCalls ?? [];

  function startInstance() {
    const bus = new EventBus();
    const store = createSqliteStorage(dbPath, ws);
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const skills = new SkillLoader(ws, parseFrontmatter);
    const locks = new ResourceLockManager(store.locks, 5000);
    const channelTargets = opts.channels ?? [
      { destination: () => 'desktop', notify: async (t, b, u) => { deliveries.push({ target: 'desktop', t, b, u }); } },
    ];
    const notifier = new CompositeNotifier(channelTargets);
    const isStopped = () => store.schedulerControl.getControlState().state === 'stopped';

    const lifecycle = new TaskLifecycleService(store.tasks);
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, opts.pinModel, {
      workstreams: store.workstreams,
      actionRepo: store.actions,
      schedulerControl: store.schedulerControl,
      locks,
      lifecycle,
    });
    const proactive = new ProactiveEngine(store.proactive, mem, notifier, bus, undefined, undefined, isStopped);
    const activity = new WorkstreamActivityTracker({
      eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
    });
    activity.start();
    const workstreams = new WorkstreamService({
      memory: mem, artifacts: store.artifacts, tasks, proactive, skills,
      workstreamRepo: store.workstreams, actionRepo: store.actions,
      monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
      activity, messageRepo: store.messages, eventBus: bus,
    });
    tasks.reconcileOnStartup();

    const sandbox = opts.sandbox ?? {
      name: 'p0-stub-sandbox',
      async exec(req) {
        sandboxCalls.push(req);
        if (opts.onSandboxExec) return opts.onSandboxExec(req);
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: false, events: [] }), stderr: '', timedOut: false };
      },
    };
    let taskLane;
    const workstreamRuntime = new WorkstreamRuntime({
      workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, lifecycle, actionRepo: store.actions,
      monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
      schedulerControl: store.schedulerControl, readToolScript: createMonitorScriptReader(ws),
      proactive, messageRepo: store.messages, schedule: store.schedule, proactiveRepo: store.proactive,
      email: opts.email, eventBus: bus,
      sandbox: { name: sandbox.name, exec: (r) => taskLane.runSystemSandbox(r, 'monitor') },
      retryBaseMs: opts.retryBaseMs ?? 15,
    });
    proactive.setWakeupHandler((w) => workstreamRuntime.onWakeup(w));

    const gate = new TaskApprovalGate(
      store.tasks, store.approvals, locks, notifier, bus, ws, undefined,
      {
        getNotices: () => settings.get().approvalNotices ?? [],
        checkMemoryConstraint: i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i),
        isTaskPlanActive: task=>{ const slice=taskExecutionSlice(task); const live=workstreams.getWorkContext(parseWorkstreamScopeSlug(task.scopeId)??''); return scheduledTaskState(task,{events:store.events,monitors:store.monitors})==='active' && Boolean(slice&&live&&slice.goalId===task.scopeId&&(JSON.parse(task.payloadJson).recoveryMode==='reconcile_readonly'||!slice.planBodyRevision||live.bodyRevision===slice.planBodyRevision)); },
        journal: store.journal,
        lookup: (id) => store.actions.getById(id),
        autonomy: (id) => store.workstreams.getBySlug(parseWorkstreamScopeSlug(id) ?? '')?.autonomy,
        workstreamStatus: (id) => store.workstreams.getBySlug(parseWorkstreamScopeSlug(id) ?? '')?.status,
      },
      lifecycle,
    );
    const actionGuard = new ExternalActionGuard({ repo: store.actions, eventBus: bus, notifier });
    actionGuard.reconcileOnStartup();
    actionGuard.start();

    const discovery = new DiscoveryService({
      repo: store.discovery,
      getSettings: () => settings.get().discovery ?? DEFAULT_DISCOVERY_SETTINGS,
      collectors: createDefaultDiscoveryCollectors({ fetchImpl: opts.fetchImpl }),
      messageRepo: store.messages, eventBus: bus, notifier,
      enqueuePrivateNotice: (o) => proactive.enqueuePrivateNotice(o),
      dispatchResearchTask: (input) => tasks.dispatchTask(input, undefined, {
        origin: 'discovery', readOnly: true, denyPlatformWrites: true, allowDiscoveryReadOnly: true,
      }),
      dispatchCreationTask: (input, persist) => tasks.dispatchTask(input, undefined, buildCreationDispatchContext(ws, input, persist)),
      getWorkstreamAutonomy: (s) => store.workstreams.getBySlug(s)?.autonomy,
      hashArtifact: (rel) => store.artifacts.hashArtifact?.(rel) ?? null,
      inspectArtifact: (rel) => store.artifacts.inspectArtifact?.(rel) ?? null,
    });
    proactive.setPrivateDeliveryHooks(createPrivateShareDeliveryHooks({ repo: store.discovery, getSettings: () => discovery.getSettings() }));

    const handlers = createInternalToolHandlers({
      workspaceDir: ws, workstreams, memory: mem, tasks, sandbox, skillLoader: skills,
      evolution: { listRuns: () => [], runSelfHeal: async () => ({}) },
      proactive, loginPrompts: { requestLogin: async () => ({ ok: false }) },
      cancelTask: (id, caller) => taskLane.cancelTask(id, caller),
      actionGuard, monitorRepo: store.monitors, subscriptionRepo: store.subscriptions,
      contextLookup:{searchContext:i=>runContextSearch(store.messages,'main',i),expandContext:i=>runContextExpand(store.messages,store.maintenance,i)},
      discoveryRepo: store.discovery,
      authorizeToolCall: (id, name, input) => gate.authorizeToolCall(id, name, input),
      getTaskSignal: (id) => gate.getTaskSignal(id),
    });
    const specs = createInternalToolSpecs(handlers, {
      workspaceDir: ws, notifier, run: (id, tool, input, fn) => gate.runTaskTool(id, tool, input, fn),
    });

    const engine = opts.engine ?? {
      name: 'p0-stub-engine',
      async createSession({ taskId, scopeId, mcpServers }) {
        return {
          sessionId: `sess_${taskId ?? 'chat'}`,
          async prompt(text) {
            if (opts.onPrompt) return opts.onPrompt({ taskId, scopeId, text, mcpServers, handlers, specs, gate });
            return { text: 'OK', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const broadcasted = opts.broadcasted ?? [];
    const taskCompletion = new TaskCompletionCoordinator({
      eventBus: bus, outbox: store.tasks, readArtifact: (f) => store.maintenance.readArtifact(f),
      deliverWorkerReceipt: (task, receipt, raw) => workstreamRuntime.onTaskCompleted(task, receipt, raw),
      onReceiptSettled: (receipt, raw, payloadJson) => discovery.onTaskCompleted(receipt, raw, payloadJson),
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      notifyCompleted: (task, receipt, text) => broadcasted.push({ taskId: task.id, kind: task.kind, scopeId: receipt.scopeId, text }),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: store.messages, eventBus: bus }, receipt, raw),
    });
    taskCompletion.start();

    taskLane = new TaskLaneManager({
      workspaceDir: ws, taskRepo: store.tasks, lifecycle, approvalRepo: store.approvals, actionRepo: store.actions, locks, workerProfiles: store.workers,
      maxPausedSessions: opts.maxPausedSessions,
      admission:opts.admission, scheduledTaskState:task=>scheduledTaskState(task,{events:store.events,monitors:store.monitors}), schedulerControl: store.schedulerControl, onResume: () => workstreamRuntime.resumeScheduling(),
      engine, sandbox, capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core' }) },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills, memory: mem, workstreams, messageRepo: store.messages,
      billing: { record() {} }, maintenance: store.maintenance, notifier,
      eventBus: bus, approvalGate: gate,
      listTaskActions: (taskId) => store.actions.listRecent({ taskId }),
    });
    workstreamRuntime.start();
    if (opts.recoverOnBoot !== false) workstreamRuntime.recoverInterruptedOnStartup();
    taskLane.kick();

    const chatTaskRoutes = createChatTaskRoutes({
      chat: { getHistory: () => [], sendMessage: async () => ({ messageId: 'm1' }), stopActive: async () => ({ stopped: true }) },
      tasks: {
        listProgressTasks: () => store.tasks.listProgressTasks(), listTasks: (l) => tasks.listTasks(l),
        dispatchTask: (i, once, trusted) => tasks.dispatchTask(i, once, trusted ?? { origin: 'user_web' }),
        cancelTask: (id) => taskLane.cancelTask(id),
      },
      approvals: { listPending: () => gate.listPending(), resolve: (...args) => gate.resolve(...args) },
      getSchedulerStatus: () => ({
        ...store.schedulerControl.getControlState(),
        finishingCount: taskLane.activeRunCount(),
        needsCheckCount: store.tasks.listProgressTasks().filter((t) => t.status === 'needs_human_check').length,
        queuedCount: store.tasks.listProgressTasks().filter((t) => t.status === 'queued').length,
      }),
      resumeScheduler: () => ({ ...taskLane.resumeAll(), finishingCount: 0, needsCheckCount: 0, queuedCount: 0 }),
      emergencyStopAll: async () => ({
        stoppedChat: true,
        cancelledTasks: await taskLane.emergencyStopAll(),
        stopGeneration: store.schedulerControl.getControlState().stopGeneration,
        finishingCount: taskLane.activeRunCount(),
        needsCheckCount: 0,
        state: 'stopped',
      }),
    });
    const monitoringRoutes = createMonitoringRoutes({
      monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
      getDetail: (s) => workstreams.getWorkstreamDetail(s),
      runPlanNow: (id) => workstreamRuntime.runMonitorPlanNow(id),
      onPlanChanged:s=>{taskLane.kick();workstreamRuntime.flushEvents(s);},
    });

    return {
      ws, dbPath, bus, store, lifecycle, settings, secrets, mem, tasks, proactive, activity,
      workstreams, runtime: workstreamRuntime, gate, actionGuard, discovery,
      handlers, specs, taskCompletion, taskLane, chatTaskRoutes, monitoringRoutes,
      deliveries, sandboxCalls, broadcasted,
      now: () => nowMs,
      advanceMs: (ms) => { nowMs += ms; return nowMs; },
      async dispose() {
        taskCompletion.dispose();
        workstreamRuntime.dispose();
        activity.dispose();
        workstreams.dispose();
        proactive.dispose();
        actionGuard.dispose();
        await taskLane.dispose();
        store.close();
      },
    };
  }

  let current = startInstance();
  return {
    get env() { return current; },
    async reopen() {
      await current.dispose();
      current = startInstance();
      return current;
    },
    async close() {
      await current.dispose();
    },
  };
}
