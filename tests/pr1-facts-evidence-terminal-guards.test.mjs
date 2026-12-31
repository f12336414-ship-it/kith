import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createMonitoringRoutes } from '../dist/adapters/channels/web-routes-monitoring.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import {
  isBlockingExternalAction,
  isTrustedEvidenceSource,
  isTrustedVerificationEvidence,
  isUnverifiedExternalAction,
} from '../dist/contracts/external-action-types.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { projectSlug } from '../dist/kernel/project-slug.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ExternalActionGuard, isTrustedActionEvidence } from '../dist/runtime/tasks/external-action-guard.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { TaskTransitionError } from '../dist/contracts/task-lifecycle.js';
import { planEventSettlement } from '../dist/runtime/workstreams/event-settlement.js';
import { scheduledExecutionOp } from '../dist/runtime/workstreams/scheduled-evidence.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { prepareTask } from '../dist/runtime/workstreams/workstream-context.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { listScopeUnverifiedActions } from '../dist/runtime/workstreams/workstream-state-machine.js';
import { taskExecutionSlice } from '../dist/runtime/workstreams/workstream-task-contract.js';
import { evaluateRootVerification } from '../dist/runtime/workstreams/workstream-verification.js';
import { renderMonitoringPanel } from '../web/work-monitoring-panel.js';

const ALLOW_OPTIONS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
];
const UNTRUSTED_SOURCES = ['model_reported', 'model_reconcile', 'runtime'];
const TRUSTED_SOURCES = ['adapter', 'verified_readonly', 'user_reconcile'];

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, timeoutMs = 4500, msg = 'condition timed out') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await delay(15);
  }
  assert.fail(msg);
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-pr1-guards-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  });
}

function createRealHarness(ws, opts = {}) {
  const bus = new EventBus();
  const dbPath = path.join(ws, 'kith.db');
  const store = createSqliteStorage(dbPath, ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const locks = new ResourceLockManager(store.locks);
  const lifecycle = new TaskLifecycleService(store.tasks);
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, {
    workstreams: store.workstreams,
    schedulerControl: store.schedulerControl,
    locks,
    lifecycle,
  });
  let rtRef = null;
  const proactive = new ProactiveEngine(
    store.proactive, mem, { notify: async () => {} }, bus, undefined,
    (w) => rtRef?.onWakeup(w) ?? false,
  );
  const skills = new SkillLoader(ws, parseFrontmatter);
  const activity = new WorkstreamActivityTracker({
    eventBus: bus, artifacts: store.artifacts,
    findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  activity.start();
  const actionGuard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });
  actionGuard.start();
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive, skills,
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, messageRepo: store.messages, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions,
    verifications: store.verifications, schedulerControl: store.schedulerControl,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events, proactive,
    schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: {
      name: 'noop',
      async exec(req) {
        if (opts.onSandboxExec) return await opts.onSandboxExec(req);
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
    },
    eventBus: bus, retryBaseMs: opts.retryBaseMs ?? 20, halfOpenDelayMs: 60_000,
  });
  rtRef = runtime;
  runtime.start();

  const browserCfg = {
    name: 'kith-browser', enabled: true, allowedLanes: ['task'], tags: ['browser:default'],
    transport: 'stdio', command: 'node', args: [],
  };
  const externalMcps = {
    listConfigs: () => [browserCfg],
    getServerConfig: (name) => (name === 'kith-browser' ? browserCfg : undefined),
    getServersForLane: () => [{ name: 'kith-browser', command: 'node', args: [], env: [] }],
    isTrustedReadOnlyBrowser: (server) => server?.name?.toLowerCase() === 'kith-browser',
  };

  const calls = [];
  const taskLane = opts.startTaskLane === false ? null : new TaskLaneManager({
    workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks,
    actionRepo: store.actions, scheduleRepo: store.schedule, schedulerControl: store.schedulerControl,
    onResume: () => runtime.resumeScheduling(),
    permissionServices: {
      isTaskPlanActive: (task) => {
        const slice = taskExecutionSlice(task);
        const live = workstreams.getWorkContext(task.scopeId?.slice(3) || '');
        return Boolean(
          slice && live && slice.goalId === task.scopeId
          && (JSON.parse(task.payloadJson).recoveryMode === 'reconcile_readonly'
            || !slice.planBodyRevision
            || live.bodyRevision === slice.planBodyRevision),
        );
      },
      checkMemoryConstraint: (i) => new MemoryConstraintGuard({ localConstraints: store.localConstraints }).checkAction(i),
    },
    engine: {
      name: 'mock-worker',
      async createSession(sOpts) {
        return {
          sessionId: `sess_${calls.length}_${Math.random().toString(36).slice(2, 6)}`,
          engine: 'mock-worker',
          async prompt(text) {
            const task = store.tasks.getById(sOpts.taskId);
            const idx = calls.length;
            calls.push({ taskId: sOpts.taskId, text, task, payload: task ? JSON.parse(task.payloadJson) : {}, idx });
            return await opts.onPrompt({
              idx, taskId: sOpts.taskId, task, text, onPermission: sOpts.onPermission,
              store, runtime, workstreams, actionGuard, taskLane,
            });
          },
          async cancel() {},
          async close() {},
        };
      },
    },
    sandbox: {
      name: 'noop',
      async exec(req) {
        if (opts.onSandboxExec) return await opts.onSandboxExec(req);
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
    },
    capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ name: 'kith-core', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }) },
    externalMcps,
    skills, memory: mem, workstreams, messageRepo: store.messages,
    billing: { record: () => {}, summarize: () => ({}) },
    maintenance: store.maintenance, notifier: { notify: async () => {} }, eventBus: bus,
  });

  const deliveredReceipts = [];
  const coord = opts.startCoordinator === false ? null : new TaskCompletionCoordinator({
    eventBus: bus, outbox: store.tasks, readArtifact: (p) => store.maintenance.readArtifact(p),
    deliverWorkerReceipt: (task, receipt, raw) => {
      deliveredReceipts.push({ kind: 'worker', taskId: task.id, status: receipt.status, summary: receipt.summary });
      runtime.onTaskCompleted(task, receipt, raw);
    },
    onReceiptSettled: (receipt) => {
      const t = store.tasks.getById(receipt.taskId);
      if (t?.kind !== 'workstream-step' && receipt.status === 'done' && receipt.scopeId?.startsWith('ws:')) {
        runtime.settleCompletedWorkstreamRecovery(receipt);
      }
    },
    sendSystemFollowup: async () => ({ reply: 'ok' }),
    deliverFallback: (receipt, raw) => {
      deliveredReceipts.push({ kind: 'fallback', taskId: receipt.taskId, status: receipt.status, summary: receipt.summary });
      deliverTaskFallback({ messageRepo: store.messages, eventBus: bus }, receipt, raw);
    },
  });
  coord?.start();

  return {
    bus, dbPath, store, lifecycle, mem, tasks, proactive, workstreams, runtime, taskLane, coord, actionGuard, calls, deliveredReceipts,
    async close() {
      coord?.dispose();
      actionGuard.dispose();
      runtime.dispose();
      activity.dispose();
      proactive.dispose();
      await taskLane?.dispose();
      store.close();
    },
  };
}

async function invokeReadOnlyTool(toolKind, { taskId, onPermission, taskLane }) {
  if (toolKind === 'browser_get_state') {
    const decision = await onPermission({
      sessionId: taskId, toolCallId: `tc_${toolKind}`,
      toolName: 'mcp__kith-browser__browser_get_state',
      title: 'Inspect browser state', kind: 'other', rawInput: { maxElements: 10 }, options: ALLOW_OPTIONS,
    });
    assert.equal(decision.outcome, 'selected');
    assert.equal(decision.optionId, 'allow');
    return;
  }
  if (toolKind === 'browser_extract') {
    const decision = await onPermission({
      sessionId: taskId, toolCallId: `tc_${toolKind}`,
      toolName: 'mcp__kith-browser__browser_extract',
      title: 'Extract visible text', kind: 'other', rawInput: { maxChars: 400 }, options: ALLOW_OPTIONS,
    });
    assert.equal(decision.outcome, 'selected');
    assert.equal(decision.optionId, 'allow');
    return;
  }
  const providerDecision = await onPermission({
    sessionId: taskId, toolCallId: `tc_${toolKind}`,
    toolName: 'mcp__kith-core__kith_read_public_page',
    title: 'Read public page', kind: 'read', rawInput: { url: 'https://juejin.cn/user/12345' }, options: ALLOW_OPTIONS,
  });
  assert.equal(providerDecision.outcome, 'selected');
  assert.equal(providerDecision.optionId, 'allow');
  const auth = await taskLane.getApprovalGate().authorizeToolCall(
    taskId, 'kith_read_public_page', { url: 'https://juejin.cn/user/12345' },
  );
  assert.equal(auth.approved, true);
  auth.release?.();
}

test('P1-1: browser_get_state, browser_extract, and kith_read_public_page keep effectStarted=false and auto-continue on incomplete', async () => {
  for (const toolKind of ['browser_get_state', 'browser_extract', 'kith_read_public_page']) {
    await withTempDir(async (ws) => {
      const h = createRealHarness(ws, {
        onPrompt: async (ctx) => {
          if (ctx.idx === 0) {
            await invokeReadOnlyTool(toolKind, ctx);
            assert.equal(ctx.store.tasks.getById(ctx.taskId).effectStarted, false, `${toolKind} must not mark effectStarted`);
            return {
              text: '已读取页面，继续下一片段。\n```kith-result\n{"status":"incomplete","summary":"继续处理剩余检查"}\n```',
              stopReason: 'end_turn', durationMs: 1, toolCalls: 1,
            };
          }
          return {
            text: '全部检查完成。\n```kith-result\n{"status":"completed","summary":"只读检查完成"}\n```',
            stopReason: 'end_turn', durationMs: 1, toolCalls: 0,
          };
        },
      });
      try {
        const slug = `ro-cont-${toolKind.replace(/_/g, '-')}`;
        h.workstreams.createWorkstream({
          slug, title: 'RO Continue', autonomy: 'full', platforms: ['CSDN'], nextStep: '核对页面',
          wakeAt: new Date(Date.now() + 3600_000).toISOString(),
        });
        const trig = h.runtime.triggerStep(slug, { source: 'user', actor: 'user', summary: '开始检查' });
        assert.equal(trig.accepted, true);
        h.taskLane.kick();

        await until(() => h.calls.length === 2, 4500, `${toolKind}: incomplete turn must auto-continue to turn 2`);
        await until(() => h.store.tasks.getById(h.calls[1].taskId)?.status === 'done', 4500, `${toolKind}: turn 2 must complete`);

        assert.equal(h.store.tasks.getById(h.calls[0].taskId).effectStarted, false, `${toolKind}: turn 1 effectStarted stays false`);
        assert.equal(h.calls[1].payload.trigger?.source, 'continue', `${toolKind}: turn 2 must be coordinator auto-continue`);
        assert.equal(h.calls[1].payload.burstTurn, 1, `${toolKind}: turn 2 burstTurn=1`);
        assert.equal(h.store.schedule.getCircuit(slug), null, `${toolKind}: no circuit breaker opened`);
        assert.equal(h.workstreams.getWorkstream(slug).waitFor, 'time', `${toolKind}: settled cleanly back to scheduled wake`);
      } finally {
        await h.close();
      }
    });
  }
});

test('P1-1: browser_get_state, browser_extract, and kith_read_public_page auto-retry on ECONNRESET without opening circuit', async () => {
  for (const toolKind of ['browser_get_state', 'browser_extract', 'kith_read_public_page']) {
    await withTempDir(async (ws) => {
      const h = createRealHarness(ws, {
        retryBaseMs: 20,
        onPrompt: async (ctx) => {
          if (ctx.idx === 0) {
            await invokeReadOnlyTool(toolKind, ctx);
            assert.equal(ctx.store.tasks.getById(ctx.taskId).effectStarted, false, `${toolKind} must stay effectStarted=false before throw`);
            throw new Error('ECONNRESET');
          }
          return {
            text: '重试成功。\n```kith-result\n{"status":"completed","summary":"恢复成功"}\n```',
            stopReason: 'end_turn', durationMs: 1, toolCalls: 0,
          };
        },
      });
      try {
        const slug = `ro-retry-${toolKind.replace(/_/g, '-')}`;
        h.workstreams.createWorkstream({ slug, title: 'RO Retry', autonomy: 'full', platforms: ['CSDN'], nextStep: '巡检状态' });
        const trig = h.runtime.triggerStep(slug, { source: 'user', actor: 'user', summary: '启动巡检' });
        assert.equal(trig.accepted, true);
        h.taskLane.kick();

        await until(() => h.calls.length === 2, 4500, `${toolKind}: ECONNRESET must auto-retry without circuit_open`);
        await until(() => h.store.tasks.getById(h.calls[1].taskId)?.status === 'done', 4500, `${toolKind}: retry turn must finish done`);

        assert.equal(h.store.tasks.getById(h.calls[0].taskId).effectStarted, false);
        assert.equal(h.calls[1].payload.recoveryMode, 'transient');
        assert.equal(h.calls[1].payload.retryCount, 1);
        assert.equal(h.store.schedule.getCircuit(slug), null);
      } finally {
        await h.close();
      }
    });
  }
});

test('P1-1 control group: composite sandbox+publicRead and real writes still set effect=true and trip effect_started circuit on ECONNRESET', async () => {
  await withTempDir(async (ws) => {
    const trusted = new Set(['kith-browser']);
    const roState = decideTaskPermission(
      { sessionId: 's', toolName: 'mcp__kith-browser__browser_get_state', title: 'state', kind: 'other', rawInput: {}, options: [] },
      { trustedBrowserServers: trusted },
    );
    assert.equal(roState.rule, 'publicRead');
    assert.equal(roState.effect, false);

    const roExtract = decideTaskPermission(
      { sessionId: 's', toolName: 'mcp__kith-browser__browser_extract', title: 'extract', kind: 'other', rawInput: {}, options: [] },
      { trustedBrowserServers: trusted },
    );
    assert.equal(roExtract.rule, 'publicRead');
    assert.equal(roExtract.effect, false);

    const roPublicPage = decideTaskPermission(
      { sessionId: 's', toolName: 'kith_read_public_page', title: 'read', kind: 'read', rawInput: { url: 'https://juejin.cn/user/1' }, options: [] },
      {},
    );
    assert.equal(roPublicPage.rule, 'publicRead');
    assert.equal(roPublicPage.effect, false);

    // Composite rules ['sandbox', 'publicRead'] (monitorProbe) MUST remain effect=true.
    const compositeMonitor = decideTaskPermission(
      { sessionId: 's', toolName: 'kith_sandbox_exec', title: 'probe', kind: 'other', rawInput: { command: 'node /work/tools/monitors/p.mjs', allowNetwork: true }, options: [] },
      { scopeId: 'ws:blog-ops', monitorProbe: true, monitorPlatform: 'csdn' },
    );
    assert.deepEqual(compositeMonitor.facts.rules.sort(), ['publicRead', 'sandbox']);
    assert.equal(compositeMonitor.effect, true);

    // Non-read browser write and workspace file write MUST remain effect=true.
    const browserClick = decideTaskPermission(
      { sessionId: 's', toolName: 'mcp__kith-browser__browser_click', title: 'click', kind: 'other', rawInput: { selector: '#publish' }, options: [] },
      { trustedBrowserServers: trusted },
    );
    assert.equal(browserClick.effect, true);

    const workspaceEdit = decideTaskPermission(
      { sessionId: 's', toolName: 'write_file', title: 'write', kind: 'edit', rawInput: { Path: path.join(ws, 'draft.md'), Content: 'hello' }, options: [] },
      { workspaceDir: ws, allowedWriteRoots: [ws], cwd: ws, fullWorkstream: true },
    );
    assert.equal(workspaceEdit.effect, true);

    // End-to-end real TaskLaneManager: a real write sets effectStarted=true and trips effect_started circuit on ECONNRESET.
    const h = createRealHarness(ws, {
      retryBaseMs: 20,
      onPrompt: async (ctx) => {
        const dec = await ctx.onPermission({
          sessionId: ctx.taskId, toolCallId: 'tc_write',
          toolName: 'write_file', title: 'write draft', kind: 'edit',
          rawInput: { Path: path.join(ws, 'draft.md'), Content: 'post body' }, options: ALLOW_OPTIONS,
        });
        assert.equal(dec.outcome, 'selected');
        assert.equal(dec.optionId, 'allow');
        assert.equal(ctx.store.tasks.getById(ctx.taskId).effectStarted, true);
        throw new Error('ECONNRESET');
      },
    });
    try {
      h.workstreams.createWorkstream({ slug: 'write-ctl', title: 'Write Control', autonomy: 'full', nextStep: '写入草稿' });
      const trig = h.runtime.triggerStep('write-ctl', { source: 'user', actor: 'user', summary: '写入' });
      assert.equal(trig.accepted, true);
      h.taskLane.kick();

      await until(() => h.store.schedule.getCircuit('write-ctl')?.reason === 'effect_started', 4500, 'write + ECONNRESET must open effect_started circuit');
      await delay(100);
      assert.equal(h.calls.length, 1, 'effectStarted failure must not blindly auto-retry');
      assert.equal(h.store.tasks.getById(trig.task.id).effectStarted, true);
    } finally {
      await h.close();
    }

    // Control group for incomplete: a real write sets effectStarted=true and blocks blind auto-continue.
    const hInc = createRealHarness(ws, {
      onPrompt: async (ctx) => {
        const dec = await ctx.onPermission({
          sessionId: ctx.taskId, toolCallId: 'tc_write_inc',
          toolName: 'write_file', title: 'write draft', kind: 'edit',
          rawInput: { Path: path.join(ws, 'draft-inc.md'), Content: 'body' }, options: ALLOW_OPTIONS,
        });
        assert.equal(dec.optionId, 'allow');
        return {
          text: '已写草稿但未完。\n```kith-result\n{"status":"incomplete","summary":"继续"}\n```',
          stopReason: 'end_turn', durationMs: 1, toolCalls: 1,
        };
      },
    });
    try {
      hInc.workstreams.createWorkstream({
        slug: 'write-inc-ctl', title: 'Write Incomplete Control', autonomy: 'full', platforms: ['CSDN'], nextStep: '写入草稿',
        wakeAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      const trig = hInc.runtime.triggerStep('write-inc-ctl', { source: 'user', actor: 'user', summary: '写入' });
      assert.equal(trig.accepted, true);
      hInc.taskLane.kick();
      await until(() => hInc.workstreams.getWorkstream('write-inc-ctl').waitFor === 'user', 4500, 'effectStarted incomplete must stop for review');
      await delay(100);
      assert.equal(hInc.calls.length, 1, 'effectStarted incomplete must not auto-continue');
      assert.equal(hInc.store.tasks.getById(trig.task.id).effectStarted, true);
    } finally {
      await hInc.close();
    }
  });
});

test('P1-2: same public-URL record is rejected across all 3 verification gates for untrusted sources and accepted for trusted sources', async () => {
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, { startTaskLane: false, startCoordinator: false });
    try {
      h.workstreams.createWorkstream({ slug: 'gate-sync', title: 'Gate Sync', autonomy: 'full', platforms: ['CSDN'] });
      const now = new Date().toISOString();

      for (const source of [...UNTRUSTED_SOURCES, ...TRUSTED_SOURCES]) {
        const expectedTrusted = TRUSTED_SOURCES.includes(source);
        assert.equal(isTrustedEvidenceSource(source), expectedTrusted, source);

        const task = h.tasks.dispatchTask({
          kind: 'workstream-step', title: `Check ${source}`, project: 'gate-sync',
          queueProfile: 'workspace', sideEffect: true,
          payload: { project: 'gate-sync', autonomy: 'full' },
        }).task;
        const tClaim = h.lifecycle.claim(task);
        assert.equal(tClaim.claimed, true);
        h.lifecycle.markSideEffect(task.id, tClaim.attempt.id);

        const resv = h.actionGuard.reserve({
          platform: 'csdn', account: 'me', actionType: 'reply',
          targetKey: `comment:c_${source}`, content: `reply for ${source}`,
          taskId: task.id, scopeId: 'ws:gate-sync',
        });
        assert.equal(resv.allowed, true);
        const fin = h.actionGuard.finish(
          {
            actionId: resv.actionId, status: 'confirmed', externalId: `ext_${source}`,
            externalUrl: `https://blog.csdn.net/me/article/details/8801#c_${source}`,
            note: `source=${source}`,
          },
          { taskId: task.id, scopeId: 'ws:gate-sync' }, 'reserved', source,
        );
        assert.equal(fin.updated, true, source);
        const action = h.store.actions.getById(resv.actionId);
        assert.equal(action.status, 'confirmed');
        assert.equal(action.evidenceSource, source);
        assert.equal(isTrustedActionEvidence(action), expectedTrusted, source);
        assert.equal(isTrustedVerificationEvidence(action), expectedTrusted, source);
        assert.equal(isUnverifiedExternalAction(action), !expectedTrusted, source);

        const receipt = {
          taskId: task.id, scopeId: 'ws:gate-sync', status: 'done',
          summary: 'replied', finishedAt: now,
          reportedOutcome: { status: 'completed', summary: 'replied' },
        };

        // Gate 1: planEventSettlement (normal event settlement)
        const normalEv = h.store.events.ingest({
          source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
          rawEventId: `raw_norm_${source}`, businessKey: `csdn:comment:c_${source}`,
          targetSlug: 'gate-sync', title: 'Comment', summary: 'Q', payload: {},
        }).record;
        h.store.events.markDispatched([normalEv.id], task.id);
        const dispatched = h.store.events.listDispatchedByTask(task.id);
        const normalPlan = planEventSettlement(dispatched, [action], task, receipt, 'done');
        assert.equal(normalPlan.ops[0]?.status, expectedTrusted ? 'verified' : 'needs_check', `planEventSettlement(${source})`);

        // Gate 2: scheduledExecutionOp (scheduled task settlement)
        const schedEv = h.store.events.ingest({
          source: 'monitor', sourceAccount: 'sched', eventType: 'scheduled.run', platform: 'csdn',
          rawEventId: `raw_sched_${source}`, businessKey: `sched:${source}`,
          targetSlug: 'gate-sync', requiredOutcome: 'scheduled_execution',
          title: 'Scheduled', summary: 'S', payload: {},
        }).record;
        h.store.events.markDispatched([schedEv.id], task.id);
        const schedDispatched = h.store.events.listByTask(task.id).find((e) => e.id === schedEv.id);
        const schedOp = scheduledExecutionOp(schedDispatched, [action], receipt);
        assert.equal(schedOp.status, expectedTrusted ? 'verified' : 'needs_check', `scheduledExecutionOp(${source})`);

        // Gate 3: evaluateRootVerification (Workstream root verification)
        const rootTask = { ...h.store.tasks.getById(task.id), status: 'needs_human_check', humanCheckReason: 'crash_interrupted' };
        const rootVer = evaluateRootVerification({
          rootTask, rootActions: [action], scopePendingActions: expectedTrusted ? [] : [action], taskVerifications: [],
        });
        assert.equal(rootVer.canSettleRoot, expectedTrusted, `evaluateRootVerification(${source})`);
        assert.equal(rootVer.status, expectedTrusted ? 'confirmed' : 'pending', `evaluateRootVerification.status(${source})`);
        assert.equal(rootVer.pendingActionIds.includes(action.id), !expectedTrusted);

        // Cleanup task so next iteration has clean state
        h.lifecycle.cancel(task.id);
      }

      // Bonus check: supersedeStaleCountEvents() also refuses untrusted confirmed replies with public URL.
      const countEv = h.store.events.ingest({
        source: 'monitor', sourceAccount: 'm', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'cnblogs:99001:5', businessKey: 'cnblogs:post:99001:count:5',
        targetSlug: 'gate-sync', title: 'Count 5', summary: 'c5',
        payload: { postId: 99001, previousCount: 4, feedbackCount: 5 },
      }).record;
      h.store.events.markDispatched([countEv.id], 't_cnt');
      h.store.events.resolveByIds([countEv.id], 'needs_check', 'waiting proof');

      const fakeReply = h.actionGuard.reserve({
        platform: 'cnblogs', account: 'me', actionType: 'reply', targetKey: 'comment:555',
        content: 'model claimed reply', taskId: 't_cnt', scopeId: 'ws:gate-sync',
      });
      h.actionGuard.finish(
        { actionId: fakeReply.actionId, status: 'confirmed', externalUrl: 'https://www.cnblogs.com/me/p/99001#555', note: 'model claim' },
        { taskId: 't_cnt', scopeId: 'ws:gate-sync' }, 'reserved', 'model_reported',
      );
      assert.equal(h.store.events.supersedeStaleCountEvents(), 0, 'model_reported reply must not supersede needs_check count event');
      assert.equal(h.store.events.listBySlug('gate-sync').find((e) => e.id === countEv.id).status, 'needs_check');

      assert.equal(
        h.actionGuard.reconcileByUser(
          { actionId: fakeReply.actionId, status: 'confirmed', note: 'user verified live' },
          { taskId: 't_cnt', scopeId: 'ws:gate-sync' },
        ).updated,
        true,
      );
      assert.equal(h.store.events.supersedeStaleCountEvents(), 1, 'user_reconcile reply settles needs_check count event');
      assert.equal(h.store.events.listBySlug('gate-sync').find((e) => e.id === countEv.id).status, 'verified');
    } finally {
      await h.close();
    }
  });
});

test('P1-2: untrusted failed_safe blocks reserve on content_hash, target_key, and publish_intent_id across DB reopen; only trusted failed_safe unlocks', async () => {
  const paths = [
    {
      name: 'content_hash',
      first: (tag) => ({ platform: 'x', account: 'me', actionType: 'publish', content: `unique body ${tag}`, taskId: `t1_${tag}`, scopeId: 'ws:dedup' }),
      retry: (tag) => ({ platform: 'x', account: 'me', actionType: 'publish', content: `unique body ${tag}`, taskId: `t2_${tag}`, scopeId: 'ws:dedup' }),
    },
    {
      name: 'target_key',
      first: (tag) => ({ platform: 'csdn', account: 'me', actionType: 'reply', targetKey: `comment:tk_${tag}`, content: `first wording ${tag}`, taskId: `t1_${tag}`, scopeId: 'ws:dedup' }),
      retry: (tag) => ({ platform: 'csdn', account: 'me', actionType: 'reply', targetKey: `comment:tk_${tag}`, content: `rewritten wording ${tag}`, taskId: `t2_${tag}`, scopeId: 'ws:dedup' }),
    },
    {
      name: 'publish_intent_id',
      first: (tag) => ({ platform: 'juejin', account: 'me', actionType: 'publish', publishIntentId: `intent_${tag}`, content: `v1 body ${tag}`, taskId: `t1_${tag}`, scopeId: 'ws:dedup' }),
      retry: (tag) => ({ platform: 'juejin', account: 'me', actionType: 'publish', publishIntentId: `intent_${tag}`, content: `v2 completely different ${tag}`, taskId: `t2_${tag}`, scopeId: 'ws:dedup' }),
    },
  ];

  await withTempDir(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    let store = createSqliteStorage(dbPath, ws);
    assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.ok(LATEST_SCHEMA_VERSION >= 33);
    let bus = new EventBus();
    let guard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });

    try {
      // Untrusted failed_safe blocks all 3 paths before AND after DB reopen + direct SQL index check
      const untrustedCases = [];
      for (const source of UNTRUSTED_SOURCES) {
        for (const p of paths) {
          const tag = `${source}_${p.name}`;
          const r1 = guard.reserve(p.first(tag));
          assert.equal(r1.allowed, true, tag);
          const fin = guard.finish(
            { actionId: r1.actionId, status: 'failed_safe', note: `claimed absent by ${source}` },
            { taskId: `t1_${tag}`, scopeId: 'ws:dedup' }, 'reserved', source,
          );
          assert.equal(fin.updated, true, tag);
          assert.equal(fin.action.status, 'failed_safe');
          assert.equal(fin.action.evidenceSource, source);
          assert.equal(isBlockingExternalAction(fin.action), true, tag);

          const dupNow = guard.reserve(p.retry(tag));
          assert.equal(dupNow.allowed, false, `immediate block failed for ${tag}`);
          assert.equal(dupNow.status, 'failed_safe', tag);
          assert.equal(dupNow.actionId, r1.actionId, tag);
          untrustedCases.push({ tag, p, actionId: r1.actionId });
        }
      }

      // Close and reopen SQLite connection (simulate full daemon restart)
      store.close();
      store = createSqliteStorage(dbPath, ws);
      bus = new EventBus();
      guard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });

      for (const { tag, p, actionId } of untrustedCases) {
        const dupAfterRestart = guard.reserve(p.retry(tag));
        assert.equal(dupAfterRestart.allowed, false, `post-restart block failed for ${tag}`);
        assert.equal(dupAfterRestart.status, 'failed_safe', tag);
        assert.equal(dupAfterRestart.actionId, actionId, tag);
      }

      // Verify DB-level v32 external_action_locks PK enforces blocking against raw duplicate lock inserts
      const sample = store.actions.getById(untrustedCases[0].actionId);
      const rawDb = new DatabaseSync(dbPath);
      try {
        assert.throws(() => {
          rawDb.prepare(
            `INSERT INTO external_action_locks (platform, account, action_type, lock_kind, lock_key, action_id, created_at)
             VALUES (?, ?, ?, 'content_hash', ?, ?, ?)`,
          ).run(sample.platform, sample.account, sample.actionType, sample.contentHash, sample.id, sample.createdAt);
        }, /UNIQUE/i);
      } finally {
        rawDb.close();
      }

      // Trusted failed_safe unlocks all 3 paths before AND after DB reopen
      const trustedToReopen = [];
      for (const source of TRUSTED_SOURCES) {
        for (const p of paths) {
          const tag = `${source}_${p.name}`;
          const r1 = guard.reserve(p.first(tag));
          assert.equal(r1.allowed, true, tag);
          const fin = guard.finish(
            { actionId: r1.actionId, status: 'failed_safe', note: `verified absent by ${source}` },
            { taskId: `t1_${tag}`, scopeId: 'ws:dedup' }, 'reserved', source,
          );
          assert.equal(fin.updated, true, tag);
          assert.equal(isBlockingExternalAction(fin.action), false, tag);
          trustedToReopen.push({ tag, p });
        }
      }

      store.close();
      store = createSqliteStorage(dbPath, ws);
      bus = new EventBus();
      guard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });

      for (const { tag, p } of trustedToReopen) {
        const retry = guard.reserve(p.retry(tag));
        assert.equal(retry.allowed, true, `trusted failed_safe must allow re-reserve after restart for ${tag}`);
        assert.equal(retry.status, 'reserved');
      }

      // Event settlement also blocks untrusted failed_safe (marks needs_check instead of re-queueing)
      const now = new Date().toISOString();
      const tEv = {
        id: 't_fs_ev', kind: 'workstream-step', title: 'Reply', queueProfile: 'workspace',
        scopeId: 'ws:dedup', status: 'running', idempotencyKey: 'k_fs_ev', sideEffect: true, effectStarted: false,
        payloadJson: JSON.stringify({ project: 'dedup' }), createdAt: now, updatedAt: now,
      };
      const ev = store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'raw_fs_1', businessKey: 'csdn:comment:fs1', targetSlug: 'dedup', title: 'C', summary: 'Q', payload: {},
      }).record;
      store.events.markDispatched([ev.id], tEv.id);
      const fsAct = {
        id: 'act_fs_untrusted', taskId: tEv.id, scopeId: 'ws:dedup', platform: 'csdn', account: 'me',
        actionType: 'reply', targetKey: 'comment:fs1', contentHash: 'h_fs', status: 'failed_safe',
        evidenceSource: 'model_reported', createdAt: now, updatedAt: now,
      };
      const settle = planEventSettlement(
        store.events.listDispatchedByTask(tEv.id),
        [fsAct],
        tEv,
        { taskId: tEv.id, scopeId: 'ws:dedup', status: 'failed', summary: 'ECONNRESET', finishedAt: now },
      );
      assert.equal(settle.ops[0]?.status, 'needs_check');
      assert.equal(settle.retryEventIds.length, 0);
    } finally {
      store.close();
    }
  });
});

test('P1-2: untrusted confirmed/failed_safe can be upgraded or corrected by trusted sources; trusted records resist downgrade and overwrite; archive protects unverified actions', async () => {
  await withTempDir(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const store = createSqliteStorage(dbPath, ws);
    const bus = new EventBus();
    const guard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });

    try {
      let seq = 0;
      for (const initialStatus of ['confirmed', 'failed_safe']) {
        for (const untrustedSrc of UNTRUSTED_SOURCES) {
          for (const trustedSrc of TRUSTED_SOURCES) {
            for (const targetStatus of ['confirmed', 'failed_safe']) {
              seq += 1;
              const tag = `upg_${seq}_${initialStatus}_${untrustedSrc}_to_${trustedSrc}_${targetStatus}`;
              const owner = { taskId: `t_${seq}`, scopeId: 'ws:upgrade' };
              const resv = guard.reserve({
                platform: 'csdn', account: 'me', actionType: 'publish',
                publishIntentId: `intent_${seq}`, content: `body ${tag}`, ...owner,
              });
              assert.equal(resv.allowed, true, tag);

              const step1 = guard.finish(
                {
                  actionId: resv.actionId, status: initialStatus,
                  externalUrl: initialStatus === 'confirmed' ? `https://blog.csdn.net/p/${seq}` : undefined,
                  note: `untrusted ${initialStatus}`,
                },
                owner, 'reserved', untrustedSrc,
              );
              assert.equal(step1.updated, true, tag);
              assert.equal(step1.action.status, initialStatus);
              assert.equal(step1.action.evidenceSource, untrustedSrc);

              // Upgrade or correct via trusted source (using expected='uncertain' reconciliation path)
              const step2 = guard.finish(
                {
                  actionId: resv.actionId, status: targetStatus,
                  externalUrl: targetStatus === 'confirmed' ? `https://blog.csdn.net/p/${seq}` : undefined,
                  note: `trusted ${trustedSrc} -> ${targetStatus}`,
                },
                { taskId: `reviewer_${seq}`, scopeId: 'ws:upgrade' }, 'uncertain', trustedSrc,
              );
              assert.equal(step2.updated, true, `trusted upgrade failed for ${tag}`);
              assert.equal(step2.action.status, targetStatus);
              assert.equal(step2.action.evidenceSource, trustedSrc);

              // Dedup reflects new trusted state: failed_safe unlocks, confirmed remains locked
              const retryRes = guard.reserve({
                platform: 'csdn', account: 'me', actionType: 'publish',
                publishIntentId: `intent_${seq}`, content: `retry ${tag}`,
                taskId: `t_retry_${seq}`, scopeId: 'ws:upgrade',
              });
              assert.equal(retryRes.allowed, targetStatus === 'failed_safe', `dedup mismatch after ${tag}`);

              // Already-trusted record MUST resist downgrade/overwrite by untrusted sources AND state flips by trusted sources
              for (const attacker of [...UNTRUSTED_SOURCES, undefined]) {
                for (const exp of ['reserved', 'uncertain']) {
                  for (const flip of ['confirmed', 'failed_safe', 'uncertain']) {
                    const attempt = store.actions.finish(
                      { actionId: resv.actionId, status: flip, note: 'attack', externalUrl: `https://blog.csdn.net/p/${seq}` },
                      owner, exp, attacker,
                    );
                    assert.equal(attempt, null, `untrusted overwrite must fail (${tag} attacker=${attacker} exp=${exp} flip=${flip})`);
                  }
                }
              }
              const opposite = targetStatus === 'confirmed' ? 'failed_safe' : 'confirmed';
              assert.equal(
                store.actions.finish({ actionId: resv.actionId, status: opposite, note: 'flip attempt' }, owner, 'uncertain', 'user_reconcile'),
                null,
                `trusted status flip must be rejected (${tag})`,
              );
              const persisted = store.actions.getById(resv.actionId);
              assert.equal(persisted.status, targetStatus);
              assert.equal(persisted.evidenceSource, trustedSrc);
            }
          }
        }
      }

      // Anti-laundering: reconciling an adapter-uncertain action with undefined evidenceSource must NOT inherit 'adapter'.
      const laund = guard.reserve({ platform: 'csdn', account: 'me', actionType: 'publish', content: 'launder check', taskId: 't_laund', scopeId: 'ws:upgrade' });
      guard.finish({ actionId: laund.actionId, status: 'uncertain', note: 'adapter timeout' }, { taskId: 't_laund', scopeId: 'ws:upgrade' }, 'reserved', 'adapter');
      const laundered = store.actions.finish(
        { actionId: laund.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/p/laund', note: 'untyped reconcile' },
        { taskId: 't_laund_rec', scopeId: 'ws:upgrade' }, 'uncertain', undefined,
      );
      assert.ok(laundered);
      assert.equal(laundered.evidenceSource, undefined, 'evidence_source must not inherit adapter via COALESCE');
      assert.equal(isTrustedVerificationEvidence(laundered), false);

      // Cold archive protection: tasks with untrusted confirmed or untrusted failed_safe actions must NOT be archived.
      const lifecycle = new TaskLifecycleService(store.tasks);
      const oldIso = '2025-01-01T00:00:00.000Z';
      for (const [idx, st] of ['confirmed', 'failed_safe'].entries()) {
        const tid = `t_arch_${st}`;
        store.tasks.create({
          id: tid, kind: 'workstream-step', title: `Old ${st}`, queueProfile: 'workspace',
          scopeId: 'ws:arch', status: 'queued', idempotencyKey: `k_arch_${idx}`, sideEffect: true,
          payloadJson: JSON.stringify({ project: 'arch' }), createdAt: oldIso, updatedAt: oldIso,
        });
        const archClaim = lifecycle.claim(store.tasks.getById(tid));
        assert.equal(archClaim.claimed, true);
        const r = guard.reserve({ platform: 'x', account: 'me', actionType: 'publish', content: `old ${st}`, taskId: tid, scopeId: 'ws:arch' });
        guard.finish({ actionId: r.actionId, status: st, externalUrl: 'https://x.com/me/status/1', note: 'model claim' }, { taskId: tid, scopeId: 'ws:arch' }, 'reserved', 'model_reported');
        lifecycle.complete(tid, archClaim.attempt.id, { taskId: tid, scopeId: 'ws:arch', status: 'done', summary: 'done', finishedAt: oldIso });
        store.tasks.ackDelivery(tid);
      }
      store.outbox.markAcked(store.outbox.claimPending(100).map((i) => i.id));
      const dbRaw = new DatabaseSync(dbPath);
      try {
        dbRaw.prepare("UPDATE tasks SET updated_at = ? WHERE id IN ('t_arch_confirmed', 't_arch_failed_safe')").run(oldIso);
        dbRaw.prepare("UPDATE workstream_runs SET applied = 1 WHERE task_id IN ('t_arch_confirmed', 't_arch_failed_safe')").run();
      } finally { dbRaw.close(); }
      const archRes = store.archive.archiveOlderThan(90, new Date('2026-06-01T00:00:00.000Z'));
      assert.equal(archRes.archivedTasks, 0, 'tasks with untrusted confirmed/failed_safe actions must not be cold archived');
    } finally {
      store.close();
    }
  });

  // P0 hardening: v31 -> v32 migration preserves 100% of external_actions rows (zero deletion),
  // populates external_action_locks across independent keys, and atomically backfills on release.
  await withTempDir(async (ws) => {
    const dbPath = path.join(ws, 'legacy-v31.db');
    const raw = new DatabaseSync(dbPath);
    try {
      runSqliteMigrations(raw, { projectSlug }, 31);
      const ins = raw.prepare(
        `INSERT INTO external_actions
         (id, task_id, scope_id, platform, account, action_type, content_hash, target_key, publish_intent_id, evidence_source, status, external_url, created_at, updated_at)
         VALUES (?, ?, 'ws:mig', 'csdn', 'me', 'publish', ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // 1) Confirmed historical publish sharing publish_intent_id='pi_shared' with row #2, distinct content_hash='h_conf_1'
      ins.run('act_1_confirmed', 't_1', 'h_conf_1', 'tk_conf_1', 'pi_shared', 'adapter', 'confirmed', 'https://blog.csdn.net/me/p/1', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      // 2) Untrusted failed_safe sharing publish_intent_id='pi_shared', but owning independent content_hash='h_fs_indep' & target_key='tk_fs_indep'
      ins.run('act_2_untrusted_fs_shared_pi', 't_2', 'h_fs_indep', 'tk_fs_indep', 'pi_shared', 'model_reported', 'failed_safe', null, '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z');
      // 3) Second untrusted failed_safe (older duplicate sharing content_hash='h_dup_pair' with row #4)
      ins.run('act_3_untrusted_fs_older', 't_3', 'h_dup_pair', 'tk_dup_pair', 'pi_dup_pair', 'model_reported', 'failed_safe', null, '2026-01-01T02:00:00.000Z', '2026-01-01T02:00:00.000Z');
      // 4) Newer uncertain record sharing keys with row #3 (wins initial lock; once verified failed_safe, lock MUST backfill to row #3!)
      ins.run('act_4_uncertain_newer', 't_4', 'h_dup_pair', 'tk_dup_pair', 'pi_dup_pair', 'adapter', 'uncertain', null, '2026-01-01T03:00:00.000Z', '2026-01-03T00:00:00.000Z');
      // 5) Trusted adapter failed_safe (must remain preserved in ledger without acquiring any lock)
      ins.run('act_5_trusted_fs', 't_5', 'h_safe_free', 'tk_safe_free', 'pi_safe_free', 'adapter', 'failed_safe', null, '2026-01-01T04:00:00.000Z', '2026-01-04T00:00:00.000Z');
      // 6) Standalone reserved record
      ins.run('act_6_reserved', 't_6', 'h_res_6', 'tk_res_6', 'pi_res_6', null, 'reserved', null, '2026-01-01T05:00:00.000Z', '2026-01-05T00:00:00.000Z');
    } finally { raw.close(); }

    const upgraded = createSqliteStorage(dbPath, ws, { projectSlug });
    try {
      assert.equal(upgraded.getSchemaVersion(), LATEST_SCHEMA_VERSION);
      // All 6 rows MUST be 100% preserved (zero deletion!)
      const checkRaw = new DatabaseSync(dbPath);
      try {
        const total = checkRaw.prepare('SELECT COUNT(*) AS c FROM external_actions').get().c;
        const untrustedFs = checkRaw.prepare(
          "SELECT COUNT(*) AS c FROM external_actions WHERE status = 'failed_safe' AND (evidence_source IS NULL OR evidence_source NOT IN ('adapter','verified_readonly','user_reconcile'))",
        ).get().c;
        assert.equal(total, 6, 'v32 migration must preserve 100% of external_actions rows');
        assert.equal(untrustedFs, 2, 'v32 migration must keep both untrusted failed_safe rows intact');
      } finally { checkRaw.close(); }

      for (const id of ['act_1_confirmed', 'act_2_untrusted_fs_shared_pi', 'act_3_untrusted_fs_older', 'act_4_uncertain_newer', 'act_5_trusted_fs', 'act_6_reserved']) {
        assert.ok(upgraded.actions.getById(id), `row ${id} must survive v32 migration`);
      }

      // Independent content_hash of row #2 MUST STILL block even with a brand-new publish_intent_id
      const blockedByIndepHash = upgraded.actions.reserve({
        id: 'act_try_indep_hash', taskId: 't_try1', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_fs_indep', targetKey: 'tk_brand_new', publishIntentId: 'pi_brand_new',
      });
      assert.equal(blockedByIndepHash.allowed, false, 'independent content_hash of untrusted failed_safe must remain locked after v32 migration');
      assert.equal(blockedByIndepHash.actionId, 'act_2_untrusted_fs_shared_pi');
      assert.equal(blockedByIndepHash.status, 'failed_safe');

      // Shared publish_intent_id is owned by higher-priority confirmed row #1
      const blockedBySharedPi = upgraded.actions.reserve({
        id: 'act_try_shared_pi', taskId: 't_try2', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_completely_new', publishIntentId: 'pi_shared',
      });
      assert.equal(blockedBySharedPi.allowed, false);
      assert.equal(blockedBySharedPi.actionId, 'act_1_confirmed');

      // Trusted failed_safe row #5 never held a lock -> reserve succeeds immediately
      const allowedOnTrustedFs = upgraded.actions.reserve({
        id: 'act_try_safe_free', taskId: 't_try3', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_safe_free', targetKey: 'tk_safe_free', publishIntentId: 'pi_safe_free',
      });
      assert.equal(allowedOnTrustedFs.allowed, true);

      // Reconciling row #2 as trusted failed_safe releases its independent content_hash lock -> reserve now succeeds
      const verRow2 = upgraded.actions.finish(
        { actionId: 'act_2_untrusted_fs_shared_pi', status: 'failed_safe', note: 'user verified absent' },
        { taskId: 't_reviewer', scopeId: 'ws:mig' }, 'uncertain', 'user_reconcile',
      );
      assert.ok(verRow2);
      assert.equal(verRow2.status, 'failed_safe');
      assert.equal(verRow2.evidenceSource, 'user_reconcile');
      const allowedAfterRow2Release = upgraded.actions.reserve({
        id: 'act_retry_indep_hash', taskId: 't_try4', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_fs_indep', targetKey: 'tk_fs_indep', publishIntentId: 'pi_brand_new_2',
      });
      assert.equal(allowedAfterRow2Release.allowed, true, 'releasing sole holder of h_fs_indep must unlock reserve');

      // Backfill test: row #4 initially holds lock for h_dup_pair/tk_dup_pair/pi_dup_pair over row #3
      const blockedByRow4 = upgraded.actions.reserve({
        id: 'act_try_dup_1', taskId: 't_try5', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_dup_pair', targetKey: 'tk_dup_pair', publishIntentId: 'pi_dup_pair',
      });
      assert.equal(blockedByRow4.allowed, false);
      assert.equal(blockedByRow4.actionId, 'act_4_uncertain_newer');

      // Once row #4 is reconciled to trusted failed_safe, lock MUST automatically backfill to still-blocking row #3!
      const verRow4 = upgraded.actions.finish(
        { actionId: 'act_4_uncertain_newer', status: 'failed_safe', note: 'row 4 verified absent' },
        { taskId: 't_reviewer', scopeId: 'ws:mig' }, 'uncertain', 'user_reconcile',
      );
      assert.ok(verRow4);
      const stillBlockedByBackfill = upgraded.actions.reserve({
        id: 'act_try_dup_2', taskId: 't_try6', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_dup_pair', targetKey: 'tk_dup_pair', publishIntentId: 'pi_dup_pair',
      });
      assert.equal(stillBlockedByBackfill.allowed, false, 'releasing row #4 must backfill lock to still-blocking historical row #3');
      assert.equal(stillBlockedByBackfill.actionId, 'act_3_untrusted_fs_older');
      assert.equal(stillBlockedByBackfill.status, 'failed_safe');

      // After row #3 is ALSO reconciled to trusted failed_safe, no blocking row remains -> reserve finally unlocks!
      const verRow3 = upgraded.actions.finish(
        { actionId: 'act_3_untrusted_fs_older', status: 'failed_safe', note: 'row 3 also verified absent' },
        { taskId: 't_reviewer', scopeId: 'ws:mig' }, 'uncertain', 'user_reconcile',
      );
      assert.ok(verRow3);
      const allowedAfterBothCleared = upgraded.actions.reserve({
        id: 'act_try_dup_3', taskId: 't_try7', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_dup_pair', targetKey: 'tk_dup_pair', publishIntentId: 'pi_dup_pair',
      });
      assert.equal(allowedAfterBothCleared.allowed, true, 'after both blocking rows are verified failed_safe, reserve unlocks');
    } finally {
      upgraded.close();
    }
  });
});

test('P1-4: TaskLifecycleService enforces non-running and terminal guards while legacy store bypass methods are physically removed', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const lifecycle = new TaskLifecycleService(store.tasks);
    const tasks = new TaskStoreService(store.tasks, bus, undefined, undefined, undefined, { lifecycle });
    const now = new Date().toISOString();

    assert.equal(store.tasks.updateStatus, undefined);
    assert.equal(store.tasks.claim, undefined);
    assert.equal(store.tasks.finish, undefined);

    const makeTaskInState = (state, idx) => {
      const t = tasks.dispatchTask({ kind: 'ops', title: `Task ${state} ${idx}`, payload: {} }).task;
      if (state === 'queued') return { task: store.tasks.getById(t.id), attemptId: 'run_unclaimed' };
      const c = lifecycle.claim(t);
      assert.equal(c.claimed, true);
      const attemptId = c.attempt.id;
      if (state === 'waiting_approval') {
        lifecycle.requestApproval(t.id, attemptId);
        return { task: store.tasks.getById(t.id), attemptId };
      }
      if (state === 'needs_human_check') {
        lifecycle.pauseForReview(t.id, 'crash_interrupted', { attemptId, recovery: true });
        return { task: store.tasks.getById(t.id), attemptId };
      }
      if (state === 'done' || state === 'failed') {
        lifecycle.complete(t.id, attemptId, { taskId: t.id, scopeId: t.scopeId, status: state, summary: `orig ${state}`, finishedAt: now }, `raw ${state}`);
        return { task: store.tasks.getById(t.id), attemptId };
      }
      lifecycle.cancel(t.id, { receipt: { taskId: t.id, status: 'cancelled', summary: 'orig cancelled', finishedAt: now } });
      return { task: store.tasks.getById(t.id), attemptId };
    };

    try {
      const forbiddenFinishStates = ['queued', 'waiting_approval', 'needs_human_check', 'done', 'failed', 'cancelled'];
      for (const [idx, state] of forbiddenFinishStates.entries()) {
        const { task: t, attemptId } = makeTaskInState(state, idx);
        const beforePending = store.tasks.listPendingDeliveries().length;
        const origReceipt = t.receipt;
        const expectedCode = ['done', 'failed', 'cancelled'].includes(state) ? 'TERMINAL_STATE' : 'INVALID_TRANSITION';
        assert.throws(
          () => lifecycle.complete(t.id, attemptId, { taskId: t.id, scopeId: t.scopeId, status: 'done', summary: 'forged finish', finishedAt: now }, 'forged'),
          (err) => err instanceof TaskTransitionError && err.code === expectedCode,
          `complete() must reject status=${state} with ${expectedCode}`,
        );
        const after = store.tasks.getById(t.id);
        assert.equal(after.status, state, `status mutated after rejected complete() on ${state}`);
        assert.deepEqual(after.receipt, origReceipt, `receipt mutated after rejected complete() on ${state}`);
        assert.equal(store.tasks.listPendingDeliveries().length, beforePending);
      }

      // complete() must also reject non-terminal receipt status even on a running task
      const runningTask = tasks.dispatchTask({ kind: 'ops', title: 'Running', payload: {} }).task;
      const runClaim = lifecycle.claim(runningTask);
      assert.equal(runClaim.claimed, true);
      assert.throws(
        () => lifecycle.complete(runningTask.id, runClaim.attempt.id, { taskId: runningTask.id, scopeId: runningTask.scopeId, status: 'running', summary: 'bad', finishedAt: now }),
        (err) => err instanceof TaskTransitionError && err.code === 'INVALID_TRANSITION',
      );
      assert.equal(store.tasks.getById(runningTask.id).status, 'running');

      // All lifecycle mutations must refuse overwriting any terminal state (done, failed, cancelled)
      for (const [idx, termState] of ['done', 'failed', 'cancelled'].entries()) {
        const { task: t, attemptId } = makeTaskInState(termState, 100 + idx);
        const origReceipt = t.receipt;
        const origVersion = t.stateVersion;
        const isTerminalErr = (err) => err instanceof TaskTransitionError && err.code === 'TERMINAL_STATE';
        assert.throws(
          () => lifecycle.complete(t.id, attemptId, { taskId: t.id, scopeId: t.scopeId, status: 'done', summary: 'forged overwrite', finishedAt: now }),
          isTerminalErr,
          `complete() on ${termState} must throw TERMINAL_STATE`,
        );
        assert.throws(
          () => lifecycle.cancel(t.id, { receipt: { taskId: t.id, status: 'cancelled', summary: 'forged cancel', finishedAt: now } }),
          isTerminalErr,
          `cancel() on ${termState} must throw TERMINAL_STATE`,
        );
        assert.throws(
          () => lifecycle.pauseForReview(t.id, 'crash_interrupted', { recovery: true }),
          isTerminalErr,
          `pauseForReview() on ${termState} must throw TERMINAL_STATE`,
        );
        assert.throws(
          () => lifecycle.claim(t),
          isTerminalErr,
          `claim() on ${termState} must throw TERMINAL_STATE`,
        );
        assert.throws(
          () => lifecycle.settleHumanCheck(t.id, 'forged settle'),
          isTerminalErr,
          `settleHumanCheck() on ${termState} must throw TERMINAL_STATE`,
        );
        const after = store.tasks.getById(t.id);
        assert.equal(after.status, termState);
        assert.deepEqual(after.receipt, origReceipt);
        assert.equal(after.stateVersion, origVersion);
      }
    } finally {
      store.close();
    }
  });
});

test('P1-4: runtime.confirmVerification() refuses overwriting done/failed tasks and preserves undelivered receipts across 2 TaskCompletionCoordinator restarts', async () => {
  for (const terminalStatus of ['done', 'failed']) {
    for (const taskKind of ['workstream-step', 'research']) {
      await withTempDir(async (ws) => {
        const h = createRealHarness(ws, {
          startTaskLane: false,
          startCoordinator: false,
        });
        const slug = `term-${terminalStatus}-${taskKind.replace(/[^a-z]/g, '')}`;
        const now = new Date().toISOString();
        let taskId;
        const originalSummary = `original ${terminalStatus} summary (${taskKind})`;
        const originalRaw = `FULL_RAW_OUTPUT_${terminalStatus}_${taskKind}`;

        try {
          h.workstreams.createWorkstream({ slug, title: 'Terminal Guard', autonomy: 'full', platforms: ['CSDN'] });
          const task = h.tasks.dispatchTask({
            kind: taskKind, title: 'Deliverable task', project: slug, queueProfile: 'workspace', sideEffect: true,
            payload: { project: slug, autonomy: 'full', trigger: { source: 'user', summary: 'run' } },
          }).task;
          taskId = task.id;
          const tClaim = h.lifecycle.claim(task);
          assert.equal(tClaim.claimed, true);
          h.lifecycle.markSideEffect(task.id, tClaim.attempt.id);
          // Finish directly while coordinator is NOT running -> leaves receipt undelivered in pending_task_deliveries
          h.lifecycle.complete(
            task.id, tClaim.attempt.id,
            { taskId: task.id, scopeId: `ws:${slug}`, status: terminalStatus, summary: originalSummary, finishedAt: now },
            originalRaw,
          );
          assert.equal(h.store.tasks.listPendingDeliveries().length, 1);

          // Operator invokes confirmVerification BEFORE delivery -> MUST NOT overwrite status to cancelled or clobber receipt!
          const verRes = h.runtime.confirmVerification(slug, {
            taskId, outcome: terminalStatus === 'done' ? 'confirmed' : 'failed_safe', note: 'late operator confirm',
          });
          assert.equal(verRes.ok, false);
          assert.equal(verRes.reason, 'task_not_awaiting_human_check');
          assert.equal(verRes.settled, false);

          // Even when an effect_started circuit exists pointing at this terminal failed/done task,
          // confirmVerification may clear the circuit but MUST still preserve status & receipt!
          h.store.schedule.openCircuit(slug, taskId, 'effect_started');
          const verWithCircuit = h.runtime.confirmVerification(slug, {
            taskId, outcome: terminalStatus === 'done' ? 'confirmed' : 'failed_safe', note: 'clear effect_started circuit',
          });
          assert.equal(verWithCircuit.ok, true);
          assert.equal(h.store.schedule.getCircuit(slug), null);

          const afterConfirm = h.store.tasks.getById(taskId);
          assert.equal(afterConfirm.status, terminalStatus, 'confirmVerification must never turn done/failed into cancelled');
          assert.equal(afterConfirm.receipt?.status, terminalStatus);
          assert.equal(afterConfirm.receipt?.summary, originalSummary);
          assert.equal(h.store.tasks.listPendingDeliveries().length, 1, 'pending_task_deliveries stays intact for delivery');
        } finally {
          await h.close();
        }

        // Restart #1: reopen SQLite + start fresh TaskCompletionCoordinator -> delivers once and drains queue completely
        const h1 = createRealHarness(ws, {
          startTaskLane: false,
          startCoordinator: true,
        });
        try {
          await until(() => h1.store.tasks.listPendingDeliveries().length === 0, 3000, 'restart #1 must drain pending delivery');
          assert.equal(h1.deliveredReceipts.length, 1, 'restart #1 must deliver receipt exactly once');
          assert.equal(h1.deliveredReceipts[0].taskId, taskId);
          assert.equal(h1.deliveredReceipts[0].status, terminalStatus);
          assert.equal(h1.deliveredReceipts[0].summary, originalSummary);

          const tAfter1 = h1.store.tasks.getById(taskId);
          assert.equal(tAfter1.status, terminalStatus);
          assert.equal(tAfter1.receipt?.summary, originalSummary);
          assert.equal(tAfter1.deliveryStatus, 'delivered');
          if (taskKind !== 'workstream-step') {
            const msg = h1.store.messages.getById(`task-result-${taskId}`);
            assert.ok(msg, 'fallback message persisted once for non-workstream task');
            assert.match(msg.content, new RegExp(originalRaw));
          }
        } finally {
          await h1.close();
        }

        // Restart #2: reopen SQLite + start second fresh TaskCompletionCoordinator -> 0 deliveries, 0 orphan rows
        const h2 = createRealHarness(ws, {
          startTaskLane: false,
          startCoordinator: true,
        });
        try {
          await delay(60);
          assert.equal(h2.store.tasks.listPendingDeliveries().length, 0, 'restart #2 must have zero orphan pending deliveries');
          assert.equal(h2.deliveredReceipts.length, 0, 'restart #2 must not duplicate delivery');
          const tAfter2 = h2.store.tasks.getById(taskId);
          assert.equal(tAfter2.status, terminalStatus);
          assert.equal(tAfter2.receipt?.summary, originalSummary);
          assert.equal(tAfter2.deliveryStatus, 'delivered');
        } finally {
          await h2.close();
        }
      });
    }
  }

  // Legacy orphan cancelled pending_task_deliveries row (even with NULL receipt_json) is safely acked on replay without blocking valid deliveries
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, {
      startTaskLane: false,
      startCoordinator: false,
    });
    const now = new Date().toISOString();
    let validId;
    try {
      const orphan = h.tasks.dispatchTask({ kind: 'research', title: 'Orphan', payload: {} }).task;
      h.lifecycle.cancel(orphan.id);
      const rawDb = new DatabaseSync(h.dbPath);
      try {
        rawDb.prepare('INSERT INTO pending_task_deliveries (task_id, raw_output) VALUES (?, NULL)').run(orphan.id);
      } finally { rawDb.close(); }

      const valid = h.tasks.dispatchTask({ kind: 'research', title: 'Valid', payload: {} }).task;
      validId = valid.id;
      const vClaim = h.lifecycle.claim(valid);
      assert.equal(vClaim.claimed, true);
      h.lifecycle.complete(valid.id, vClaim.attempt.id, { taskId: valid.id, scopeId: valid.scopeId, status: 'done', summary: 'valid done', finishedAt: now }, 'valid body');
      assert.equal(h.store.tasks.listPendingDeliveries().length, 2);
    } finally {
      await h.close();
    }

    const hReplay = createRealHarness(ws, {
      startTaskLane: false,
      startCoordinator: true,
    });
    try {
      await until(() => hReplay.store.tasks.listPendingDeliveries().length === 0, 3000, 'replay must drain both valid and legacy cancelled orphan');
      assert.equal(hReplay.deliveredReceipts.length, 1);
      assert.equal(hReplay.deliveredReceipts[0].taskId, validId);
    } finally {
      await hReplay.close();
    }
  });
});

test('P1-2 review follow-up: MonitorCoordinator.filterOwnReplyEchoes refuses untrusted confirmed replies and only suppresses echoes for trusted replies', async () => {
  await withTempDir(async (ws) => {
    const rel = 'monitors/cnblogs.mjs';
    const full = path.join(ws, 'tools', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'console.log("{}");\n', 'utf8');

    let round = 0;
    const h = createRealHarness(ws, {
      startTaskLane: false,
      startCoordinator: false,
      onSandboxExec: async () => {
        round += 1;
        const count = round === 1 ? 17 : 18;
        return {
          exitCode: 0, stderr: '', timedOut: false,
          stdout: JSON.stringify({
            ok: true, changed: true, cursor: JSON.stringify({ initialized: true, counts: { 23946497: count } }),
            events: [{
              eventType: 'comment.new', platform: 'cnblogs',
              rawEventId: `cnblogs:23946497:count:${count}`,
              businessKey: `cnblogs:post:23946497:count:${count}`,
              title: `Post comment +1 (round ${round})`, summary: `count ${count - 1}->${count}`,
              payload: { postId: 23946497, previousCount: count - 1, feedbackCount: count },
            }],
          }),
        };
      },
    });
    try {
      h.workstreams.createWorkstream({ slug: 'echo-guard', title: 'Echo Guard', autonomy: 'full', platforms: ['博客园'] });
      h.store.monitors.upsertPlan({
        id: 'p_echo_guard', slug: 'echo-guard', name: 'Cnblogs Poll', platform: 'cnblogs', kind: 'l2_script',
        target: rel, eventType: 'comment.new', intervalSec: 60, allowNetwork: true,
        nextRunAt: new Date(1000).toISOString(),
      });

      // Model-reported confirmed reply MUST NOT suppress a real reader comment (+1).
      const fakeAct = h.actionGuard.reserve({
        platform: 'cnblogs', account: 'me', actionType: 'reply', targetKey: 'comment:6001',
        content: 'hallucinated reply', taskId: 't_fake_rep', scopeId: 'ws:echo-guard',
      });
      h.actionGuard.finish(
        { actionId: fakeAct.actionId, status: 'confirmed', externalId: '6001', externalUrl: 'https://www.cnblogs.com/me/p/23946497#6001', note: 'model claim' },
        { taskId: 't_fake_rep', scopeId: 'ws:echo-guard' }, 'reserved', 'model_reported',
      );

      await h.runtime.tickMonitors(Date.now());
      const afterRound1 = h.store.events.listBySlug('echo-guard');
      assert.equal(afterRound1.length, 1, 'untrusted model_reported reply must NOT swallow real reader comment');
      assert.equal(afterRound1[0].businessKey, 'cnblogs:post:23946497:count:17');

      // Control group: once a trusted adapter confirmed reply exists, its +1 echo IS cleanly suppressed.
      const realAct = h.actionGuard.reserve({
        platform: 'cnblogs', account: 'me', actionType: 'reply', targetKey: 'comment:6002',
        content: 'trusted adapter reply', taskId: 't_real_rep', scopeId: 'ws:echo-guard',
      });
      h.actionGuard.finish(
        { actionId: realAct.actionId, status: 'confirmed', externalId: '6002', externalUrl: 'https://www.cnblogs.com/me/p/23946497#6002', note: 'adapter verified' },
        { taskId: 't_real_rep', scopeId: 'ws:echo-guard' }, 'reserved', 'adapter',
      );

      await h.runtime.tickMonitors(Date.now() + 120_000);
      const afterRound2 = h.store.events.listBySlug('echo-guard');
      assert.equal(afterRound2.length, 1, 'trusted adapter reply must suppress its own +1 echo');
      assert.match(h.store.monitors.getPlan('p_echo_guard').cursor, /"23946497":18/);
    } finally {
      await h.close();
    }
  });
});

test('P1-4 review follow-up: confirmVerification ignores healthy live sibling reserved lock while still blocking on orphaned/untrusted actions', async () => {
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, { startTaskLane: false, startCoordinator: false });
    try {
      h.workstreams.createWorkstream({ slug: 'sibling-lock', title: 'Sibling Lock', autonomy: 'full', platforms: ['CSDN', 'X'] });

      // Older needs_human_check task with an uncertain action to be settled by operator
      const orig = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Old Publish', project: 'sibling-lock', queueProfile: 'workspace', sideEffect: true,
        payload: { project: 'sibling-lock', autonomy: 'full' },
      }).task;
      const oClaim = h.lifecycle.claim(orig);
      assert.equal(oClaim.claimed, true);
      h.lifecycle.markSideEffect(orig.id, oClaim.attempt.id);
      const origAct = h.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'publish', content: 'old post', taskId: orig.id, scopeId: 'ws:sibling-lock',
      });
      h.actionGuard.finish({ actionId: origAct.actionId, status: 'uncertain', note: 'timeout' }, { taskId: orig.id, scopeId: 'ws:sibling-lock' }, 'reserved', 'adapter');
      h.lifecycle.pauseForReview(orig.id, 'crash_interrupted', { attemptId: oClaim.attempt.id, recovery: true });

      // Concurrent healthy live sibling task holding an in-flight reserved lock in the same scope
      const sibling = h.tasks.dispatchTask({
        kind: 'media-render', title: 'Live Sibling', project: 'sibling-lock', queueProfile: 'heavy', sideEffect: true,
        payload: { project: 'sibling-lock' },
      }).task;
      assert.equal(h.lifecycle.claim(sibling).claimed, true);
      const liveAct = h.actionGuard.reserve({
        platform: 'x', account: 'me', actionType: 'publish', content: 'live sibling post', taskId: sibling.id, scopeId: 'ws:sibling-lock',
      });
      assert.equal(liveAct.allowed, true);

      // An unrelated untrusted model_reported action in the same scope MUST still block settlement first
      const unverifiedSiblingAct = h.actionGuard.reserve({
        platform: 'x', account: 'me', actionType: 'publish', content: 'unverified post', taskId: 't_dead_other', scopeId: 'ws:sibling-lock',
      });
      h.actionGuard.finish(
        { actionId: unverifiedSiblingAct.actionId, status: 'confirmed', externalUrl: 'https://x.com/me/status/999', note: 'model claim' },
        { taskId: 't_dead_other', scopeId: 'ws:sibling-lock' }, 'reserved', 'model_reported',
      );
      const blockedRes = h.runtime.confirmVerification('sibling-lock', {
        taskId: orig.id, actionId: origAct.actionId, outcome: 'confirmed', note: 'verified orig',
      });
      assert.equal(blockedRes.ok, true);
      assert.equal(blockedRes.taskSettled, true, 'orig own action is verified so orig itself settles');
      assert.equal(blockedRes.workstreamSettled, false, 'untrusted model_reported action in scope must still block workstream settlement');
      assert.equal(blockedRes.remainingPendingActions, 1);
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');

      // Mismatched taskId + actionId within the same workstream must be rejected
      const mismatchRes = h.runtime.confirmVerification('sibling-lock', {
        taskId: orig.id, actionId: unverifiedSiblingAct.actionId, outcome: 'confirmed', note: 'wrong task binding',
      });
      assert.equal(mismatchRes.ok, false);
      assert.equal(mismatchRes.reason, 'action_task_mismatch');

      // Once that untrusted orphan action is reconciled by user (without wrong taskId), ONLY the healthy live sibling reserved lock remains -> workstream settles cleanly!
      const settledRes = h.runtime.confirmVerification('sibling-lock', {
        actionId: unverifiedSiblingAct.actionId, outcome: 'confirmed', note: 'verified other',
      });
      assert.equal(settledRes.ok, true);
      assert.equal(settledRes.workstreamSettled, true, 'healthy live sibling reserved lock must not block workstream settlement');
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');
      assert.equal(h.store.tasks.getById(sibling.id).status, 'running');
      assert.equal(h.store.actions.getById(liveAct.actionId).status, 'reserved');
    } finally {
      await h.close();
    }
  });
});

test('Hardening P1-1: paired-owner verification HTTP APIs enforce 403/400/409/200, protect email, settle ws & main actions, and UI drops kith_action_reconcile prompt', async () => {
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, { startTaskLane: false, startCoordinator: false });
    const sessions = new WebSessions(ws, path.join(ws, 'sessions'));
    const monitoring = createMonitoringRoutes({
      monitors: h.store.monitors,
      subscriptions: h.store.subscriptions,
      events: h.store.events,
      actions: h.store.actions,
      tasks: h.store.tasks,
      getDetail: (s) => h.workstreams.getWorkstreamDetail(s),
      runPlanNow: async (id) => ({ plan: h.store.monitors.getPlan(id), inserted: 0, deduplicated: 0 }),
      confirmVerification: (slug, input) => h.runtime.confirmVerification(slug, input),
      reconcileMainAction: (input, owner) => h.actionGuard.reconcileByUser(input, owner),
    });
    const web = new WebChannel(
      fileURLToPath(new URL('../web/', import.meta.url)),
      [monitoring],
      h.bus,
      { port: 0, sessions, getHealthStatus: () => ({ online: true }) },
    );
    await web.start();
    try {
      const origin = `http://127.0.0.1:${web.getPort()}`;
      async function call(method, url, headers = {}, body) {
        const r = await fetch(origin + url, {
          method,
          headers: {
            ...headers,
            ...(method === 'GET' ? {} : { Origin: origin, 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return { status: r.status, body: await r.json(), cookie: r.headers.get('set-cookie') };
      }

      const pair = await call('POST', '/api/session/pair', {}, { code: sessions.issue() });
      assert.equal(pair.status, 200);
      const owner = { Cookie: pair.cookie.split(';')[0] };
      const bearer = { Authorization: `Bearer ${web.getAuthToken()}` };

      h.workstreams.createWorkstream({ slug: 'verify-api', title: 'Verify API', autonomy: 'full', platforms: ['CSDN', 'X'] });

      // Seed task with a model_reconcile confirmed action (still untrusted) + an untrusted failed_safe action + a controlled email action
      const orig = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Publish CSDN', project: 'verify-api', queueProfile: 'workspace', sideEffect: true,
        payload: { project: 'verify-api', autonomy: 'full' },
      }).task;
      const origClaim = h.lifecycle.claim(orig);
      assert.equal(origClaim.claimed, true);
      h.lifecycle.markSideEffect(orig.id, origClaim.attempt.id);

      const actModelRec = h.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'pi_csdn_1',
        title: 'CSDN Post', content: 'body csdn', taskId: orig.id, scopeId: 'ws:verify-api',
      });
      h.actionGuard.finish({ actionId: actModelRec.actionId, status: 'uncertain', note: 'timeout' }, { taskId: orig.id, scopeId: 'ws:verify-api' }, 'reserved', 'adapter');
      const mr = h.actionGuard.finish(
        { actionId: actModelRec.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/article/details/42', note: 'model checked' },
        { taskId: orig.id, scopeId: 'ws:verify-api' }, 'uncertain', 'model_reconcile',
      );
      assert.equal(mr.updated, true);
      assert.equal(mr.action.evidenceSource, 'model_reconcile');
      h.lifecycle.pauseForReview(orig.id, 'crash_interrupted', { attemptId: origClaim.attempt.id, recovery: true });

      const actUntrustedFs = h.actionGuard.reserve({
        platform: 'x', account: 'me', actionType: 'publish', publishIntentId: 'pi_x_untrusted_fs',
        title: 'X Draft', content: 'body x', taskId: 't_x_old', scopeId: 'ws:verify-api',
      });
      h.actionGuard.finish(
        { actionId: actUntrustedFs.actionId, status: 'failed_safe', note: 'model claimed absent' },
        { taskId: 't_x_old', scopeId: 'ws:verify-api' }, 'reserved', 'model_reported',
      );

      // Controlled email action (inserted directly via store.actions.reserve as SMTP adapter does)
      const mailActId = 'act_mail_protected_1';
      h.store.actions.reserve({
        id: mailActId, taskId: 't_mail_1', scopeId: 'ws:verify-api', platform: 'email',
        account: 'u@example.test', actionType: 'send', contentHash: 'h_mail_1', title: 'Weekly mail',
      });
      h.store.actions.markAllReservedUncertain('smtp timeout');

      // Main-scope non-email action
      const mainAct = h.actionGuard.reserve({
        platform: 'github', account: 'me', actionType: 'reply', targetKey: 'comment:main_99',
        title: 'Main reply', content: 'main reply body', taskId: 't_main_1', scopeId: 'main',
      });
      h.actionGuard.finish({ actionId: mainAct.actionId, status: 'uncertain', note: 'socket drop' }, { taskId: 't_main_1', scopeId: 'main' }, 'reserved', 'adapter');

      // Main-scope controlled email action
      const mainMailId = 'act_main_mail_1';
      h.store.actions.reserve({
        id: mainMailId, taskId: 't_main_mail', scopeId: 'main', platform: 'email',
        account: 'u@example.test', actionType: 'send', contentHash: 'h_mail_main', title: 'Main mail',
      });
      h.store.actions.markAllReservedUncertain('smtp timeout');

      // GET /api/workstreams/:slug/monitoring surfaces unverifiedActions
      const monGet = await call('GET', '/api/workstreams/verify-api/monitoring', bearer);
      assert.equal(monGet.status, 200);
      const listedIds = (monGet.body.unverifiedActions || []).map((a) => a.id);
      assert.ok(listedIds.includes(actModelRec.actionId));
      assert.ok(listedIds.includes(actUntrustedFs.actionId));
      assert.ok(listedIds.includes(mailActId));

      // 1. Unpaired requests (Bearer token only, no ownerSessionKey) MUST get 403 on both verification endpoints
      const wsConfirmUrl = '/api/workstreams/verify-api/verifications/confirm';
      assert.equal((await call('POST', wsConfirmUrl, bearer, { actionId: actModelRec.actionId, outcome: 'confirmed', note: 'ok' })).status, 403);
      assert.equal((await call('POST', `/api/actions/${mainAct.actionId}/reconcile`, bearer, { outcome: 'confirmed', note: 'ok' })).status, 403);
      // Even with both Cookie + Authorization header, non-browser programmatic mix is rejected by WebChannel
      assert.equal((await call('POST', wsConfirmUrl, { ...owner, ...bearer }, { actionId: actModelRec.actionId, outcome: 'confirmed', note: 'ok' })).status, 403);

      // 2. Empty note / invalid outcome / invalid externalUrl MUST return 400
      for (const badBody of [
        { actionId: actModelRec.actionId, outcome: 'confirmed', note: '' },
        { actionId: actModelRec.actionId, outcome: 'confirmed', note: '   ' },
        { actionId: actModelRec.actionId, outcome: 'uncertain', note: 'bad outcome' },
        { actionId: actModelRec.actionId, outcome: 'invalid', note: 'bad outcome' },
        { actionId: actModelRec.actionId, outcome: 'confirmed', note: 'bad url', externalUrl: 'javascript:alert(1)' },
      ]) {
        assert.equal((await call('POST', wsConfirmUrl, owner, badBody)).status, 400, `ws confirm 400: ${JSON.stringify(badBody)}`);
        assert.equal((await call('POST', `/api/actions/${mainAct.actionId}/reconcile`, owner, badBody)).status, 400, `action reconcile 400: ${JSON.stringify(badBody)}`);
      }

      // 3. Controlled email/send records MUST return 409 on both endpoints (cannot bypass mail mandate review)
      assert.equal((await call('POST', wsConfirmUrl, owner, { actionId: mailActId, outcome: 'confirmed', note: 'bypass attempt' })).status, 409);
      assert.equal((await call('POST', `/api/actions/${mailActId}/reconcile`, owner, { outcome: 'confirmed', note: 'bypass attempt' })).status, 409);
      assert.equal((await call('POST', `/api/actions/${mainMailId}/reconcile`, owner, { outcome: 'confirmed', note: 'bypass attempt' })).status, 409);
      assert.equal(h.store.actions.getById(mailActId).status, 'uncertain');
      assert.equal(h.store.actions.getById(mainMailId).status, 'uncertain');

      // 4. Paired owner verifies untrusted failed_safe via ws confirm -> unlocks dedup
      assert.equal(
        h.actionGuard.reserve({
          platform: 'x', account: 'me', actionType: 'publish', publishIntentId: 'pi_x_untrusted_fs',
          content: 'retry before verify', taskId: 't_x_retry_1', scopeId: 'ws:verify-api',
        }).allowed,
        false,
      );
      const unlockRes = await call('POST', wsConfirmUrl, owner, {
        actionId: actUntrustedFs.actionId, outcome: 'failed_safe', note: '人工确认 X 未发布，解除防重',
      });
      assert.equal(unlockRes.status, 200);
      assert.equal(unlockRes.body.ok, true);
      assert.equal(h.store.actions.getById(actUntrustedFs.actionId).status, 'failed_safe');
      assert.equal(h.store.actions.getById(actUntrustedFs.actionId).evidenceSource, 'user_reconcile');
      const retryAfterUnlock = h.actionGuard.reserve({
        platform: 'x', account: 'me', actionType: 'publish', publishIntentId: 'pi_x_untrusted_fs',
        content: 'retry after verify', taskId: 't_x_retry_2', scopeId: 'ws:verify-api',
      });
      assert.equal(retryAfterUnlock.allowed, true, 'user_reconcile failed_safe must unlock dedup');
      // Settle the retry action so only mailActId or actModelRec remain
      h.actionGuard.finish({ actionId: retryAfterUnlock.actionId, status: 'failed_safe', note: 'cleanup' }, { taskId: 't_x_retry_2', scopeId: 'ws:verify-api' }, 'reserved', 'adapter');

      // Clear mailActId via trusted mail-mandate equivalent so actModelRec can settle orig cleanly
      h.store.actions.finish({ actionId: mailActId, status: 'confirmed', note: 'verified via mail panel' }, { taskId: 't_mail_1', scopeId: 'ws:verify-api' }, 'uncertain', 'user_reconcile');

      // 5. Paired owner upgrades model_reconcile confirmed -> user_reconcile confirmed and settles needs_human_check
      const confirmRes = await call('POST', wsConfirmUrl, owner, {
        taskId: orig.id, actionId: actModelRec.actionId, outcome: 'confirmed',
        externalUrl: 'https://blog.csdn.net/me/article/details/42', note: '人工打开线上页面确认已发布',
      });
      assert.equal(confirmRes.status, 200);
      assert.equal(confirmRes.body.ok, true);
      assert.equal(confirmRes.body.settled, true);
      assert.equal(h.store.actions.getById(actModelRec.actionId).evidenceSource, 'user_reconcile');
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');

      // 6. Paired owner reconciles main-scope non-email action via POST /api/actions/:id/reconcile
      const mainRes = await call('POST', `/api/actions/${mainAct.actionId}/reconcile`, owner, {
        outcome: 'confirmed', externalUrl: 'https://github.com/org/repo/issues/1#99', note: '人工确认 GitHub 回复已生效',
      });
      assert.equal(mainRes.status, 200);
      assert.equal(mainRes.body.ok, true);
      assert.equal(mainRes.body.action.evidenceSource, 'user_reconcile');
      assert.equal(h.store.actions.getById(mainAct.actionId).evidenceSource, 'user_reconcile');
      // Re-reconciling an already trusted action with opposite status MUST fail 409
      assert.equal((await call('POST', `/api/actions/${mainAct.actionId}/reconcile`, owner, { outcome: 'failed_safe', note: 'flip' })).status, 409);

      // 7. Frontend UI static + render assertions:
      //    - web/work-inspector-pane.js & workstream-diagnostics MUST NOT guide the user to tell the model to call kith_action_reconcile
      //    - workstream-diagnostics uncertain_action routes primary CTA directly to open_monitoring
      //    - web/work-monitoring-panel.js renders confirm/unlock buttons for non-email unverified actions and redirects email
      const inspectorSrc = fs.readFileSync(fileURLToPath(new URL('../web/work-inspector-pane.js', import.meta.url)), 'utf8');
      assert.doesNotMatch(inspectorSrc, /kith_action_reconcile/, 'web/work-inspector-pane.js must not instruct model to call kith_action_reconcile');
      assert.match(inspectorSrc, /data-unverified-action/, 'web/work-inspector-pane.js must navigate to unverified actions section');

      const diagUnv = h.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'pi_diag_check',
        title: 'Diag Post', content: 'diag body', taskId: 't_diag_1', scopeId: 'ws:verify-api',
      });
      h.actionGuard.finish({ actionId: diagUnv.actionId, status: 'uncertain', note: 'timeout' }, { taskId: 't_diag_1', scopeId: 'ws:verify-api' }, 'reserved', 'adapter');
      const diagDetail = h.workstreams.getWorkstreamDetail('verify-api');
      assert.equal(diagDetail.workstream.diagnosis?.code, 'uncertain_action');
      assert.equal(diagDetail.workstream.diagnosis?.actions?.[0]?.kind, 'open_monitoring', 'uncertain_action primary CTA must open monitoring panel for human verification');
      assert.doesNotMatch(JSON.stringify(diagDetail.workstream.diagnosis), /kith_action_reconcile/, 'uncertain_action diagnosis must not instruct model to call kith_action_reconcile');

      // Orphan actionId (no taskId) verified without explicit taskId MUST NOT settle an unrelated needs_human_check task in the same scope
      const unrelatedHc = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Unrelated HC', project: 'verify-api', queueProfile: 'workspace', sideEffect: true,
        payload: { project: 'verify-api', autonomy: 'full' },
      }).task;
      const uhcClaim = h.lifecycle.claim(unrelatedHc);
      assert.equal(uhcClaim.claimed, true);
      h.lifecycle.pauseForReview(unrelatedHc.id, 'approval_interrupted', { attemptId: uhcClaim.attempt.id, recovery: true });
      const orphanActionId = 'act_orphan_no_task';
      h.store.actions.reserve({
        id: orphanActionId, scopeId: 'ws:verify-api', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_orphan_no_task', title: 'Orphan post',
      });
      h.store.actions.markAllReservedUncertain('orphan timeout');
      // Clear diagUnv first so orphanActionId is the sole unverified action
      h.actionGuard.reconcileByUser({ actionId: diagUnv.actionId, status: 'confirmed', note: 'cleanup' }, { taskId: 't_diag_1', scopeId: 'ws:verify-api' });
      const orphanRes = await call('POST', wsConfirmUrl, owner, { actionId: orphanActionId, outcome: 'confirmed', note: 'verified orphan only' });
      assert.equal(orphanRes.status, 200);
      assert.equal(h.store.actions.getById(orphanActionId).evidenceSource, 'user_reconcile');
      assert.equal(h.store.tasks.getById(unrelatedHc.id).status, 'needs_human_check', 'verifying orphan actionId must not cancel unrelated needs_human_check task');

      const panelHtml = renderMonitoringPanel({
        workstream: { slug: 'verify-api', businessHealth: [] },
        unverifiedActions: [
          {
            id: 'act_ui_csdn', platform: 'csdn', account: 'me', actionType: 'publish', status: 'confirmed',
            evidenceSource: 'model_reconcile', title: 'CSDN Post', taskId: 't_ui_1',
            externalUrl: 'https://blog.csdn.net/me/p/9', updatedAt: new Date().toISOString(),
          },
          {
            id: 'act_ui_mail', platform: 'email', account: 'u@example.test', actionType: 'send', status: 'uncertain',
            evidenceSource: 'adapter', title: 'Protected Mail', taskId: 't_ui_2', updatedAt: new Date().toISOString(),
          },
        ],
      });
      assert.match(panelHtml, /data-unverified-actions/);
      assert.match(panelHtml, /data-unverified-action="act_ui_csdn"/);
      assert.match(panelHtml, /data-action-verify="act_ui_csdn"[^>]*data-outcome="confirmed"[^>]*>确认已生效/);
      assert.match(panelHtml, /data-action-verify="act_ui_csdn"[^>]*data-outcome="failed_safe"[^>]*>确认未发出（解除防重）/);
      assert.doesNotMatch(panelHtml, /data-action-verify="act_ui_mail"/, 'controlled email must not render generic verify buttons');
      assert.match(panelHtml, /邮件委托/, 'controlled email must direct user to mail mandate review');
    } finally {
      await web.stop();
      await h.close();
    }
  });
});

test('Hardening P1-2: auto triggers (wakeup, monitor, webhook, signal, continue) and claim-stage prepareTask stay blocked with waiting_verification while unverified action exists, and resume after user confirmation', async () => {
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, { startTaskLane: false, startCoordinator: false });
    try {
      const slug = 'auto-vs-manual';
      h.workstreams.createWorkstream({
        slug, title: 'Auto vs Manual', autonomy: 'full', platforms: ['CSDN'], nextStep: '发布并回复评论',
      });

      // Seed an unverified action (model_reported confirmed) with NO needs_human_check and NO circuit
      const unv = h.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'pi_unv_gate',
        content: 'unverified post', taskId: 't_done_prev', scopeId: `ws:${slug}`,
      });
      h.actionGuard.finish(
        { actionId: unv.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/article/details/77', note: 'model self report' },
        { taskId: 't_done_prev', scopeId: `ws:${slug}` }, 'reserved', 'model_reported',
      );
      assert.equal(h.store.tasks.listActive().length, 0);
      assert.equal(h.store.schedule.getCircuit(slug), null);

      // 1. Direct automatic triggers MUST all return waiting_verification without creating any task
      for (const source of ['monitor', 'wakeup', 'webhook', 'signal', 'continue']) {
        const res = h.runtime.triggerStep(slug, { source, actor: 'system', summary: `auto ${source}` });
        assert.equal(res.accepted, false, `${source} must be blocked while unverified action exists`);
        assert.equal(res.reason, 'waiting_verification', `${source} reason must be waiting_verification`);
      }
      assert.equal(h.store.tasks.listActive().length, 0, 'no writable task may be created by auto triggers');

      // 2. Scheduled wakeup onWakeup MUST return 'defer' and create 0 tasks
      const wakeDisp = h.runtime.onWakeup({
        topicKey: `ws:${slug}`, note: 'scheduled check', wakeAtIso: new Date(Date.now() - 1000).toISOString(),
      });
      assert.equal(wakeDisp, 'defer', 'onWakeup must defer while unverified action exists');
      assert.equal(h.store.tasks.listActive().length, 0);

      // 3. Monitor event routed / flushed MUST stay safely queued (not dropped, not dispatched into writable task)
      const ev = h.store.events.ingest({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'raw_gate_1', businessKey: 'csdn:comment:gate1', targetSlug: slug,
        title: 'New Comment', summary: 'Reader asked question', payload: {},
      }).record;
      h.runtime.getEventRouter().flushWorkstream(slug);
      assert.equal(h.store.tasks.listActive().length, 0, 'flushWorkstream must not dispatch writable task while unverified action exists');
      assert.equal(h.store.events.listBySlug(slug).find((e) => e.id === ev.id)?.status, 'queued', 'monitor event must stay safely queued');

      // 4. Claim-stage guard (prepareTask): even if a writable task was already queued BEFORE the unverified action appeared,
      //    prepareTask MUST defer it instead of letting TaskLaneManager claim & execute it!
      const preQueued = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Pre-queued writable', project: slug, queueProfile: 'workspace', sideEffect: true,
        payload: { project: slug, autonomy: 'full', trigger: { source: 'monitor', summary: 'pre-queued' } },
      }).task;
      const prepBlocked = prepareTask(preQueued, {
        workstreams: h.workstreams,
        taskRepo: h.store.tasks,
        actionRepo: h.store.actions,
        scheduleRepo: h.store.schedule,
        schedulerControl: h.store.schedulerControl,
        memory: h.mem,
      });
      assert.equal(prepBlocked, 'defer', 'claim-stage prepareTask must defer writable task when unverified action exists');
      h.lifecycle.cancel(preQueued.id);

      // 5. Manual trigger is forced into strictly read-only reconcile mode (never writable)
      const manual = h.runtime.triggerStep(slug, { source: 'user', actor: 'user', summary: '手动点运行' });
      assert.equal(manual.accepted, true);
      assert.equal(manual.task.sideEffect, false, 'manual trigger under unverified action must have sideEffect=false');
      assert.equal(manual.task.capabilityCeiling?.readOnly, true, 'manual trigger must set capabilityCeiling.readOnly=true');
      assert.equal(JSON.parse(manual.task.payloadJson).recoveryMode, 'reconcile_readonly');
      h.lifecycle.cancel(manual.task.id);

      // 6. Once user confirms the unverified action, deferred monitor event & scheduled wakeup resume cleanly!
      const confirmed = h.runtime.confirmVerification(slug, {
        actionId: unv.actionId, outcome: 'confirmed', note: '人工核验已发布',
      });
      assert.equal(confirmed.ok, true);
      assert.equal(confirmed.settled, true);

      // confirmVerification flushed the pending monitor event -> now dispatched into a writable task!
      const evAfter = h.store.events.listBySlug(slug).find((e) => e.id === ev.id);
      assert.equal(evAfter?.status, 'dispatched', 'deferred monitor event must resume and dispatch after verification settles');
      const resumedTask = h.store.tasks.listActive().find((t) => t.scopeId === `ws:${slug}` && t.kind === 'workstream-step');
      assert.ok(resumedTask, 'monitor event must create writable task after verification settles');
      assert.equal(resumedTask.sideEffect, true);
      const rClaim = h.lifecycle.claim(resumedTask);
      h.lifecycle.complete(resumedTask.id, rClaim.attempt.id, { taskId: resumedTask.id, scopeId: `ws:${slug}`, status: 'done', summary: 'done', finishedAt: new Date().toISOString() });

      // Scheduled wakeup onWakeup now succeeds (returns true) and dispatches writable task!
      const wakeAfter = h.runtime.onWakeup({
        topicKey: `ws:${slug}`, note: 'scheduled check resumed', wakeAtIso: new Date(Date.now() - 500).toISOString(),
      });
      assert.equal(wakeAfter, true, 'onWakeup must resume and return true once verification settles');
      const wakeTask = h.store.tasks.listActive().find((t) => t.scopeId === `ws:${slug}` && t.kind === 'workstream-step');
      assert.ok(wakeTask);
      assert.equal(wakeTask.sideEffect, true);
      const wClaim = h.lifecycle.claim(wakeTask);
      h.lifecycle.complete(wakeTask.id, wClaim.attempt.id, { taskId: wakeTask.id, scopeId: `ws:${slug}`, status: 'done', summary: 'done', finishedAt: new Date().toISOString() });

      // 7. End-to-end ProactiveEngine wake_when deferral -> automatic resume on confirmVerification (without extra manual tick)
      const unv2 = h.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'pi_unv_proactive_wake',
        content: 'unverified post 2', taskId: 't_done_prev_2', scopeId: `ws:${slug}`,
      });
      h.actionGuard.finish(
        { actionId: unv2.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/article/details/78', note: 'model claim' },
        { taskId: 't_done_prev_2', scopeId: `ws:${slug}` }, 'reserved', 'model_reported',
      );
      const dueIso = new Date(Date.now() - 1000).toISOString();
      h.store.proactive.setWakeWhen(`ws:${slug}`, 'auto resume wake', dueIso);
      await h.proactive.checkTransitionWindow(new Date());
      assert.equal(h.store.tasks.listActive().length, 0, 'due wake_when must stay deferred while unverified action exists');
      assert.equal(h.store.proactive.listDueWakeups(new Date().toISOString()).length, 1, 'deferred wake_when must not be cleared');

      const c2 = h.runtime.confirmVerification(slug, { actionId: unv2.actionId, outcome: 'confirmed', note: 'user confirmed' });
      assert.equal(c2.ok, true);
      assert.equal(c2.settled, true);
      await until(
        () => h.store.tasks.listActive().some((t) => t.scopeId === `ws:${slug}` && t.kind === 'workstream-step'),
        2000,
        'deferred proactive wake_when must automatically fire once confirmVerification settles',
      );
      assert.equal(h.store.proactive.listDueWakeups(new Date().toISOString()).length, 0);
    } finally {
      await h.close();
    }
  });
});

test('Hardening P1-3: 120 newer trusted confirmed records cannot push an old unverified action out of scope detection or execution gates', async () => {
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, { startTaskLane: false, startCoordinator: false });
    try {
      const slug = 'buried-unverified';
      const scopeId = `ws:${slug}`;
      h.workstreams.createWorkstream({ slug, title: 'Buried Unverified', autonomy: 'full', platforms: ['CSDN'] });

      // Insert 1 old unverified action (model_reported confirmed)
      const oldUnv = h.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'publish', publishIntentId: 'pi_old_buried',
        content: 'old unverified post', taskId: 't_old_buried', scopeId,
      });
      h.actionGuard.finish(
        { actionId: oldUnv.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/p/1', note: 'model claim' },
        { taskId: 't_old_buried', scopeId }, 'reserved', 'model_reported',
      );

      // Append 120 newer trusted adapter confirmed records in the exact same scope (>100 old limit)
      for (let i = 1; i <= 120; i += 1) {
        const r = h.actionGuard.reserve({
          platform: 'csdn', account: 'me', actionType: 'reply', targetKey: `comment:buried_${i}`,
          content: `trusted reply #${i}`, taskId: `t_trusted_${i}`, scopeId,
        });
        assert.equal(r.allowed, true);
        const f = h.actionGuard.finish(
          { actionId: r.actionId, status: 'confirmed', externalId: `ext_${i}`, externalUrl: `https://blog.csdn.net/me/p/100#${i}` },
          { taskId: `t_trusted_${i}`, scopeId }, 'reserved', 'adapter',
        );
        assert.equal(f.updated, true);
      }

      // Sanity check: listRecent({ scopeId, limit: 100 }) no longer contains oldUnv
      assert.equal(h.store.actions.listRecent({ scopeId, limit: 100 }).some((a) => a.id === oldUnv.actionId), false);

      // 1. Direct SQLite listUnverifiedByScope & listScopeUnverifiedActions MUST 100% detect oldUnv
      const fromRepo = h.store.actions.listUnverifiedByScope(scopeId);
      assert.deepEqual(fromRepo.map((a) => a.id), [oldUnv.actionId]);
      const fromHelper = listScopeUnverifiedActions(h.store.actions, scopeId);
      assert.deepEqual(fromHelper.map((a) => a.id), [oldUnv.actionId]);

      // 2. Detail view unverifiedActions MUST surface oldUnv
      const detail = h.workstreams.getWorkstreamDetail(slug);
      assert.deepEqual((detail.unverifiedActions || []).map((a) => a.id), [oldUnv.actionId]);

      // 3. Auto trigger MUST still return waiting_verification (zero blind bypass!)
      const autoTrig = h.runtime.triggerStep(slug, { source: 'monitor', actor: 'system', summary: 'new monitor event' });
      assert.equal(autoTrig.accepted, false);
      assert.equal(autoTrig.reason, 'waiting_verification');

      // 4. Manual trigger MUST still be forced strictly read-only
      const manualTrig = h.runtime.triggerStep(slug, { source: 'user', actor: 'user', summary: 'manual run' });
      assert.equal(manualTrig.accepted, true);
      assert.equal(manualTrig.task.sideEffect, false);
      assert.equal(manualTrig.task.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(manualTrig.task.payloadJson).recoveryMode, 'reconcile_readonly');
    } finally {
      await h.close();
    }
  });
});

test('Hardening P1-4: verifying task A never clears task B effect_started circuit across confirmVerification, step-commit, and startup-recovery until B itself is verified', async () => {
  // Subcase 1: confirmVerification(A) must preserve B's effect_started circuit & waitFor='circuit_open' until B is verified
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, { startTaskLane: false, startCoordinator: false });
    try {
      const slug = 'dual-circuit-confirm';
      h.workstreams.createWorkstream({ slug, title: 'Dual Circuit', autonomy: 'full', platforms: ['CSDN', 'X'] });

      // Task A: needs_human_check (interrupted with sideEffect)
      const taskA = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Task A', project: slug, queueProfile: 'workspace', sideEffect: true,
        payload: { project: slug, autonomy: 'full' },
      }).task;
      const aClaim1 = h.lifecycle.claim(taskA);
      assert.equal(aClaim1.claimed, true);
      h.lifecycle.markSideEffect(taskA.id, aClaim1.attempt.id);
      h.lifecycle.pauseForReview(taskA.id, 'crash_interrupted', { attemptId: aClaim1.attempt.id, recovery: true });

      // Task B: failed after effectStarted and owns the workstream's effect_started circuit (with NO trusted verification)
      const taskB = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Task B', project: slug, queueProfile: 'workspace', sideEffect: true,
        payload: { project: slug, autonomy: 'full' },
      }).task;
      const bClaim1 = h.lifecycle.claim(taskB);
      assert.equal(bClaim1.claimed, true);
      h.lifecycle.markSideEffect(taskB.id, bClaim1.attempt.id);
      h.lifecycle.complete(taskB.id, bClaim1.attempt.id, { taskId: taskB.id, scopeId: `ws:${slug}`, status: 'failed', summary: 'ECONNRESET after click', finishedAt: new Date().toISOString() });
      h.store.schedule.openCircuit(slug, taskB.id, 'effect_started');
      h.workstreams.updateWorkstream(slug, { waitFor: 'circuit_open', waitReason: 'Task B effect_started' });

      // Operator verifies ONLY Task A
      const resA = h.runtime.confirmVerification(slug, { taskId: taskA.id, outcome: 'confirmed', note: 'verified A live' });
      assert.equal(resA.ok, true);
      assert.equal(resA.settled, true);
      assert.equal(h.store.tasks.getById(taskA.id).status, 'cancelled', 'Task A is settled cleanly');

      // Task B's effect_started circuit MUST remain intact (and wait_for never duplicates 'circuit_open')!
      assert.equal(h.store.schedule.getCircuit(slug)?.taskId, taskB.id, 'confirming A must NOT clear B effect_started circuit');
      assert.equal(h.store.schedule.getCircuit(slug)?.reason, 'effect_started');
      assert.equal(h.workstreams.getWorkstream(slug).phase, 'circuit_open', 'confirming A must keep phase=circuit_open');
      assert.equal(h.store.workstreams.getBySlug(slug).waitFor, undefined, 'workstreams.wait_for must not duplicate circuit_open');

      // Now operator verifies Task B -> B's circuit finally clears (while B remains failed terminal!)
      const resB = h.runtime.confirmVerification(slug, { taskId: taskB.id, outcome: 'failed_safe', note: 'verified B did not post' });
      assert.equal(resB.ok, true);
      assert.equal(resB.settled, true);
      assert.equal(h.store.schedule.getCircuit(slug), null, 'confirming B clears B effect_started circuit');
      assert.notEqual(h.workstreams.getWorkstream(slug).phase, 'circuit_open');
      assert.equal(h.store.tasks.getById(taskB.id).status, 'failed', 'terminal failed status of B is preserved');
    } finally {
      await h.close();
    }
  });

  // Subcase 2: workstream-step-commit (onTaskCompleted) & startup-recovery (clearCircuitOnWorkstreamRecovery & recoverInterruptedOnStartup)
  //            must NOT clear B's effect_started circuit when reconciling/completing A!
  await withTempDir(async (ws) => {
    const h = createRealHarness(ws, { startTaskLane: false, startCoordinator: false });
    try {
      const slug = 'dual-circuit-commit-startup';
      h.workstreams.createWorkstream({ slug, title: 'Dual Commit Startup', autonomy: 'full', platforms: ['CSDN'] });

      // Task A: needs_human_check
      const taskA = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Task A', project: slug, queueProfile: 'workspace', sideEffect: true,
        payload: { project: slug, autonomy: 'full' },
      }).task;
      const aClaim2 = h.lifecycle.claim(taskA);
      assert.equal(aClaim2.claimed, true);
      h.lifecycle.markSideEffect(taskA.id, aClaim2.attempt.id);
      h.lifecycle.pauseForReview(taskA.id, 'crash_interrupted', { attemptId: aClaim2.attempt.id, recovery: true });

      // Task B: failed after effectStarted and owns effect_started circuit (unverified)
      const taskB = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Task B', project: slug, queueProfile: 'workspace', sideEffect: true,
        payload: { project: slug, autonomy: 'full' },
      }).task;
      const bClaim2 = h.lifecycle.claim(taskB);
      assert.equal(bClaim2.claimed, true);
      h.lifecycle.markSideEffect(taskB.id, bClaim2.attempt.id);
      h.lifecycle.complete(taskB.id, bClaim2.attempt.id, { taskId: taskB.id, scopeId: `ws:${slug}`, status: 'failed', summary: 'failed mid-publish', finishedAt: new Date().toISOString() });
      h.store.schedule.openCircuit(slug, taskB.id, 'effect_started');
      h.workstreams.updateWorkstream(slug, { waitFor: 'circuit_open', waitReason: 'Task B effect_started' });

      // A readonly reconcile step superseding ONLY Task A finishes done with trusted verification for A (NOT B)
      const recA = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Reconcile A', project: slug, queueProfile: 'workspace', sideEffect: false,
        payload: { project: slug, autonomy: 'manual', recoveryMode: 'reconcile_readonly', supersedesTaskId: taskA.id, trigger: { source: 'user', summary: 'reconcile A' } },
      }).task;
      const recAClaim = h.lifecycle.claim(recA);
      assert.equal(recAClaim.claimed, true);
      h.store.verifications.upsert({
        taskId: taskA.id, operationKey: '__task__', scopeId: `ws:${slug}`,
        status: 'confirmed', evidenceSource: 'verified_readonly', verifiedAt: new Date().toISOString(),
      });
      const doneRecA = { taskId: recA.id, scopeId: `ws:${slug}`, status: 'done', summary: 'A reconciled', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(recA.id, recAClaim.attempt.id, doneRecA, 'A checked\n```kith-result\n{"status":"completed","summary":"A reconciled"}\n```');
      h.runtime.onTaskCompleted(h.store.tasks.getById(recA.id), doneRecA, 'A checked\n```kith-result\n{"status":"completed","summary":"A reconciled"}\n```');

      // Task A settled, but Task B's circuit & phase='circuit_open' MUST survive onTaskCompleted!
      assert.equal(h.store.tasks.getById(taskA.id).status, 'cancelled');
      assert.equal(h.store.schedule.getCircuit(slug)?.taskId, taskB.id, 'step-commit settling A must NOT clear B effect_started circuit');
      assert.equal(h.workstreams.getWorkstream(slug).phase, 'circuit_open');

      // Also verify incomplete & blocked reports from another step cannot clear B's circuit_open phase
      for (const [idx, kithResult] of [
        '{"status":"incomplete","summary":"partial"}',
        '{"status":"blocked","blocker":"monitor","summary":"wait monitor"}',
        '{"status":"blocked","blocker":"user","summary":"ask user"}',
      ].entries()) {
        const extraStep = h.tasks.dispatchTask({
          kind: 'workstream-step', title: `Extra Step ${idx}`, project: slug, queueProfile: 'workspace', sideEffect: false,
          payload: { project: slug, autonomy: 'manual', recoveryMode: 'reconcile_readonly', trigger: { source: 'user', summary: 'check' } },
        }).task;
        const exClaim = h.lifecycle.claim(extraStep);
        assert.equal(exClaim.claimed, true);
        const recExtra = { taskId: extraStep.id, scopeId: `ws:${slug}`, status: 'done', summary: `extra ${idx}`, finishedAt: new Date().toISOString() };
        const rawExtra = `out\n\`\`\`kith-result\n${kithResult}\n\`\`\``;
        h.lifecycle.complete(extraStep.id, exClaim.attempt.id, recExtra, rawExtra);
        h.runtime.onTaskCompleted(h.store.tasks.getById(extraStep.id), recExtra, rawExtra);
        assert.equal(h.store.schedule.getCircuit(slug)?.taskId, taskB.id, `extra step ${idx} must keep B circuit`);
        assert.equal(h.workstreams.getWorkstream(slug).circuit?.taskId, taskB.id, `extra step ${idx} must keep projected circuit=B`);
        assert.equal(h.store.workstreams.getBySlug(slug).waitFor, undefined, `extra step ${idx} must not write waitFor=circuit_open`);
      }

      // Non-workstream recovery task finishing done MUST NOT clear B's unverified effect_started circuit via settleCompletedWorkstreamRecovery
      const nonStep = h.tasks.dispatchTask({
        kind: 'research', title: 'Unrelated research', project: slug, queueProfile: 'workspace', sideEffect: false,
        payload: { project: slug },
      }).task;
      const nsClaim = h.lifecycle.claim(nonStep);
      assert.equal(nsClaim.claimed, true);
      const nonStepReceipt = { taskId: nonStep.id, scopeId: `ws:${slug}`, status: 'done', summary: 'done research', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(nonStep.id, nsClaim.attempt.id, nonStepReceipt);
      h.runtime.settleCompletedWorkstreamRecovery(nonStepReceipt);
      assert.equal(h.store.schedule.getCircuit(slug)?.taskId, taskB.id, 'settleCompletedWorkstreamRecovery must NOT clear B unverified effect_started circuit');
      assert.equal(h.workstreams.getWorkstream(slug).circuit?.taskId, taskB.id);

      // Startup recovery Loop #1 MUST NOT clear B's effect_started circuit just because latest run is done
      h.runtime.recoverInterruptedOnStartup();
      assert.equal(h.store.schedule.getCircuit(slug)?.taskId, taskB.id, 'recoverInterruptedOnStartup must NOT clear B unverified effect_started circuit');
      assert.equal(h.workstreams.getWorkstream(slug).circuit?.taskId, taskB.id);

      // Once B itself is verified by user, B's circuit finally clears
      const resB = h.runtime.confirmVerification(slug, { taskId: taskB.id, outcome: 'confirmed', note: 'verified B live' });
      assert.equal(resB.ok, true);
      assert.equal(resB.settled, true);
      assert.equal(h.store.schedule.getCircuit(slug), null);
      assert.equal(h.workstreams.getWorkstream(slug).circuit, null);
    } finally {
      await h.close();
    }
  });
});
