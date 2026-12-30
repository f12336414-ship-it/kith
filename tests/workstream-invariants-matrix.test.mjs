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
import { TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ws-inv-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  });
}

function makeHarness(ws) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus, undefined, storageApprovals(store));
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
    eventBus: bus, retryBaseMs: 15, halfOpenDelayMs: 60_000,
  });
  rtRef = runtime;
  runtime.start();
  const lifecycle = new TaskLifecycleService(store.tasks);
  return {
    bus, store, lifecycle, mem, tasks, workstreams, runtime,
    close: () => { runtime.dispose(); activity.dispose(); store.close(); },
  };
}

const storageApprovals = (s) => s.approvals;

test('1. non-loop-only needs_human_check(effectStarted=true) forces manual trigger into reconcile_readonly and keeps waitFor', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'nl-ops', title: 'NL Ops', autonomy: 'full' });
      h.workstreams.updateWorkstream('nl-ops', { waitFor: 'user', waitReason: 'await check' });
      const { task: nonLoop } = h.tasks.dispatchTask({
        kind: 'research', title: 'External write research', project: 'nl-ops', scopeId: 'ws:nl-ops',
        sideEffect: true, payload: { project: 'nl-ops' },
      }, undefined, { origin: 'user_workstream' });
      const nlClaim = h.lifecycle.claim(nonLoop);
      h.lifecycle.markSideEffect(nonLoop.id, nlClaim.attempt.id);
      h.lifecycle.pauseForReview(nonLoop.id, 'crash_interrupted', { attemptId: nlClaim.attempt.id, recovery: true });

      const res = h.runtime.triggerStep('nl-ops', { source: 'user', actor: 'user', summary: 'Run again' });
      assert.equal(res.accepted, true);
      assert.equal(res.task.sideEffect, false);
      assert.equal(res.task.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(res.task.payloadJson).recoveryMode, 'reconcile_readonly');
      assert.equal(h.workstreams.getWorkstream('nl-ops').waitFor, 'user');
    } finally { h.close(); }
  });
});

test('2. mixed clean loop + effectStarted non-loop needs_human_check forces reconcile_readonly on startup recovery', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'mix-ops', title: 'Mix Ops', autonomy: 'full' });
      const { task: nonLoop } = h.tasks.dispatchTask({
        kind: 'research', title: 'Dirty non-loop', project: 'mix-ops', scopeId: 'ws:mix-ops',
        sideEffect: true, payload: { project: 'mix-ops' },
      }, undefined, { origin: 'user_workstream' });
      const nlClaim = h.lifecycle.claim(nonLoop);
      h.lifecycle.markSideEffect(nonLoop.id, nlClaim.attempt.id);
      h.lifecycle.pauseForReview(nonLoop.id, 'receipt_unavailable', { attemptId: nlClaim.attempt.id, recovery: true });

      const { task: cleanLoop } = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Clean step', project: 'mix-ops', scopeId: 'ws:mix-ops',
        sideEffect: true, payload: { project: 'mix-ops', autonomy: 'full', trigger: { source: 'user', summary: 'clean' } },
      });
      const clClaim = h.lifecycle.claim(cleanLoop);
      h.lifecycle.pauseForReview(cleanLoop.id, 'crash_interrupted', { attemptId: clClaim.attempt.id, recovery: true });

      const recovered = h.runtime.recoverInterruptedOnStartup();
      assert.deepEqual(recovered, ['mix-ops']);
      const repl = h.store.tasks.listActive().find((t) => t.status === 'queued' && t.kind === 'workstream-step');
      assert.ok(repl);
      assert.equal(repl.sideEffect, false);
      assert.equal(repl.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(repl.payloadJson).recoveryMode, 'reconcile_readonly');
    } finally { h.close(); }
  });
});

test('3. double-crash of reconcile_readonly stays sticky readonly and never escalates to writable', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'dbl-ops', title: 'Dbl Ops', autonomy: 'full' });
      const { task: t1 } = h.runtime.triggerStep('dbl-ops', { source: 'user', actor: 'user', summary: 'Publish' });
      const c1 = h.lifecycle.claim(t1);
      h.lifecycle.markSideEffect(t1.id, c1.attempt.id);
      h.lifecycle.pauseForReview(t1.id, 'crash_interrupted', { attemptId: c1.attempt.id, recovery: true });

      // Restart #1: t1 -> t2 (reconcile_readonly)
      h.runtime.recoverInterruptedOnStartup();
      const t2 = h.store.tasks.listActive().find((t) => t.status === 'queued' && t.kind === 'workstream-step');
      assert.ok(t2);
      assert.equal(JSON.parse(t2.payloadJson).recoveryMode, 'reconcile_readonly');
      assert.equal(t2.sideEffect, false);
      assert.equal(t2.capabilityCeiling?.readOnly, true);

      // Simulate t2 crashing with effectStarted=false into needs_human_check(crash_interrupted)
      const c2 = h.lifecycle.claim(t2);
      h.lifecycle.pauseForReview(t2.id, 'crash_interrupted', { attemptId: c2.attempt.id, recovery: true });

      // Restart #2: t2 -> t3 MUST STILL be reconcile_readonly
      h.runtime.recoverInterruptedOnStartup();
      const t3 = h.store.tasks.listActive().find((t) => t.status === 'queued' && t.kind === 'workstream-step');
      assert.ok(t3);
      assert.equal(JSON.parse(t3.payloadJson).recoveryMode, 'reconcile_readonly');
      assert.equal(t3.sideEffect, false);
      assert.equal(t3.capabilityCeiling?.readOnly, true);
    } finally { h.close(); }
  });
});

test('4. crashed reconcile_readonly with top-level recoveryMode resumes under circuit_open', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'co-ops', title: 'CO Ops', autonomy: 'full' });
      h.store.schedule.openCircuit('co-ops', 'task_prev', 'effect_started');
      h.workstreams.updateWorkstream('co-ops', { waitFor: 'circuit_open', waitReason: 'effect started' });
      const { task: ro } = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'RO check', project: 'co-ops', scopeId: 'ws:co-ops',
        sideEffect: false,
        payload: { project: 'co-ops', autonomy: 'manual', recoveryMode: 'reconcile_readonly', trigger: { source: 'retry', summary: 'ro' } },
      });
      const roClaim = h.lifecycle.claim(ro);
      h.lifecycle.pauseForReview(ro.id, 'crash_interrupted', { attemptId: roClaim.attempt.id, recovery: true });

      const recovered = h.runtime.recoverInterruptedOnStartup();
      assert.deepEqual(recovered, ['co-ops']);
      const resumed = h.store.tasks.listActive().find((t) => t.status === 'queued' && t.kind === 'workstream-step');
      assert.ok(resumed);
      assert.equal(resumed.sideEffect, false);
      assert.equal(resumed.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(resumed.payloadJson).recoveryMode, 'reconcile_readonly');
    } finally { h.close(); }
  });
});

test('5. manual reconcile_readonly under waitFor=user commits sticky retry on ECONNRESET and opens circuit on permanent failure', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'wu-ops', title: 'WU Ops', autonomy: 'full' });
      h.workstreams.updateWorkstream('wu-ops', { waitFor: 'user', waitReason: 'manual check required' });
      const { task: ro1 } = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'RO retry 0', project: 'wu-ops', scopeId: 'ws:wu-ops',
        sideEffect: false,
        payload: { project: 'wu-ops', autonomy: 'manual', recoveryMode: 'reconcile_readonly', retryCount: 0, trigger: { source: 'user', summary: 'ro' } },
      }, undefined, { origin: 'user_workstream' });
      const ro1Claim = h.lifecycle.claim(ro1);
      const r1 = { taskId: ro1.id, scopeId: 'ws:wu-ops', status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(ro1.id, ro1Claim.attempt.id, r1);
      h.runtime.onTaskCompleted(ro1, r1);

      const pending = h.store.schedule.pendingActions().filter((a) => a.slug === 'wu-ops');
      assert.equal(pending.length, 1);
      const retryOpts = JSON.parse(pending[0].payloadJson);
      assert.equal(retryOpts.recoveryMode, 'reconcile_readonly');
      assert.equal(retryOpts.autonomyLimit, 'manual');

      const { task: ro2 } = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'RO perm fail', project: 'wu-ops', scopeId: 'ws:wu-ops',
        sideEffect: false,
        payload: { project: 'wu-ops', autonomy: 'manual', recoveryMode: 'reconcile_readonly', retryCount: 2, trigger: { source: 'retry', summary: 'ro2' } },
      });
      const ro2Claim = h.lifecycle.claim(ro2);
      const r2 = { taskId: ro2.id, scopeId: 'ws:wu-ops', status: 'failed', summary: 'permanent failure', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(ro2.id, ro2Claim.attempt.id, r2);
      h.runtime.onTaskCompleted(ro2, r2);

      assert.equal(h.store.schedule.getCircuit('wu-ops')?.reason, 'effect_started');
      assert.equal(h.workstreams.getWorkstream('wu-ops').phase, 'circuit_open');
      assert.equal(h.workstreams.getWorkstream('wu-ops').circuit?.reason, 'effect_started');
      assert.equal(h.workstreams.getWorkstream('wu-ops').waitFor, 'user');
    } finally { h.close(); }
  });
});

test('6. replayed done completion via TaskCompletionCoordinator.drain settles supersedesTaskId, circuit, and waitFor=user', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    let coord;
    try {
      h.workstreams.createWorkstream({ slug: 'rp-ops', title: 'RP Ops', autonomy: 'full' });
      h.workstreams.updateWorkstream('rp-ops', { waitFor: 'user', waitReason: 'await confirm' });
      const { task: oldTask } = h.tasks.dispatchTask({
        kind: 'research', title: 'Interrupted old task', project: 'rp-ops', scopeId: 'ws:rp-ops',
        sideEffect: true, payload: { project: 'rp-ops' },
      }, undefined, { origin: 'user_workstream' });
      const oldClaim = h.lifecycle.claim(oldTask);
      h.lifecycle.pauseForReview(oldTask.id, 'receipt_unavailable', { attemptId: oldClaim.attempt.id, recovery: true });
      h.store.schedule.openCircuit('rp-ops', oldTask.id, 'effect_started');

      const { task: repTask } = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Replay replacement', project: 'rp-ops', scopeId: 'ws:rp-ops',
        sideEffect: false,
        payload: { project: 'rp-ops', autonomy: 'manual', recoveryMode: 'reconcile_readonly', supersedesTaskId: oldTask.id, trigger: { source: 'user', summary: 'reconcile' } },
      }, undefined, { origin: 'user_workstream' });
      const repClaim = h.lifecycle.claim(repTask);
      // Record trusted verification evidence before replaying done completion.
      h.store.verifications.upsert({ taskId: oldTask.id, operationKey: '__task__', scopeId: 'ws:rp-ops', status: 'confirmed', evidenceSource: 'verified_readonly', verifiedAt: new Date().toISOString() });
      const doneReceipt = { taskId: repTask.id, scopeId: 'ws:rp-ops', status: 'done', summary: 'reconciled', finishedAt: new Date().toISOString() };
      // Persist receipt directly without emitting task.completed to simulate crash before delivery ack.
      h.lifecycle.complete(repTask.id, repClaim.attempt.id, doneReceipt);

      coord = new TaskCompletionCoordinator({
        eventBus: h.bus,
        outbox: h.store.tasks,
        deliverWorkerReceipt: (task, receipt, raw) => h.runtime.onTaskCompleted(task, receipt, raw),
        onReceiptSettled: (receipt) => { if (receipt.status === 'done' && receipt.scopeId?.startsWith('ws:')) h.runtime.settleCompletedWorkstreamRecovery(receipt); },
        sendSystemFollowup: async () => ({ reply: 'ok' }),
        deliverFallback: () => {},
      });
      coord.start();

      assert.equal(h.store.tasks.getById(oldTask.id).status, 'cancelled');
      assert.equal(h.store.schedule.getCircuit('rp-ops'), null);
      assert.equal(h.workstreams.getWorkstream('rp-ops').waitFor ?? '', '');
    } finally {
      coord?.dispose();
      h.close();
    }
  });
});

test('7. startup recovery Loop #2 cancels superseded crash_interrupted task and Loop #4 never spawns a ghost T3 from stale snapshot', async () => {
  await withTempDir(async (ws) => {
    const h = makeHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'ghost-ops', title: 'Ghost Ops', autonomy: 'full' });
      const { task: t1 } = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Interrupted T1', project: 'ghost-ops', scopeId: 'ws:ghost-ops',
        sideEffect: true, payload: { project: 'ghost-ops', autonomy: 'full', trigger: { source: 'user', summary: 't1' } },
      });
      const c1 = h.lifecycle.claim(t1);
      h.lifecycle.pauseForReview(t1.id, 'crash_interrupted', { attemptId: c1.attempt.id, recovery: true });

      const { task: t2 } = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Done replacement T2', project: 'ghost-ops', scopeId: 'ws:ghost-ops',
        sideEffect: false,
        payload: { project: 'ghost-ops', autonomy: 'full', supersedesTaskId: t1.id, trigger: { source: 'continue', summary: 't2' } },
      });
      const c2 = h.lifecycle.claim(t2);
      h.lifecycle.complete(t2.id, c2.attempt.id, { taskId: t2.id, scopeId: 'ws:ghost-ops', status: 'done', summary: 'done t2', finishedAt: new Date().toISOString() });

      h.runtime.recoverInterruptedOnStartup();

      assert.equal(h.store.tasks.getById(t1.id).status, 'cancelled');
      const queuedGhost = h.store.tasks.listActive().filter((t) => t.status === 'queued' && t.id !== t1.id && t.id !== t2.id);
      assert.equal(queuedGhost.length, 0, 'Loop #4 must not dispatch a ghost recovery task for already-cancelled T1');
    } finally { h.close(); }
  });
});
