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
import { TaskCompletionCoordinator } from '../dist/runtime/task-completion-coordinator.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstream-service.js';
import { classifyWorkerMood } from '../web/office-desk-scene.js';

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
  return {
    bus, store, mem, tasks, workstreams, runtime, coordinator,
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
      h.store.actions.finish({ actionId: 'act_unc_mood', status: 'confirmed', note: 'confirmed live' }, { taskId: 't_act_mood', scopeId: 'ws:alpha' }, 'uncertain');

      // 3. working: active + running task
      const { task } = h.runtime.triggerStep('alpha', { source: 'user', actor: 'user', summary: 'Run alpha' });
      h.store.tasks.claim(task);
      ws = h.workstreams.getWorkstream('alpha');
      assert.equal(ws.mood, 'working');
      assert.equal(classifyWorkerMood(ws), 'working');

      // 4. sick: failed run, circuit_open, or login:*
      const failReceipt = { taskId: task.id, scopeId: 'ws:alpha', status: 'failed', summary: 'fatal', finishedAt: new Date().toISOString() };
      h.store.tasks.finish(failReceipt);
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
      h.store.tasks.updateStatus(tMainInterrupted.id, 'needs_human_check', undefined, 'crash_interrupted');
      await delay(10);

      const tWsSuccess = h.tasks.dispatchTask({
        kind: 'research', title: '补全归因报告', project: 'douyin-ops', scopeId: 'ws:douyin-ops',
        sideEffect: false, payload: { project: 'douyin-ops' },
      }, undefined, { origin: 'user_workstream' }).task;
      h.store.tasks.claim(tWsSuccess);
      const doneReceipt = { taskId: tWsSuccess.id, scopeId: 'ws:douyin-ops', status: 'done', summary: '归因报告已完成', finishedAt: new Date().toISOString() };
      h.store.tasks.finish(doneReceipt);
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
      h.store.tasks.updateStatus(tOldBlog.id, 'needs_human_check', undefined, 'crash_interrupted');
      await delay(10);
      const tNewBlog = h.tasks.dispatchTask({
        kind: 'research', title: '新博客复盘', project: 'blog-ops', scopeId: 'ws:blog-ops',
        sideEffect: false, payload: { project: 'blog-ops' },
      }, undefined, { origin: 'user_workstream' }).task;
      h.store.tasks.claim(tNewBlog);
      h.store.tasks.finish({ taskId: tNewBlog.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() });

      h.runtime.recoverInterruptedOnStartup();
      h.runtime.recoverInterruptedOnStartup();
      const blogBridgeId = `ws-bridge-${tNewBlog.id}-main`;
      assert.ok(h.store.messages.getById(blogBridgeId));
      assert.equal(chatDones.filter((e) => e.messageId === blogBridgeId).length, 1);
      assert.equal(h.workstreams.getWorkstream('blog-ops').mood, 'slacking');
    } finally { h.close(); }
  });
});
