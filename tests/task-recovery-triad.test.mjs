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

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-triad-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeHarness(ws, opts = {}) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const baseTasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  const tasks = opts.dispatchWrapper
    ? new Proxy(baseTasks, {
        get(target, prop, receiver) {
          if (prop === 'dispatchTask') return opts.dispatchWrapper(target);
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      })
    : baseTasks;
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
    memory: mem, artifacts: store.artifacts, tasks: baseTasks, proactive, skills,
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions,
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
    bus, store, lifecycle, mem, tasks: baseTasks, proactive, activity, workstreams, runtime, coordinator,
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

test('P0: two independent research tasks killed in same full workstream both stay needs_human_check', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'report-ws', title: 'Report WS', autonomy: 'full' });
      const weekly = h.tasks.dispatchTask({
        kind: 'research', title: '保存周报', project: 'report-ws', scopeId: 'ws:report-ws',
        sideEffect: true, payload: { project: 'report-ws' },
      }, undefined, { origin: 'user_chat' }).task;
      const monthly = h.tasks.dispatchTask({
        kind: 'research', title: '生成月报', project: 'report-ws', scopeId: 'ws:report-ws',
        sideEffect: true, payload: { project: 'report-ws' },
      }, undefined, { origin: 'user_chat' }).task;
      h.lifecycle.claim(weekly);
      h.lifecycle.claim(monthly);

      h.tasks.reconcileOnStartup();
      const recovered = h.runtime.recoverInterruptedOnStartup();

      assert.equal(recovered.includes('report-ws'), false);
      assert.equal(h.store.tasks.getById(weekly.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(weekly.id).humanCheckReason, 'crash_interrupted');
      assert.equal(h.store.tasks.getById(monthly.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(monthly.id).humanCheckReason, 'crash_interrupted');
      const wsSteps = h.store.tasks.listActive().filter((t) => t.kind === 'workstream-step');
      assert.equal(wsSteps.length, 0);
    } finally { h.close(); }
  });
});

test('P1: unrelated research completion does not cancel approval_interrupted task (live or startup)', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'ops', title: 'Ops', autonomy: 'full' });
      const approvalTask = h.tasks.dispatchTask({
        kind: 'social-interact', title: '回复邮件与评论', project: 'ops', scopeId: 'ws:ops',
        sideEffect: true, payload: { project: 'ops' },
      }, undefined, { origin: 'user_chat' }).task;
      const aClaim = h.lifecycle.claim(approvalTask);
      h.lifecycle.pauseForReview(approvalTask.id, 'approval_interrupted', { attemptId: aClaim.attempt.id, recovery: true });
      await delay(10);

      // 1) Live task.completed for unrelated research task
      const liveResearch = h.tasks.dispatchTask({
        kind: 'research', title: '巡检竞品动态', project: 'ops', scopeId: 'ws:ops',
        sideEffect: false, payload: { project: 'ops' },
      }, undefined, { origin: 'user_chat' }).task;
      const lClaim = h.lifecycle.claim(liveResearch);
      const liveReceipt = { taskId: liveResearch.id, scopeId: 'ws:ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(liveResearch.id, lClaim.attempt.id, liveReceipt);
      h.bus.emit('task.completed', { receipt: liveReceipt, rawOutput: 'ok' });
      await delay(20);

      assert.equal(h.store.tasks.getById(approvalTask.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(approvalTask.id).humanCheckReason, 'approval_interrupted');

      // 2) Startup recoverInterruptedOnStartup with newer done research task
      h.runtime.recoverInterruptedOnStartup();
      assert.equal(h.store.tasks.getById(approvalTask.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(approvalTask.id).humanCheckReason, 'approval_interrupted');
    } finally { h.close(); }
  });
});

test('P1: manual triggerStep dispatches before cancelling and keeps needs_human_check intact when dispatchTask throws', async () => {
  await withTempDir(async (ws) => {
    let failDispatch = false;
    const h = makeHarness(ws, {
      dispatchWrapper: (base) => (input, modelChoice, meta) => {
        if (failDispatch) throw new Error('DB busy during dispatch');
        return base.dispatchTask(input, modelChoice, meta);
      },
    });
    try {
      h.workstreams.createWorkstream({ slug: 'manual-ops', title: 'Manual Ops', autonomy: 'full' });
      const { task: orig } = h.runtime.triggerStep('manual-ops', { source: 'user', actor: 'user', summary: 'Initial step' });
      const oClaim = h.lifecycle.claim(orig);
      h.lifecycle.requestApproval(orig.id, oClaim.attempt.id);
      h.tasks.reconcileOnStartup();

      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(orig.id).humanCheckReason, 'approval_interrupted');

      failDispatch = true;
      assert.throws(
        () => h.runtime.triggerStep('manual-ops', { source: 'user', actor: 'user', summary: 'Retry step' }),
        /DB busy during dispatch/,
      );
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(orig.id).humanCheckReason, 'approval_interrupted');

      failDispatch = false;
      const firstRetry = h.runtime.triggerStep('manual-ops', { source: 'user', actor: 'user', summary: 'Retry step fail' });
      assert.equal(firstRetry.accepted, true);
      assert.equal(JSON.parse(firstRetry.task.payloadJson).supersedesTaskId, orig.id);
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');
      const r1Claim = h.lifecycle.claim(firstRetry.task);
      h.lifecycle.complete(firstRetry.task.id, r1Claim.attempt.id, { taskId: firstRetry.task.id, scopeId: 'ws:manual-ops', status: 'failed', summary: 'boom', finishedAt: new Date().toISOString() });
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');

      const secondRetry = h.runtime.triggerStep('manual-ops', { source: 'user', actor: 'user', summary: 'Retry step ok' });
      assert.equal(secondRetry.accepted, true);
      assert.equal(JSON.parse(secondRetry.task.payloadJson).supersedesTaskId, orig.id);
      const r2Claim = h.lifecycle.claim(secondRetry.task);
      const doneAt = new Date().toISOString();
      const doneReceipt = { taskId: secondRetry.task.id, scopeId: 'ws:manual-ops', status: 'done', summary: 'recovered', finishedAt: doneAt };
      h.lifecycle.complete(secondRetry.task.id, r2Claim.attempt.id, doneReceipt);
      h.runtime.onTaskCompleted(secondRetry.task, doneReceipt);
      await Promise.resolve();
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');
    } finally { h.close(); }
  });
});

test('P0/P1: fault isolation recovers workstream 2 when workstream 1 throws and records supersedesTaskId', async () => {
  await withTempDir(async (ws) => {
    let failSlug = null;
    const h = makeHarness(ws, {
      dispatchWrapper: (base) => (input, modelChoice, meta) => {
        if (failSlug && input.project === failSlug) throw new Error(`boom:${failSlug}`);
        return base.dispatchTask(input, modelChoice, meta);
      },
    });
    try {
      h.workstreams.createWorkstream({ slug: 'ws-fail', title: 'WS Fail', autonomy: 'full' });
      h.workstreams.createWorkstream({ slug: 'ws-ok', title: 'WS Ok', autonomy: 'full' });
      const { task: tFail } = h.runtime.triggerStep('ws-fail', { source: 'user', summary: 'Step A' });
      const { task: tOk } = h.runtime.triggerStep('ws-ok', { source: 'user', summary: 'Step B' });
      h.lifecycle.claim(tFail);
      h.lifecycle.claim(tOk);

      h.tasks.reconcileOnStartup();
      failSlug = 'ws-fail';
      const recovered = h.runtime.recoverInterruptedOnStartup();

      assert.deepEqual(recovered, ['ws-ok']);
      assert.equal(h.store.tasks.getById(tFail.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(tFail.id).humanCheckReason, 'crash_interrupted');
      assert.ok(h.activity.listForSlug('ws-fail').some((a) => a.kind === 'recovery' && /boom:ws-fail/.test(a.summary)));

      assert.equal(h.store.tasks.getById(tOk.id).status, 'needs_human_check');
      const replacement = h.workstreams.getWorkstream('ws-ok').recentRuns[0];
      assert.equal(replacement.status, 'queued');
      assert.equal(JSON.parse(replacement.payloadJson).supersedesTaskId, tOk.id);
    } finally { h.close(); }
  });
});

test('P0: multiple interrupted workstream-steps never bulk-cancel sibling via stale.map', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'dup-ws', title: 'Dup WS', autonomy: 'full' });
      const older = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Older step', project: 'dup-ws', scopeId: 'ws:dup-ws',
        sideEffect: true, payload: { project: 'dup-ws', autonomy: 'full', trigger: { source: 'user', summary: 'older' } },
      }).task;
      await delay(10);
      const newer = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Newer step', project: 'dup-ws', scopeId: 'ws:dup-ws',
        sideEffect: true, payload: { project: 'dup-ws', autonomy: 'full', trigger: { source: 'user', summary: 'newer' } },
      }).task;
      h.lifecycle.claim(older);
      h.lifecycle.claim(newer);

      h.tasks.reconcileOnStartup();
      assert.equal(h.store.tasks.getById(older.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(newer.id).status, 'needs_human_check');
      h.runtime.recoverInterruptedOnStartup();

      // With strict 1:1 supersedeHumanCheckTaskIds: [latest.id], older sibling must never be silently cancelled
      assert.equal(h.store.tasks.getById(older.id).status, 'needs_human_check');
    } finally { h.close(); }
  });
});
