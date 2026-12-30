import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { pendingScopeActions } from '../dist/runtime/workstreams/workstream-recovery.js';
import { classifyWorkerMood } from '../web/work-view-model.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-sm-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeHarness(wsDir) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir);
  const mem = new MemoryService(wsDir, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus);
  let rtRef = null;
  const proactive = new ProactiveEngine(
    store.proactive, mem, { notify: async () => {} }, bus, undefined,
    (w) => rtRef?.onWakeup(w) ?? false,
  );
  const skills = new SkillLoader(wsDir, parseFrontmatter);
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
  const runtime = new WorkstreamRuntime({
    workspaceDir: wsDir, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events, proactive,
    schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
    eventBus: bus, retryBaseMs: 15, halfOpenDelayMs: 60_000,
  });
  rtRef = runtime;
  runtime.start();
  const coordinator = new TaskCompletionCoordinator({
    eventBus: bus, outbox: store.tasks, readArtifact: (f) => store.maintenance.readArtifact(f),
    deliverWorkerReceipt: (task, receipt, raw) => runtime.onTaskCompleted(task, receipt, raw),
    sendSystemFollowup: async () => ({ reply: 'ok' }),
    deliverFallback: () => {},
  });
  coordinator.start();
  const lifecycle = new TaskLifecycleService(store.tasks);
  return {
    bus, store, lifecycle, mem, tasks, workstreams, runtime, coordinator,
    close() {
      coordinator.dispose();
      runtime.dispose();
      activity.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    },
  };
}

test('WorkstreamService projects all 4 authoritative mood states and frontend mirrors ws.mood directly', async () => {
  await withTempDir(async (wsDir) => {
    const h = makeHarness(wsDir);
    try {
      const wakeAt = new Date(Date.now() + 3600_000).toISOString();
      h.workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha', autonomy: 'full', platforms: ['抖音'], wakeAt });

      // 1. slacking: idle active workstream waiting for scheduled wakeup
      let ws = h.workstreams.getWorkstream('alpha');
      assert.equal(ws.mood, 'slacking');
      assert.equal(classifyWorkerMood(ws), 'slacking');

      // 2. attention: waitFor='user', needs_human_check, or uncertain external action (no error)
      ws = h.workstreams.updateWorkstream('alpha', { waitFor: 'user', waitReason: '请确认文案' });
      assert.equal(ws.mood, 'attention');
      assert.equal(classifyWorkerMood(ws), 'attention');
      ws = h.workstreams.updateWorkstream('alpha', { waitFor: 'time', waitReason: '已确认', wakeAt });
      assert.equal(ws.mood, 'slacking');

      h.store.actions.reserve({
        id: 'act_unc_mood', taskId: 't_act_mood', platform: 'douyin', account: 'acc', actionType: 'reply',
        contentHash: 'h1', scopeId: 'ws:alpha',
      });
      h.store.actions.finish({ actionId: 'act_unc_mood', status: 'uncertain', note: 'timeout' }, { taskId: 't_act_mood', scopeId: 'ws:alpha' }, 'reserved');
      ws = h.workstreams.getWorkstream('alpha');
      assert.equal(ws.mood, 'attention');
      assert.equal(classifyWorkerMood(ws), 'attention');
      h.store.actions.finish({ actionId: 'act_unc_mood', status: 'confirmed', note: 'confirmed live' }, { taskId: 't_act_mood', scopeId: 'ws:alpha' }, 'uncertain', 'user_reconcile');

      // 3. working: active + running task
      const { task } = h.runtime.triggerStep('alpha', { source: 'user', actor: 'user', summary: 'Run alpha' });
      const tClaim = h.lifecycle.claim(task);
      ws = h.workstreams.getWorkstream('alpha');
      assert.equal(ws.mood, 'working');
      assert.equal(classifyWorkerMood(ws), 'working');

      // 4. sick: failed run, circuit_open, or login:*
      const failReceipt = { taskId: task.id, scopeId: 'ws:alpha', status: 'failed', summary: 'fatal', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(task.id, tClaim.attempt.id, failReceipt);
      ws = h.workstreams.updateWorkstream('alpha', { waitFor: 'login:douyin', waitReason: '需要登录' });
      assert.equal(ws.mood, 'sick');
      assert.equal(classifyWorkerMood(ws), 'sick');
    } finally { h.close(); }
  });
});

test('State matrix: cross-session 1-line bridge delivers ONCE to main on live completion and startup supersession', async () => {
  await withTempDir(async (wsDir) => {
    const h = makeHarness(wsDir);
    try {
      const wakeAt = new Date(Date.now() + 3600_000).toISOString();
      h.workstreams.createWorkstream({ slug: 'douyin-ops', title: '抖音运营', autonomy: 'draft', platforms: ['抖音'], wakeAt });
      h.workstreams.updateWorkstream('douyin-ops', { waitFor: 'user', waitReason: 'draft 确认' });

      // Matrix invariant A: draft -> full with wakeAt preserves 'time' and clears user wait
      const upgraded = h.workstreams.updateWorkstream('douyin-ops', { autonomy: 'full' });
      assert.equal(upgraded.waitFor, 'time');
      assert.equal(upgraded.mood, 'slacking');

      // Matrix invariant B: live clean user task in ws:douyin-ops supersedes main-origin interrupted task + emits 1-line bridge to main ONCE
      const chatDones = [];
      h.bus.on('chat.done', (e) => chatDones.push(e));
      h.workstreams.updateWorkstream('douyin-ops', { waitFor: 'user', waitReason: '旧确认' });
      const tMainInterrupted = h.tasks.dispatchTask({
        kind: 'research', title: 'Day1-3归因分析', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
        originScopeId: 'main', sideEffect: true, payload: { project: 'douyin-ops' },
      }, undefined, { origin: 'user_chat' }).task;
      const mClaim = h.lifecycle.claim(tMainInterrupted);
      h.lifecycle.pauseForReview(tMainInterrupted.id, 'crash_interrupted', { attemptId: mClaim.attempt.id, recovery: true });
      await delay(10);

      const tWsSuccess = h.tasks.dispatchTask({
        kind: 'research', title: '补全归因报告', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
        sideEffect: false, payload: { project: 'douyin-ops', supersedesTaskId: tMainInterrupted.id },
      }, undefined, { origin: 'user_workstream' }).task;
      const wsClaim = h.lifecycle.claim(tWsSuccess);
      const doneReceipt = { taskId: tWsSuccess.id, scopeId: 'ws:douyin-ops', status: 'done', summary: '归因报告已完成', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(tWsSuccess.id, wsClaim.attempt.id, doneReceipt);
      h.bus.emit('task.completed', { receipt: doneReceipt, rawOutput: 'done' });
      await delay(25);

      const postWs = h.workstreams.getWorkstream('douyin-ops');
      assert.equal(postWs.waitFor, 'time');
      assert.equal(postWs.mood, 'slacking');
      assert.equal(h.store.tasks.getById(tMainInterrupted.id).status, 'cancelled');

      const bridgeId = `ws-bridge-${tWsSuccess.id}-main`;
      const bridgeMsg = h.store.messages.getById(bridgeId);
      assert.ok(bridgeMsg);
      assert.equal(bridgeMsg.scopeId, 'main');
      assert.match(bridgeMsg.content, /\[工位进展\].*补全归因报告.*Day1-3归因分析/);
      assert.equal(chatDones.filter((e) => e.messageId === bridgeId).length, 1);

      // Matrix invariant C: Startup supersession also bridges ONCE to main and stays idempotent on repeat
      h.workstreams.createWorkstream({ slug: 'blog-ops', title: '博客运营', autonomy: 'full', platforms: ['CSDN'] });
      h.workstreams.updateWorkstream('blog-ops', { waitFor: 'user', waitReason: '遗留确认' });
      const tOldBlog = h.tasks.dispatchTask({
        kind: 'research', title: '旧博客复盘', project: 'blog-ops', scopeId: 'ws:blog-ops',
        originScopeId: 'main', sideEffect: true, payload: { project: 'blog-ops' },
      }, undefined, { origin: 'user_chat' }).task;
      const obClaim = h.lifecycle.claim(tOldBlog);
      h.lifecycle.pauseForReview(tOldBlog.id, 'crash_interrupted', { attemptId: obClaim.attempt.id, recovery: true });
      await delay(10);
      const tNewBlog = h.tasks.dispatchTask({
        kind: 'research', title: '新博客复盘', project: 'blog-ops', scopeId: 'ws:blog-ops',
        sideEffect: false, payload: { project: 'blog-ops', supersedesTaskId: tOldBlog.id },
      }, undefined, { origin: 'user_workstream' }).task;
      const nbClaim = h.lifecycle.claim(tNewBlog);
      h.lifecycle.complete(tNewBlog.id, nbClaim.attempt.id, { taskId: tNewBlog.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() });

      h.runtime.recoverInterruptedOnStartup();
      h.runtime.recoverInterruptedOnStartup();
      const blogBridgeId = `ws-bridge-${tNewBlog.id}-main`;
      assert.ok(h.store.messages.getById(blogBridgeId));
      assert.equal(chatDones.filter((e) => e.messageId === blogBridgeId).length, 1);
      assert.equal(h.workstreams.getWorkstream('blog-ops').mood, 'slacking');
    } finally { h.close(); }
  });
});

test('SSOT projection: live reserved lock stays working/running, concurrent sibling failure ignores live lock, and waiting_approval beats running', async () => {
  await withTempDir(async (wsDir) => {
    const h = makeHarness(wsDir);
    try {
      const wakeAt = new Date(Date.now() + 3600_000).toISOString();
      h.workstreams.createWorkstream({ slug: 'douyin-ops', title: '抖音运营', autonomy: 'full', platforms: ['抖音'], wakeAt });

      // Two concurrent tasks on ws:douyin-ops: taskA (workspace, holds reserved lock) + taskB (heavy)
      const taskA = h.tasks.dispatchTask({
        kind: 'workstream-step', title: '发布 Day 4 视频', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
        queueProfile: 'workspace', sideEffect: true, payload: { project: 'douyin-ops' },
      }).task;
      const taskB = h.tasks.dispatchTask({
        kind: 'media-render', title: '制作模板 2', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
        queueProfile: 'heavy', sideEffect: false, payload: { project: 'douyin-ops' },
      }).task;
      const claimA = h.lifecycle.claim(taskA);
      const claimB = h.lifecycle.claim(taskB);

      // Live reserved action owned by running taskA
      h.store.actions.reserve({
        id: 'act_live_dy', taskId: taskA.id, platform: 'douyin', account: 'dy-main',
        actionType: 'publish', contentHash: 'h_live', scopeId: 'ws:douyin-ops',
      });

      const wsLive = h.workstreams.getWorkstream('douyin-ops');
      const detailLive = h.workstreams.getWorkstreamDetail('douyin-ops');
      assert.equal(wsLive.mood, 'working');
      assert.equal(wsLive.statusLabel, '干活中');
      assert.equal(wsLive.diagnosis, null);
      assert.equal(detailLive.workstream.mood, 'working');
      assert.equal(detailLive.workstream.diagnosis, null);
      assert.equal(wsLive.platformHealth[0].status, 'running');
      assert.match(wsLive.platformHealth[0].detail, /外发执行中 \(act_live_dy\)/);
      assert.equal(wsLive.platformHealth[0].uncertainActionId, undefined);

      // Sibling taskB finishes while taskA still holds healthy reserved lock -> pendingScopeActions ignores taskA's live lock
      h.lifecycle.complete(taskB.id, claimB.attempt.id, { taskId: taskB.id, scopeId: 'ws:douyin-ops', status: 'done', summary: 'render done', finishedAt: new Date().toISOString() });
      const activeTasks = h.store.tasks.listActive();
      assert.deepEqual(pendingScopeActions(h.store.actions, 'douyin-ops', activeTasks, taskB.id), []);

      // Concurrent waiting_approval beats running regardless of recentRuns ordering
      const taskC = h.tasks.dispatchTask({
        kind: 'workstream-step', title: '待审批外发', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
        queueProfile: 'fast', sideEffect: true, payload: { project: 'douyin-ops' },
      }).task;
      const claimC = h.lifecycle.claim(taskC);
      h.lifecycle.requestApproval(taskC.id, claimC.attempt.id);
      const wsApproval = h.workstreams.getWorkstream('douyin-ops');
      assert.equal(wsApproval.mood, 'attention');
      assert.equal(wsApproval.statusLabel, '待审批');
      assert.equal(wsApproval.diagnosis?.code, 'approval_pending');
      h.lifecycle.cancel(taskC.id);

      // Even if an older orphaned uncertain action exists while taskA is actively running, mood stays 'working'
      h.store.actions.reserve({
        id: 'act_old_unc', taskId: taskB.id, platform: 'douyin', account: 'dy-main',
        actionType: 'publish', contentHash: 'h_old', scopeId: 'ws:douyin-ops',
      });
      h.store.actions.finish({ actionId: 'act_old_unc', status: 'uncertain', note: 'old timeout' }, { taskId: taskB.id, scopeId: 'ws:douyin-ops' }, 'reserved');
      const wsRunningWithOldUncertain = h.workstreams.getWorkstream('douyin-ops');
      assert.equal(wsRunningWithOldUncertain.mood, 'working');
      assert.equal(wsRunningWithOldUncertain.statusLabel, '干活中');

      // Pausing while taskA is still mid-flight keeps backend and frontend mood aligned ('working')
      const wsPausedRunning = h.workstreams.updateWorkstream('douyin-ops', { status: 'paused' });
      assert.equal(wsPausedRunning.mood, 'working');
      assert.equal(classifyWorkerMood(wsPausedRunning), 'working');
      h.workstreams.updateWorkstream('douyin-ops', { status: 'active' });

      // Once taskA finishes and only real uncertain action remains -> attention with unified label '待核实'
      h.store.actions.finish({ actionId: 'act_live_dy', status: 'confirmed', note: 'published' }, { taskId: taskA.id, scopeId: 'ws:douyin-ops' }, 'reserved', 'adapter');
      h.lifecycle.complete(taskA.id, claimA.attempt.id, { taskId: taskA.id, scopeId: 'ws:douyin-ops', status: 'done', summary: 'published', finishedAt: new Date().toISOString() });
      const wsIdleUncertain = h.workstreams.getWorkstream('douyin-ops');
      assert.equal(wsIdleUncertain.mood, 'attention');
      assert.equal(wsIdleUncertain.statusLabel, '待核实');
      assert.equal(wsIdleUncertain.diagnosis?.code, 'uncertain_action');
      assert.equal(wsIdleUncertain.platformHealth[0].status, 'warn');
      assert.equal(wsIdleUncertain.platformHealth[0].uncertainActionId, 'act_old_unc');
    } finally { h.close(); }
  });
});
