import {taskExecutionSlice} from '../dist/runtime/workstreams/workstream-task-contract.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, timeoutMs = 4000, msg = 'condition timed out') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await delay(15);
  }
  assert.fail(msg);
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-b12-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  });
}

function createFullHarness(ws, opts = {}) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const locks = new ResourceLockManager(store.locks);
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, {
    workstreams: store.workstreams, schedulerControl: store.schedulerControl, locks,
  });
  let rtRef = null;
  const proactive = new ProactiveEngine(store.proactive, mem, { notify: async () => {} }, bus, undefined, (w) => rtRef?.onWakeup(w) ?? false);
  const skills = new SkillLoader(ws, parseFrontmatter);
  const activity = new WorkstreamActivityTracker({ eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null });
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
    sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
    eventBus: bus, retryBaseMs: opts.retryBaseMs ?? 25, halfOpenDelayMs: 60_000,
  });
  rtRef = runtime;
  runtime.start();

  const calls = [];
  const taskLane = new TaskLaneManager({
      permissionServices:{isTaskPlanActive:task=>{const slice=taskExecutionSlice(task);const live=workstreams.getWorkContext(task.scopeId?.slice(3)||'');return Boolean(slice&&live&&slice.goalId===task.scopeId&&(JSON.parse(task.payloadJson).recoveryMode==='reconcile_readonly'||!slice.planBodyRevision||live.bodyRevision===slice.planBodyRevision));},checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
    workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks,
    actionRepo: store.actions, scheduleRepo: store.schedule, schedulerControl: store.schedulerControl,
    onResume: () => runtime.resumeScheduling(),
    engine: {
      name: 'mock-worker',
      async createSession(sOpts) {
        return {
          sessionId: `sess_${calls.length}_${Math.random().toString(36).slice(2, 6)}`,
          engine: 'mock-worker',
          async prompt(text) {
            const task = store.tasks.getById(sOpts.taskId);
            calls.push({ taskId: sOpts.taskId, text, task, payload: task ? JSON.parse(task.payloadJson) : {}, idx: calls.length });
            return await opts.onPrompt({ idx: calls.length - 1, taskId: sOpts.taskId, task, text, store, runtime, workstreams, actionGuard });
          },
          async cancel() {},
          async close() {},
        };
      },
    },
    sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
    capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ name: 'kith', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }) },
    externalMcps: { getServersForLane: () => [], listConfigs: () => [], getServerConfig: () => undefined },
    skills, memory: mem, workstreams, messageRepo: store.messages, billing: { record: () => {}, summarize: () => ({}) },
    maintenance: store.maintenance, notifier: { notify: async () => {} }, eventBus: bus,
  });

  const coord = new TaskCompletionCoordinator({
    eventBus: bus, outbox: store.tasks, readArtifact: (p) => store.maintenance.readArtifact(p),
    deliverWorkerReceipt: (task, receipt, raw) => runtime.onTaskCompleted(task, receipt, raw),
    onReceiptSettled: (receipt) => {
      const t = store.tasks.getById(receipt.taskId);
      if (t?.kind !== 'workstream-step' && receipt.status === 'done' && receipt.scopeId?.startsWith('ws:')) runtime.settleCompletedWorkstreamRecovery(receipt);
    },
    sendSystemFollowup: async () => ({ reply: 'ok' }),
    deliverFallback: () => {},
  });
  coord.start();

  return {
    bus, store, tasks, workstreams, runtime, taskLane, coord, actionGuard, calls,
    async close() {
      coord.dispose(); actionGuard.dispose(); runtime.dispose(); activity.dispose(); proactive.dispose();
      await taskLane.dispose(); store.close();
    },
  };
}

function seedInterruptedTask(store, { id, slug, title, reason = 'crash_interrupted', effectStarted = true }) {
  const now = new Date().toISOString();
  const task = {
    id: id ?? `task_root_${Math.random().toString(36).slice(2, 10)}`,
    kind: 'workstream-step',
    title,
    queueProfile: 'workspace',
    scopeId: `ws:${slug}`,
    status: 'queued',
    idempotencyKey: `idem_${Math.random().toString(36).slice(2, 10)}`,
    sideEffect: true,
    payloadJson: JSON.stringify({ project: slug, autonomy: 'full', trigger: { source: 'user', summary: title } }),
    resourceKeys: [`ws:${slug}`],
    createdAt: now,
    updatedAt: now,
  };
  store.tasks.create(task);
  const lifecycle = new TaskLifecycleService(store.tasks);
  const c = lifecycle.claim(task);
  if (effectStarted) lifecycle.markSideEffect(task.id, c.attempt.id);
  lifecycle.pauseForReview(task.id, reason, { attemptId: c.attempt.id, recovery: true });
  return store.tasks.getById(task.id);
}

test('Batch 1 (P0): reconcile_readonly bounded coordinator retry keeps original root and ignores worker-supplied next goal', async () => {
  await withTempDir(async (ws) => {
    const h = createFullHarness(ws, {
      onPrompt: async ({ idx }) => {
        if (idx === 0) {
          return {
            text: '本轮暂时查不到发布结果，下一步继续只读核对。\n```kith-result\n{"status":"incomplete","summary":"继续只读核对线上状态"}\n```',
            stopReason: 'end_turn', durationMs: 1, toolCalls: 0,
          };
        }
        return {
          text: '仍未确认结果。\n```kith-result\n{"status":"blocked","blocker":"user","summary":"请人工核对线上是否已发布"}\n```',
          stopReason: 'end_turn', durationMs: 1, toolCalls: 0,
        };
      },
    });
    try {
      h.workstreams.createWorkstream({ slug: 'auto-pub', title: 'Auto Pub', autonomy: 'full' });
      const orig = seedInterruptedTask(h.store, { slug: 'auto-pub', title: 'Publish' });

      h.runtime.recoverInterruptedOnStartup();
      h.taskLane.kick();
      await until(() => h.calls.length === 2, 4000, 'two bounded read-only verification turns execute');
      await until(() => h.workstreams.getWorkstream('auto-pub').waitFor === 'user', 4000, 'verification still awaits human evidence');
      await delay(80);assert.equal(h.calls.length,2);
      assert.notEqual(h.calls[1].payload.objective,'继续只读核对线上状态','worker nextGoal is not authoritative');

      // Both coordinator-owned verification slices remain strictly read-only.
      for (const c of h.calls) {
        assert.equal(c.payload.recoveryMode, 'reconcile_readonly');
        assert.equal(c.payload.autonomy, 'manual');
        assert.equal(c.task.sideEffect, false);
        assert.equal(c.task.capabilityCeiling?.readOnly, true);
        assert.equal(c.task.capabilityCeiling?.denyPlatformWrites, true);
        assert.equal(c.payload.supersedesTaskId, orig.id);
      }
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');

      // Manual click still stays read-only (0 writable worker runs!)
      const m = h.runtime.triggerStep('auto-pub', { source: 'user', actor: 'user', summary: '' });
      assert.equal(m.accepted, true);
      assert.equal(m.task.sideEffect, false);
      assert.equal(m.task.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(m.task.payloadJson).recoveryMode, 'reconcile_readonly');

      // Explicit confirmVerification('confirmed') settles root task WITHOUT starting a writable task.
      const ver = h.runtime.confirmVerification('auto-pub', { taskId: orig.id, outcome: 'confirmed', note: 'confirmed on live site' });
      assert.equal(ver.settled, true);
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');
    } finally { await h.close(); }
  });
});

test('Batch 1 (P0): login.resolved under pending verification wakes reconcile_readonly, NOT writable', async () => {
  await withTempDir(async (ws) => {
    const h = createFullHarness(ws, { onPrompt: async () => ({ text: 'ok', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 }) });
    try {
      h.workstreams.createWorkstream({ slug: 'x-pub', title: 'X Pub', autonomy: 'full', platforms: ['X'] });
      h.workstreams.updateWorkstream('x-pub', { waitFor: 'login:x', waitReason: '需要登录' });
      const orig = seedInterruptedTask(h.store, { slug: 'x-pub', title: 'Post X' });

      const triggered = h.runtime.handleLoginResolved('x', 'ws:x-pub');
      assert.equal(triggered, true);
      await until(() => h.calls.length === 1, 4000, 'login.resolved must run reconcile_readonly Worker');
      assert.equal(h.calls[0].task.sideEffect, false);
      assert.equal(h.calls[0].task.capabilityCeiling?.readOnly, true);
      assert.equal(h.calls[0].payload.recoveryMode, 'reconcile_readonly');
      assert.equal(h.calls[0].payload.supersedesTaskId, orig.id);
    } finally { await h.close(); }
  });
});

test('Batch 1 (P0): partial two-platform verification keeps root needs_human_check until both have trusted evidence', async () => {
  await withTempDir(async (ws) => {
    const h = createFullHarness(ws, { onPrompt: async () => ({ text: 'ok', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 }) });
    try {
      h.workstreams.createWorkstream({ slug: 'multi-pub', title: 'Multi Pub', autonomy: 'full', platforms: ['CSDN', 'X'] });
      const orig = seedInterruptedTask(h.store, { slug: 'multi-pub', title: 'Multi' });
      const actA = h.actionGuard.reserve({ platform: 'csdn', account: 'me', actionType: 'publish', content: 'post-a', taskId: orig.id, scopeId: 'ws:multi-pub' });
      const actB = h.actionGuard.reserve({ platform: 'x', account: 'me', actionType: 'publish', content: 'post-b', taskId: orig.id, scopeId: 'ws:multi-pub' });
      h.actionGuard.finish({ actionId: actA.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/p/1' }, { taskId: orig.id, scopeId: 'ws:multi-pub' }, 'reserved', 'adapter');
      h.actionGuard.finish({ actionId: actB.actionId, status: 'uncertain', note: 'timeout' }, { taskId: orig.id, scopeId: 'ws:multi-pub' }, 'reserved', 'adapter');

      // model_reconcile URL alone MUST NOT settle actB or orig!
      const modelRec = h.actionGuard.finish(
        { actionId: actB.actionId, status: 'confirmed', externalUrl: 'https://x.com/me/status/123', note: 'model claims live on X' },
        { taskId: orig.id, scopeId: 'ws:multi-pub' }, 'uncertain', 'model_reconcile',
      );
      assert.equal(modelRec.updated, true);
      assert.equal(modelRec.action?.status, 'confirmed');
      assert.equal(modelRec.action?.evidenceSource, 'model_reconcile');
      const storedActB = h.store.actions.getById(actB.actionId);
      assert.equal(storedActB?.status, 'confirmed');
      assert.equal(storedActB?.evidenceSource, 'model_reconcile');

      const m = h.runtime.triggerStep('multi-pub', { source: 'user', actor: 'user', summary: '' });
      assert.equal(m.accepted, true);
      assert.equal(m.task.sideEffect, false);
      await until(()=>h.store.tasks.getById(m.task.id).status==='done',4000,'real read-only worker completed');
      assert.equal(h.calls[0].task.capabilityCeiling?.readOnly,true);
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check', 'model_reconcile alone cannot settle root');

      // Explicit user confirmation upgrades actB to user_reconcile and settles root cleanly.
      const res = h.runtime.confirmVerification('multi-pub', { taskId: orig.id, actionId: actB.actionId, outcome: 'confirmed', note: 'verified' });
      assert.equal(res.settled, true);
      assert.equal(h.store.actions.getById(actB.actionId)?.status, 'confirmed');
      assert.equal(h.store.actions.getById(actB.actionId)?.evidenceSource, 'user_reconcile');
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');
    } finally { await h.close(); }
  });
});

test('Batch 2 (P1): REAL TaskLaneManager executes 2nd read-only retry on ECONNRESET under both waitFor="" and waitFor="user", and cancels stale retry if user pauses', async () => {
  for (const waitFor of ['', 'user']) {
    await withTempDir(async (ws) => {
      const h = createFullHarness(ws, {
        retryBaseMs: 25,
        onPrompt: async ({ idx }) => {
          if (idx === 0) throw new Error('ECONNRESET');
          return { text: '只读核验完成（等待证据）', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 };
        },
      });
      try {
        h.workstreams.createWorkstream({ slug: 'retry-e2e', title: 'Retry E2E', autonomy: 'full' });
        if (waitFor) h.workstreams.updateWorkstream('retry-e2e', { waitFor, waitReason: '原有人工等待' });
        const orig = seedInterruptedTask(h.store, { slug: 'retry-e2e', title: 'Orig', reason: 'receipt_unavailable' });

        const manual = h.runtime.triggerStep('retry-e2e', { source: 'user', actor: 'user', summary: '' });
        assert.equal(manual.accepted, true);
        h.taskLane.kick();

        await until(() => h.calls.length === 2, 4000, `waitFor=${JSON.stringify(waitFor)} must actually invoke 2nd read-only Worker!`);
        assert.equal(h.calls[1].payload.recoveryMode, 'reconcile_readonly');
        assert.equal(h.calls[1].payload.trigger.source, 'retry');
        assert.equal(h.calls[1].task.sideEffect, false);
        assert.equal(h.calls[1].task.capabilityCeiling?.readOnly, true);
        assert.equal(h.calls[1].payload.supersedesTaskId, orig.id);
        assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');
      } finally { await h.close(); }
    });
  }

  // Pause during backoff MUST block the 2nd Worker invocation and release the queued retry while keeping root intact.
  await withTempDir(async (ws) => {
    const h = createFullHarness(ws, {
      retryBaseMs: 80,
      onPrompt: async ({ idx, runtime }) => {
        if (idx === 0) {
          setTimeout(() => runtime.updateAndResume('pause-e2e', { status: 'paused' }), 20);
          throw new Error('ECONNRESET');
        }
        return { text: 'should not run', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 };
      },
    });
    try {
      h.workstreams.createWorkstream({ slug: 'pause-e2e', title: 'Pause E2E', autonomy: 'full' });
      const orig = seedInterruptedTask(h.store, { slug: 'pause-e2e', title: 'Orig', reason: 'receipt_unavailable' });

      h.runtime.triggerStep('pause-e2e', { source: 'user', actor: 'user', summary: '' });
      h.taskLane.kick();
      await delay(220);
      h.taskLane.kick();
      assert.equal(h.calls.length, 1, 'user pause during backoff must prevent 2nd Worker invocation');
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');
    } finally { await h.close(); }
  });
});
