import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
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
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { planEventSettlement } from '../dist/runtime/workstreams/event-settlement.js';
import { scheduledExecutionOp } from '../dist/runtime/workstreams/scheduled-evidence.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { taskExecutionSlice } from '../dist/runtime/workstreams/workstream-task-contract.js';
import { evaluateRootVerification } from '../dist/runtime/workstreams/workstream-verification.js';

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
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, {
    workstreams: store.workstreams,
    schedulerControl: store.schedulerControl,
    locks,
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
    bus, dbPath, store, mem, tasks, workstreams, runtime, taskLane, coord, actionGuard, calls, deliveredReceipts,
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
        assert.equal(h.store.tasks.claim(task), true);
        h.store.tasks.markSideEffect(task.id);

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
        h.store.tasks.updateStatus(task.id, 'cancelled');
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
    assert.ok(LATEST_SCHEMA_VERSION >= 32);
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

      // Verify DB-level v32 partial unique indexes also enforce blocking against raw duplicate inserts
      const sample = store.actions.getById(untrustedCases[0].actionId);
      const rawDb = new DatabaseSync(dbPath);
      try {
        assert.throws(() => {
          rawDb.prepare(
            `INSERT INTO external_actions (id, task_id, scope_id, platform, account, action_type, content_hash, status, created_at, updated_at)
             VALUES ('act_raw_dup', 't_raw', 'ws:dedup', ?, ?, ?, ?, 'reserved', ?, ?)`,
          ).run(sample.platform, sample.account, sample.actionType, sample.contentHash, sample.createdAt, sample.updatedAt);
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
      const oldIso = '2025-01-01T00:00:00.000Z';
      for (const [idx, st] of ['confirmed', 'failed_safe'].entries()) {
        const tid = `t_arch_${st}`;
        store.tasks.create({
          id: tid, kind: 'workstream-step', title: `Old ${st}`, queueProfile: 'workspace',
          scopeId: 'ws:arch', status: 'queued', idempotencyKey: `k_arch_${idx}`, sideEffect: true,
          payloadJson: JSON.stringify({ project: 'arch' }), createdAt: oldIso, updatedAt: oldIso,
        });
        assert.equal(store.tasks.claim(store.tasks.getById(tid)), true);
        const r = guard.reserve({ platform: 'x', account: 'me', actionType: 'publish', content: `old ${st}`, taskId: tid, scopeId: 'ws:arch' });
        guard.finish({ actionId: r.actionId, status: st, externalUrl: 'https://x.com/me/status/1', note: 'model claim' }, { taskId: tid, scopeId: 'ws:arch' }, 'reserved', 'model_reported');
        store.tasks.finish({ taskId: tid, scopeId: 'ws:arch', status: 'done', summary: 'done', finishedAt: oldIso });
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

  // v31 -> v32 migration safely deduplicates legacy duplicate untrusted failed_safe rows without crashing
  await withTempDir(async (ws) => {
    const dbPath = path.join(ws, 'legacy-v31.db');
    const raw = new DatabaseSync(dbPath);
    try {
      runSqliteMigrations(raw, { projectSlug }, 31);
      raw.prepare(
        `INSERT INTO external_actions (id, task_id, scope_id, platform, account, action_type, content_hash, target_key, publish_intent_id, evidence_source, status, created_at, updated_at)
         VALUES (?, ?, 'ws:mig', 'csdn', 'me', 'publish', 'h_dup', 'tk_dup', 'pi_dup', 'model_reported', 'failed_safe', ?, ?)`,
      ).run('act_old', 't_old', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      raw.prepare(
        `INSERT INTO external_actions (id, task_id, scope_id, platform, account, action_type, content_hash, target_key, publish_intent_id, evidence_source, status, created_at, updated_at)
         VALUES (?, ?, 'ws:mig', 'csdn', 'me', 'publish', 'h_dup', 'tk_dup', 'pi_dup', 'model_reported', 'failed_safe', ?, ?)`,
      ).run('act_new', 't_new', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    } finally { raw.close(); }

    const upgraded = createSqliteStorage(dbPath, ws, { projectSlug });
    try {
      assert.equal(upgraded.getSchemaVersion(), LATEST_SCHEMA_VERSION);
      assert.equal(upgraded.actions.getById('act_old'), null);
      assert.equal(upgraded.actions.getById('act_new')?.status, 'failed_safe');
      const blocked = upgraded.actions.reserve({
        id: 'act_after_mig', taskId: 't_after', scopeId: 'ws:mig', platform: 'csdn', account: 'me',
        actionType: 'publish', contentHash: 'h_dup', targetKey: 'tk_dup', publishIntentId: 'pi_dup',
      });
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.actionId, 'act_new');
    } finally {
      upgraded.close();
    }
  });
});

test('P1-4: store.tasks.finish() rejects all 6 non-running states and store.tasks.updateStatus() refuses overwriting terminal states', async () => {
  await withTempDir(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus);
    const now = new Date().toISOString();

    const makeTaskInState = (state, idx) => {
      const t = tasks.dispatchTask({ kind: 'ops', title: `Task ${state} ${idx}`, payload: {} }).task;
      if (state === 'queued') return store.tasks.getById(t.id);
      if (state === 'waiting_approval') {
        assert.equal(store.tasks.claim(t), true);
        store.tasks.updateStatus(t.id, 'waiting_approval');
        return store.tasks.getById(t.id);
      }
      if (state === 'needs_human_check') {
        assert.equal(store.tasks.claim(t), true);
        store.tasks.updateStatus(t.id, 'needs_human_check', undefined, 'crash_interrupted');
        return store.tasks.getById(t.id);
      }
      assert.equal(store.tasks.claim(t), true);
      if (state === 'done' || state === 'failed') {
        store.tasks.finish({ taskId: t.id, scopeId: t.scopeId, status: state, summary: `orig ${state}`, finishedAt: now }, `raw ${state}`);
        return store.tasks.getById(t.id);
      }
      store.tasks.updateStatus(t.id, 'cancelled', JSON.stringify({ taskId: t.id, status: 'cancelled', summary: 'orig cancelled', finishedAt: now }));
      return store.tasks.getById(t.id);
    };

    try {
      const forbiddenFinishStates = ['queued', 'waiting_approval', 'needs_human_check', 'done', 'failed', 'cancelled'];
      for (const [idx, state] of forbiddenFinishStates.entries()) {
        const t = makeTaskInState(state, idx);
        const beforePending = store.tasks.listPendingDeliveries().length;
        const origReceipt = t.receipt;
        assert.throws(
          () => store.tasks.finish({ taskId: t.id, scopeId: t.scopeId, status: 'done', summary: 'forged finish', finishedAt: now }, 'forged'),
          /no longer running/i,
          `finish() must reject status=${state}`,
        );
        const after = store.tasks.getById(t.id);
        assert.equal(after.status, state, `status mutated after rejected finish() on ${state}`);
        assert.deepEqual(after.receipt, origReceipt, `receipt mutated after rejected finish() on ${state}`);
        assert.equal(store.tasks.listPendingDeliveries().length, beforePending);
      }

      // finish() must also reject non-terminal receipt status even on a running task
      const runningTask = tasks.dispatchTask({ kind: 'ops', title: 'Running', payload: {} }).task;
      assert.equal(store.tasks.claim(runningTask), true);
      assert.throws(
        () => store.tasks.finish({ taskId: runningTask.id, scopeId: runningTask.scopeId, status: 'running', summary: 'bad', finishedAt: now }),
        /Invalid terminal receipt status/i,
      );
      assert.equal(store.tasks.getById(runningTask.id).status, 'running');

      // updateStatus() must reject overwriting any terminal state (done, failed, cancelled)
      const allStatuses = ['queued', 'running', 'waiting_approval', 'needs_human_check', 'done', 'failed', 'cancelled'];
      for (const [idx, termState] of ['done', 'failed', 'cancelled'].entries()) {
        const t = makeTaskInState(termState, 100 + idx);
        const origReceipt = t.receipt;
        for (const target of allStatuses) {
          assert.throws(
            () => store.tasks.updateStatus(
              t.id, target,
              JSON.stringify({ taskId: t.id, status: target, summary: 'forged overwrite', finishedAt: now }),
            ),
            /Cannot overwrite terminal task/i,
            `updateStatus(${termState} -> ${target}) must throw`,
          );
          assert.throws(
            () => store.tasks.updateStatus(t.id, target),
            /Cannot overwrite terminal task/i,
            `updateStatus(${termState} -> ${target}, no receipt) must throw`,
          );
          const after = store.tasks.getById(t.id);
          assert.equal(after.status, termState);
          assert.deepEqual(after.receipt, origReceipt);
        }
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
          assert.equal(h.store.tasks.claim(task), true);
          h.store.tasks.markSideEffect(task.id);
          // Finish directly while coordinator is NOT running -> leaves receipt undelivered in pending_task_deliveries
          h.store.tasks.finish(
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
      h.store.tasks.updateStatus(orphan.id, 'cancelled');
      const rawDb = new DatabaseSync(h.dbPath);
      try {
        rawDb.prepare('INSERT INTO pending_task_deliveries (task_id, raw_output) VALUES (?, NULL)').run(orphan.id);
      } finally { rawDb.close(); }

      const valid = h.tasks.dispatchTask({ kind: 'research', title: 'Valid', payload: {} }).task;
      validId = valid.id;
      assert.equal(h.store.tasks.claim(valid), true);
      h.store.tasks.finish({ taskId: valid.id, scopeId: valid.scopeId, status: 'done', summary: 'valid done', finishedAt: now }, 'valid body');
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
      assert.equal(h.store.tasks.claim(orig), true);
      h.store.tasks.markSideEffect(orig.id);
      const origAct = h.actionGuard.reserve({
        platform: 'csdn', account: 'me', actionType: 'publish', content: 'old post', taskId: orig.id, scopeId: 'ws:sibling-lock',
      });
      h.actionGuard.finish({ actionId: origAct.actionId, status: 'uncertain', note: 'timeout' }, { taskId: orig.id, scopeId: 'ws:sibling-lock' }, 'reserved', 'adapter');
      h.store.tasks.updateStatus(orig.id, 'needs_human_check', undefined, 'crash_interrupted');

      // Concurrent healthy live sibling task holding an in-flight reserved lock in the same scope
      const sibling = h.tasks.dispatchTask({
        kind: 'media-render', title: 'Live Sibling', project: 'sibling-lock', queueProfile: 'heavy', sideEffect: true,
        payload: { project: 'sibling-lock' },
      }).task;
      assert.equal(h.store.tasks.claim(sibling), true);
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
      assert.equal(blockedRes.settled, false, 'untrusted model_reported action in scope must still block settlement');
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');

      // Once that untrusted action is reconciled by user, ONLY the healthy live sibling reserved lock remains -> orig settles cleanly!
      const settledRes = h.runtime.confirmVerification('sibling-lock', {
        taskId: orig.id, actionId: unverifiedSiblingAct.actionId, outcome: 'confirmed', note: 'verified other',
      });
      assert.equal(settledRes.ok, true);
      assert.equal(settledRes.settled, true, 'healthy live sibling reserved lock must not block settling orig');
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');
      assert.equal(h.store.tasks.getById(sibling.id).status, 'running');
      assert.equal(h.store.actions.getById(liveAct.actionId).status, 'reserved');
    } finally {
      await h.close();
    }
  });
});
