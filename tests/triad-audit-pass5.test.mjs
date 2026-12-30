import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { mergeActiveConstraints } from '../dist/runtime/memory/constraint-compaction.js';
import { splitRuleClauses } from '../dist/runtime/memory/constraint-parser.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { deliverTaskFallback, TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p5-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeWsHarness(ws, opts = {}) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  let rtRef = null;
  const proactive = new ProactiveEngine(
    store.proactive, mem, { notify: async () => {} }, bus, undefined,
    (w) => rtRef?.onWakeup(w) ?? false,
  );
  const skills = new SkillLoader(ws, parseFrontmatter);
  const activity = new WorkstreamActivityTracker({
    eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  activity.start();
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive, skills,
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions, verifications: store.verifications,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events, proactive,
    schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
    eventBus: bus, retryBaseMs: opts.retryBaseMs ?? 25, halfOpenDelayMs: 60_000,
  });
  rtRef = runtime;
  runtime.start();
  const lifecycle = new TaskLifecycleService(store.tasks);
  return {
    bus, store, lifecycle, mem, tasks, workstreams, runtime,
    close: () => { runtime.dispose(); activity.dispose(); store.close(); },
  };
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('Issue 1 (P0): startup recovery defers cancel until reconcile_readonly succeeds; permanent failure + reopen keeps manual trigger read-only', async () => {
  await withTempDir(async (ws) => {
    // Session 1: create full workstream, start side-effecting task, close dirty.
    let h = makeWsHarness(ws);
    let origId;
    try {
      h.workstreams.createWorkstream({ slug: 'auto-pub', title: 'Auto Pub', autonomy: 'full' });
      const { task } = h.runtime.triggerStep('auto-pub', { source: 'user', actor: 'user', summary: 'Publish post' });
      origId = task.id;
      const tClaim = h.lifecycle.claim(task);
      h.lifecycle.markSideEffect(task.id, tClaim.attempt.id);
    } finally { h.close(); }

    // Session 2: startup recovery enqueues reconcile_readonly WITHOUT cancelling original.
    h = makeWsHarness(ws);
    try {
      h.tasks.reconcileOnStartup();
      assert.equal(h.store.tasks.getById(origId).status, 'needs_human_check');
      h.runtime.recoverInterruptedOnStartup();
      assert.equal(h.store.tasks.getById(origId).status, 'needs_human_check');
      const ro = h.store.tasks.listActive().find((t) => t.status === 'queued' && t.kind === 'workstream-step');
      assert.ok(ro);
      assert.equal(ro.sideEffect, false);
      assert.equal(ro.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(ro.payloadJson).recoveryMode, 'reconcile_readonly');
      assert.equal(JSON.parse(ro.payloadJson).supersedesTaskId, origId);

      // Permanent failure of reconcile_readonly opens circuit_open(effect_started), original stays needs_human_check.
      const roClaim = h.lifecycle.claim(ro);
      const failReceipt = { taskId: ro.id, scopeId: 'ws:auto-pub', status: 'failed', summary: '模拟模型不可用', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(ro.id, roClaim.attempt.id, failReceipt);
      h.runtime.onTaskCompleted(ro, failReceipt);
      assert.equal(h.store.schedule.getCircuit('auto-pub')?.reason, 'effect_started');
      assert.equal(h.store.tasks.getById(origId).status, 'needs_human_check');
    } finally { h.close(); }

    // Session 3: reopen and click manual trigger with empty summary -> MUST stay reconcile_readonly & keep circuit!
    h = makeWsHarness(ws);
    try {
      const manual = h.runtime.triggerStep('auto-pub', { source: 'user', actor: 'user', summary: '' });
      assert.equal(manual.accepted, true);
      assert.equal(manual.task.sideEffect, false);
      assert.equal(manual.task.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(manual.task.payloadJson).recoveryMode, 'reconcile_readonly');
      assert.equal(JSON.parse(manual.task.payloadJson).supersedesTaskId, origId);
      assert.equal(h.store.schedule.getCircuit('auto-pub')?.reason, 'effect_started');
      assert.equal(h.store.tasks.getById(origId).status, 'needs_human_check');

      // Without trusted verification evidence, done MUST NOT cancel original or clear circuit; after user confirmation it settles cleanly.
      const mClaim = h.lifecycle.claim(manual.task);
      const doneAt = new Date().toISOString();
      const doneReceipt = { taskId: manual.task.id, scopeId: 'ws:auto-pub', status: 'done', summary: 'reconciled ok', finishedAt: doneAt };
      h.lifecycle.complete(manual.task.id, mClaim.attempt.id, doneReceipt);
      h.runtime.onTaskCompleted(manual.task, doneReceipt);
      assert.equal(h.store.tasks.getById(origId).status, 'needs_human_check');
      assert.equal(h.store.schedule.getCircuit('auto-pub')?.reason, 'effect_started');
      h.runtime.confirmVerification('auto-pub', { taskId: origId, outcome: 'confirmed', note: 'verified live' });
      assert.equal(h.store.tasks.getById(origId).status, 'cancelled');
      assert.equal(h.store.schedule.getCircuit('auto-pub'), null);
    } finally { h.close(); }
  });
});

test('Issue 4 (P1): manual reconcile_readonly ECONNRESET retry actually dispatches after timer under both waitFor="" and waitFor="user"', async () => {
  for (const waitFor of ['', 'user']) {
    await withTempDir(async (ws) => {
      const h = makeWsHarness(ws, { retryBaseMs: 25 });
      try {
        h.workstreams.createWorkstream({ slug: 'retry-ws', title: 'Retry WS', autonomy: 'full' });
        if (waitFor) h.workstreams.updateWorkstream('retry-ws', { waitFor, waitReason: 'await manual confirm' });
        const { task: orig } = h.tasks.dispatchTask({
          kind: 'workstream-step', title: 'Orig effect task', project: 'retry-ws', scopeId: 'ws:retry-ws',
          sideEffect: true, payload: { project: 'retry-ws', autonomy: 'full', trigger: { source: 'user', summary: 'orig' } },
        });
        const oClaim = h.lifecycle.claim(orig);
        h.lifecycle.markSideEffect(orig.id, oClaim.attempt.id);
        h.lifecycle.pauseForReview(orig.id, 'receipt_unavailable', { attemptId: oClaim.attempt.id, recovery: true });

        const manual = h.runtime.triggerStep('retry-ws', { source: 'user', actor: 'user', summary: '' });
        assert.equal(manual.accepted, true);
        assert.equal(JSON.parse(manual.task.payloadJson).recoveryMode, 'reconcile_readonly');
        assert.equal(JSON.parse(manual.task.payloadJson).supersedesTaskId, orig.id);

        const mClaim = h.lifecycle.claim(manual.task);
        const failReceipt = { taskId: manual.task.id, scopeId: 'ws:retry-ws', status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
        h.lifecycle.complete(manual.task.id, mClaim.attempt.id, failReceipt);
        h.runtime.onTaskCompleted(manual.task, failReceipt);

        await delay(140);
        h.runtime.resumeScheduling();
        const dispatched = h.store.tasks.listActive().filter((t) => t.status === 'queued' && t.kind === 'workstream-step');
        assert.equal(dispatched.length, 1, `waitFor=${JSON.stringify(waitFor)} should dispatch 1 queued read-only retry`);
        assert.equal(dispatched[0].sideEffect, false);
        assert.equal(dispatched[0].capabilityCeiling?.readOnly, true);
        const p = JSON.parse(dispatched[0].payloadJson);
        assert.equal(p.recoveryMode, 'reconcile_readonly');
        assert.equal(p.supersedesTaskId, orig.id);
        assert.equal(p.trigger.source, 'retry');
        assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');
        assert.equal(h.store.schedule.pendingActions().filter((a) => a.slug === 'retry-ws').length, 0);
      } finally { h.close(); }
    });
  }
});

test('Issue 2 (P1): Chinese colloquial negation-drop replacements never flip polarity into opposite constraints', () => {
  const positiveCases = [
    ['日报以后别再用A方案，换成C方案', '日报换成C方案'],
    ['日报不要再用A方案，改用C方案', '日报改用C方案'],
    ['日报不用了，改用C方案', '日报改用C方案'],
    ['日报别用A方案了，直接换成C方案', '日报直接换成C方案'],
  ];
  for (const [input, expected] of positiveCases) {
    const clauses = splitRuleClauses(input);
    assert.deepEqual(clauses, [expected], `input=${input}`);
    const merged = mergeActiveConstraints(
      ['[msg:m1] 日报用A方案', '[msg:m2] 周报用B方案'],
      [{ id: 'm3', sessionId: 's', scopeId: 'main', role: 'user', content: input, createdAt: '2026-12-27T00:00:00.000Z' }],
    );
    const joined = merged.constraints.join('\n');
    assert.ok(!joined.includes('别换成'), `flipped negation leaked for ${input}: ${joined}`);
    assert.ok(!joined.includes('日报用A方案'), `old A rule not evicted for ${input}: ${joined}`);
    assert.ok(joined.includes('周报用B方案'), `unrelated B rule dropped for ${input}: ${joined}`);
    assert.ok(joined.includes(expected), `missing ${expected} in ${joined}`);
  }

  // Ambiguous / complex negation scope MUST preserve original wording verbatim, never splice a flipped rule.
  for (const amb of [
    '以后别再给日报用A方案，直接换成C方案',
    '日报别用A方案，也别用B方案',
    '别再用A方案，换成C方案',
  ]) {
    const clauses = splitRuleClauses(amb);
    assert.deepEqual(clauses, [amb], `ambiguous input should remain verbatim: ${amb}`);
    assert.ok(!clauses.join('\n').includes('别换成'), `flipped negation leaked for ${amb}`);
  }
});

test('Issue 6 (P1): warm session observes task cancellation notice and empty active tasks without manual reset', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const prompts = [];
    const engine = {
      name: 'mock',
      async createSession() {
        return {
          sessionId: `sess_${prompts.length}_${Math.random().toString(36).slice(2, 6)}`,
          engine: 'mock',
          async prompt(text) {
            prompts.push(text);
            return { text: '好的', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    const ctxMgr = new ChatContextManager({ messageRepo: store.messages, maintenance: store.maintenance, slots: DEFAULT_CONTEXT_SLOTS });
    const lane = new ChatLane({
      chatRoDir: ws, workspaceDir: ws, engine,
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith', command: 'noop', args: [] }) },
      memory: mem, tasks, billing: store.billing, messageRepo: store.messages,
      maintenance: store.maintenance, eventBus: bus, contextManager: ctxMgr,
    });
    const coord = new TaskCompletionCoordinator({
      eventBus: bus, outbox: store.tasks,
      deliverWorkerReceipt: () => {},
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: store.messages, eventBus: bus }, receipt, raw),
    });
    coord.start();

    try {
      const lifecycle = new TaskLifecycleService(store.tasks);
      const { task } = tasks.dispatchTask({
        kind: 'research', title: '待审批发布任务', scopeId: 'main', sideEffect: true, payload: {},
      }, undefined, { origin: 'user' });
      const c = lifecycle.claim(task);
      lifecycle.requestApproval(task.id, c.attempt.id);

      await lane.sendMessage('你好', { scopeId: 'main' });
      assert.ok(prompts[0].includes('waiting_approval'), 'Turn 1 must see waiting_approval');

      // Cancel via lifecycle + event (same contract as TaskLaneManager.cancelTask)
      lifecycle.cancel(task.id, { receipt: { taskId: task.id, status: 'cancelled', summary: 'Cancelled.', finishedAt: new Date().toISOString() } });
      bus.emit('task.cancelled', { taskId: task.id, scopeId: 'main' });

      await lane.sendMessage('现在还有待审批的任务吗', { scopeId: 'main' });
      assert.ok(!prompts[1].includes('waiting_approval'), `Turn 2 must NOT see stale waiting_approval:\n${prompts[1]}`);
      assert.ok(prompts[1].includes('已取消'), `Turn 2 must include cancellation notice:\n${prompts[1]}`);
      assert.ok(prompts[1].includes('## Active Tasks\n- (none)'), `Turn 2 must show empty active tasks:\n${prompts[1]}`);

      await lane.sendMessage('继续', { scopeId: 'main' });
      assert.ok(!prompts[2].includes('waiting_approval'), 'Turn 3 must NOT see stale waiting_approval');
    } finally {
      coord.dispose();
      await lane.dispose();
      store.close();
    }
  });
});

test('Issue 6 (P1) bare ChatLane: warm turn without coordinator explicitly notes Active tasks: none', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const prompts = [];
    const engine = {
      name: 'mock',
      async createSession() {
        return {
          sessionId: 'sess_bare', engine: 'mock',
          async prompt(text) { prompts.push(text); return { text: '好的', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 }; },
          async cancel() {}, async close() {},
        };
      },
    };
    const lane = new ChatLane({
      chatRoDir: ws, workspaceDir: ws, engine,
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith', command: 'noop', args: [] }) },
      memory: mem, tasks, billing: store.billing, messageRepo: store.messages,
      maintenance: store.maintenance, eventBus: bus,
    });
    try {
      const lifecycle = new TaskLifecycleService(store.tasks);
      const { task } = tasks.dispatchTask({ kind: 'research', title: '临时任务', scopeId: 'main', sideEffect: false, payload: {} });
      const c = lifecycle.claim(task);
      lifecycle.requestApproval(task.id, c.attempt.id);
      await lane.sendMessage('你好', { scopeId: 'main' });
      lifecycle.cancel(task.id);
      await lane.sendMessage('继续', { scopeId: 'main' });
      assert.ok(prompts[1].includes('[Active tasks: none'), `Expected explicit empty active tasks note:\n${prompts[1]}`);
    } finally { await lane.dispose(); store.close(); }
  });
});
