import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { createMonitoringRoutes } from '../dist/adapters/channels/web-routes-monitoring.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { modelAdmission } from '../dist/runtime/model-routing.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { reconcileTasksOnStartup } from '../dist/runtime/tasks/task-startup-reconcile.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { bootP0Harness } from './helpers/p0-harness.mjs';
import { until } from './wait-for.mjs';

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-audit-reg-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
}

const ALLOW_OPTS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
];
const PUSH_REQ = (taskId) => ({
  sessionId: taskId,
  toolName: 'git_push',
  title: 'Push remote',
  kind: 'execute',
  rawInput: { remote: 'origin', branch: 'audit-reg' },
  options: ALLOW_OPTS,
});

function createWorkstreamEnv(ws) {
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const bus = new EventBus();
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const locks = new ResourceLockManager(store.locks);
  const lifecycle = new TaskLifecycleService(store.tasks);
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, undefined, {
    schedulerControl: store.schedulerControl,
    workstreams: store.workstreams,
    locks,
    lifecycle,
  });
  let rtRef = null;
  const proactive = new ProactiveEngine(
    store.proactive, mem, { notify: async () => undefined }, bus, undefined,
    (w) => rtRef?.onWakeup(w) ?? false,
  );
  const skills = new SkillLoader(ws, parseFrontmatter);
  const activity = new WorkstreamActivityTracker({
    eventBus: bus, artifacts: store.artifacts,
    findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  activity.start();
  const actionGuard = new ExternalActionGuard({ repo: store.actions, eventBus: bus });
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive, skills,
    workstreamRepo: store.workstreams, scheduleRepo: store.schedule, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, messageRepo: store.messages, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, taskLifecycle: lifecycle,
    schedule: store.schedule, monitors: store.monitors, subscriptions: store.subscriptions,
    events: store.events, actionRepo: store.actions, verifications: store.verifications,
    proactiveRepo: store.proactive, proactive, schedulerControl: store.schedulerControl,
    eventBus: bus, notifier: { notify: async () => undefined },
    sandbox: { probe: async () => ({ available: false, runtime: 'none' }), exec: async () => ({ exitCode: 1, stdout: '', stderr: '', timedOut: false, durationMs: 1 }) },
    messageRepo: store.messages,
  });
  rtRef = runtime;
  return { store, bus, lifecycle, tasks, workstreams, actionGuard, runtime };
}

test('P1-1: approval resume returning review transitions to needs_human_check, closes attempt, and frees Worker slot for next task', async () => {
  await withTempDir(async (ws) => {
    let connVersion = 1;
    let seenTaskB = false;
    const makeConn = () => ({ id: 'api-v', name: 'API V', kind: 'api', models: ['gpt-test'], maxTasks: 2, version: connVersion });
    const makePin = () => ({ connectionId: 'api-v', version: connVersion, name: 'API V', model: 'gpt-test', source: 'default' });
    const h = bootP0Harness(ws, {
      pinModel: () => makePin(),
      admission: (task, active) => modelAdmission({ connections: [makeConn()] }, task, active),
      engine: {
        name: 'api:fake',
        async createSession(opts) {
          return {
            sessionId: opts.taskId,
            async cancel() {},
            async close() {},
            async prompt(text) {
              if (text.includes('TASK_A')) {
                const dec = await opts.onPermission(PUSH_REQ(opts.taskId));
                if (dec.outcome !== 'selected' || dec.optionId !== 'allow') throw new Error('Permission denied on review');
                return { text: 'A done', stopReason: 'end_turn', durationMs: 1, toolCalls: 1 };
              }
              seenTaskB = true;
              return { text: 'B done', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 };
            },
          };
        },
      },
    });
    try {
      const def = h.env.store.workers.get('default');
      if (def) h.env.store.workers.update(def.id, def.revision, { enabled: true, maxConcurrency: 1, model: { connectionId: 'api-v', model: 'gpt-test' } });
      else h.env.store.workers.create({
        name: 'Single Worker',
        role: 'Ops',
        enabled: true,
        mode: 'general',
        maxConcurrency: 1,
        model: { connectionId: 'api-v', model: 'gpt-test' },
      });

      const taskA = h.env.tasks.dispatchTask({
        kind: 'agent-job',
        title: 'Task A',
        scopeId: 'main',
        queueProfile: 'workspace',
        sideEffect: true,
        payload: { prompt: 'TASK_A' },
      }).task;
      await until(() => h.env.gate.listPending().length === 1, 3000);
      assert.equal(h.env.store.tasks.getById(taskA.id).status, 'waiting_approval');

      // Model connection version advances while A is paused -> Task B gets version 2, A still pinned to version 1
      connVersion = 2;
      const taskB = h.env.tasks.dispatchTask({
        kind: 'agent-job',
        title: 'Task B',
        scopeId: 'main',
        queueProfile: 'workspace',
        sideEffect: false,
        payload: { prompt: 'TASK_B' },
      }).task;
      await until(() => h.env.taskLane.workerWaitReason(taskB.id) === 'worker_capacity', 2500);

      // Approve A -> modelAdmission returns 'review' -> A must transition to needs_human_check, close attempt, and release worker slot!
      const appr = h.env.gate.listPending()[0];
      await h.env.taskLane.resolveApproval(appr.id, 'approved');

      await until(() => h.env.store.tasks.getById(taskA.id).status === 'needs_human_check', 3000);
      await until(() => h.env.store.tasks.getById(taskB.id).status === 'done', 3000);

      const finalA = h.env.store.tasks.getById(taskA.id);
      assert.equal(finalA.status, 'needs_human_check');
      assert.equal(finalA.humanCheckReason, 'model_review');
      assert.equal(finalA.activeAttemptId, undefined);
      assert.equal(h.env.lifecycle.getActiveAttempt(taskA.id), null);
      assert.equal(h.env.gate.listPending().length, 0);
      assert.equal(h.env.taskLane.activeRunCount(), 0);
      assert.equal(seenTaskB, true);
    } finally {
      await h.close();
    }
  });
});

test('P1-1 variant: editing workstream plan during waiting_approval invalidates plan, closes attempt, and releases Worker slot', async () => {
  await withTempDir(async (ws) => {
    const pin = { connectionId: 'api-p', version: 1, name: 'API P', model: 'gpt-test', source: 'default' };
    const h = bootP0Harness(ws, {
      pinModel: () => pin,
      engine: {
        name: 'api:fake',
        async createSession(opts) {
          return {
            sessionId: opts.taskId,
            async cancel() {},
            async close() {},
            async prompt(text) {
              if (text.includes('TASK_A')) {
                await opts.onPermission(PUSH_REQ(opts.taskId));
              }
              return { text: 'ok', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 };
            },
          };
        },
      },
    });
    try {
      const def = h.env.store.workers.get('default');
      if (def) h.env.store.workers.update(def.id, def.revision, { enabled: true, maxConcurrency: 1, model: { connectionId: 'api-p', model: 'gpt-test' } });
      h.env.workstreams.createWorkstream({ slug: 'demo', title: 'Demo Plan', autonomy: 'full' });
      const trig = h.env.runtime.triggerStep('demo', { source: 'user', actor: 'user', summary: 'TASK_A run' });
      assert.equal(trig.accepted, true);
      const taskA = trig.task;
      await until(() => h.env.gate.listPending().length === 1, 3000);

      const taskB = h.env.tasks.dispatchTask({
        kind: 'agent-job', title: 'Task B', scopeId: 'main', queueProfile: 'workspace', sideEffect: false,
        payload: { prompt: 'TASK_B' },
      }).task;
      await until(() => h.env.taskLane.workerWaitReason(taskB.id) === 'worker_capacity', 2500);

      // Edit workstream body while A awaits approval -> real isTaskPlanActive returns false on resume!
      h.env.workstreams.updateWorkstream('demo', { content: '# Revised plan\nChanged objective while awaiting approval.' });
      await h.env.taskLane.resolveApproval(h.env.gate.listPending()[0].id, 'approved');

      await until(() => h.env.store.tasks.getById(taskA.id).status === 'cancelled', 3000);
      await until(() => h.env.store.tasks.getById(taskB.id).status === 'done', 3000);
      assert.equal(h.env.lifecycle.getActiveAttempt(taskA.id), null);
    } finally {
      await h.close();
    }
  });
});

test('P1-2: multi-task human verification settles each root task independently, enforces task/action ownership, and unblocks scheduling once all settle (both orders + stranded recovery)', async () => {
  for (const order of ['AB', 'BA', 'stranded']) {
    await withTempDir(async (ws) => {
      const h = createWorkstreamEnv(ws);
      const sessions = new WebSessions(ws, path.join(ws, 'sessions'));
      const monitoring = createMonitoringRoutes({
        monitors: h.store.monitors,
        subscriptions: h.store.subscriptions,
        events: h.store.events,
        actions: h.store.actions,
        tasks: h.store.tasks,
        getDetail: (s) => h.workstreams.getWorkstreamDetail(s),
        runPlanNow: async (id) => ({ plan: h.store.monitors.getPlan(id), inserted: 0, deduplicated: 0 }),
        confirmVerification: (s, input) => h.runtime.confirmVerification(s, input),
      });
      const web = new WebChannel(fileURLToPath(new URL('../web/', import.meta.url)), [monitoring], h.bus, {
        port: 0, sessions, getHealthStatus: () => ({ online: true }),
      });
      await web.start();
      try {
        const slug = 'dual-verify';
        h.workstreams.createWorkstream({ slug, title: 'Dual Verify', autonomy: 'full', platforms: ['CSDN'] });
        const seedTaskWithAction = (label, content) => {
          const t = h.tasks.dispatchTask({
            kind: 'workstream-step', title: label, project: slug, queueProfile: 'workspace', sideEffect: true,
            payload: { project: slug, autonomy: 'full' },
          }).task;
          const c = h.lifecycle.claim(t);
          assert.equal(c.claimed, true);
          h.lifecycle.markSideEffect(t.id, c.attempt.id);
          const act = h.actionGuard.reserve({
            platform: 'csdn', account: 'm0_59392335', actionType: 'publish', content, title: label,
            taskId: t.id, scopeId: `ws:${slug}`,
          });
          h.actionGuard.finish({ actionId: act.actionId, status: 'uncertain', note: 'timeout' }, { taskId: t.id, scopeId: `ws:${slug}` }, 'reserved', 'adapter');
          h.lifecycle.pauseForReview(t.id, 'crash_interrupted', { attemptId: c.attempt.id, recovery: true });
          return { task: t, actionId: act.actionId };
        };

        const itemA = seedTaskWithAction('Task A', 'body-A');
        const itemB = seedTaskWithAction('Task B', 'body-B');
        h.workstreams.updateWorkstream(slug, { waitFor: 'user', waitReason: '待人工核验' });

        const origin = `http://127.0.0.1:${web.getPort()}`;
        const pairRes = await fetch(`${origin}/api/session/pair`, {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: sessions.issue() }),
        });
        assert.equal(pairRes.status, 200);
        const cookie = pairRes.headers.get('set-cookie').split(';')[0];

        const postConfirm = async (body) => {
          const res = await fetch(`${origin}/api/workstreams/${slug}/verifications/confirm`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin' },
            body: JSON.stringify(body),
          });
          return { status: res.status, json: await res.json() };
        };

        // Cross-task mismatch (A's taskId + B's actionId) must fail with 409 and mutate neither A nor B
        const bad = await postConfirm({ taskId: itemA.task.id, actionId: itemB.actionId, outcome: 'confirmed', note: 'mismatched pair' });
        assert.equal(bad.status, 409, 'mismatched taskId + actionId must return 409');
        assert.equal(h.store.tasks.getById(itemA.task.id).status, 'needs_human_check');
        assert.equal(h.store.actions.getById(itemB.actionId).status, 'uncertain');

        if (order === 'stranded') {
          h.actionGuard.reconcileByUser(
            { actionId: itemA.actionId, status: 'confirmed', note: 'pre-confirmed A' },
            { taskId: itemA.task.id, scopeId: `ws:${slug}` },
          );
          const rB = await postConfirm({ taskId: itemB.task.id, actionId: itemB.actionId, outcome: 'confirmed', note: 'confirmed B' });
          assert.equal(rB.status, 200);
          assert.equal(rB.json.workstreamSettled, true);
          assert.equal(rB.json.remainingHumanChecks, 0);
          assert.equal(h.store.tasks.getById(itemA.task.id).status, 'cancelled', 'pre-stranded A must settle when B settles');
          assert.equal(h.store.tasks.getById(itemB.task.id).status, 'cancelled');
        } else {
          const [first, second] = order === 'AB' ? [itemA, itemB] : [itemB, itemA];
          const r1 = await postConfirm({ taskId: first.task.id, actionId: first.actionId, outcome: 'confirmed', note: 'confirmed first' });
          assert.equal(r1.status, 200);
          assert.equal(r1.json.taskSettled, true);
          assert.equal(r1.json.workstreamSettled, false);
          assert.equal(r1.json.remainingHumanChecks, 1);
          assert.equal(r1.json.remainingPendingActions, 1);
          assert.equal(h.store.tasks.getById(first.task.id).status, 'cancelled');
          assert.equal(h.store.tasks.getById(second.task.id).status, 'needs_human_check');

          const r2 = await postConfirm({ taskId: second.task.id, actionId: second.actionId, outcome: 'confirmed', note: 'confirmed second' });
          assert.equal(r2.status, 200);
          assert.equal(r2.json.taskSettled, true);
          assert.equal(r2.json.workstreamSettled, true);
          assert.equal(r2.json.remainingHumanChecks, 0);
          assert.equal(r2.json.remainingPendingActions, 0);
          assert.equal(h.store.tasks.getById(second.task.id).status, 'cancelled');
        }

        const trig = h.runtime.triggerStep(slug, { source: 'wakeup', summary: 'scheduled follow-up' });
        assert.equal(trig.accepted, true, `order=${order}: automatic dispatch must succeed after workstream settles`);
      } finally {
        await web.stop();
        h.runtime.dispose();
        h.store.close();
      }
    });
  }
});

test('P1-3: after restart, cancelTask, emergencyStopAll, and cold approval denial keep approvals consistent and deliver cancellation receipt to chat', async () => {
  for (const mode of ['cancel', 'emergency_stop', 'cold_deny']) {
    await withTempDir(async (ws) => {
      const h = bootP0Harness(ws, {
        engine: {
          name: 'api:fake',
          async createSession(opts) {
            return {
              sessionId: opts.taskId,
              async cancel() {},
              async close() {},
              async prompt() {
                await opts.onPermission(PUSH_REQ(opts.taskId));
                return { text: 'ok', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 };
              },
            };
          },
        },
      });
      try {
        const task = h.env.tasks.dispatchTask({
          kind: 'agent-job', title: `Restart Task (${mode})`, scopeId: 'main', queueProfile: 'workspace', sideEffect: true, payload: {},
        }).task;
        const taskId = task.id;
        await until(() => h.env.gate.listPending().length === 1, 3000);
        const approvalId = h.env.gate.listPending()[0].id;

        // Restart service: reopen() calls dispose() + startInstance() (including reconcileOnStartup() & taskCompletion.start())
        await h.reopen();
        assert.equal(h.env.store.tasks.getById(taskId).status, 'waiting_approval');
        assert.equal(h.env.store.approvals.listPending().length, 1);

        if (mode === 'cancel') {
          const res = await h.env.taskLane.cancelTask(taskId);
          assert.equal(res.cancelled, true);
        } else if (mode === 'emergency_stop') {
          const count = await h.env.taskLane.emergencyStopAll('user', 'stop everything');
          assert.equal(count, 1);
        } else {
          const updated = await h.env.taskLane.resolveApproval(approvalId, 'denied', '用户拒绝执行');
          assert.equal(updated?.status, 'denied');
        }

        assert.equal(h.env.store.tasks.getById(taskId).status, 'cancelled', `${mode}: task must be cancelled`);
        assert.equal(h.env.store.approvals.listPending().length, 0, `${mode}: no pending approvals may remain`);
        assert.equal(h.env.store.approvals.getById(approvalId)?.status, 'denied', `${mode}: approval must be denied`);

        const cancelMsg = h.env.store.messages.getById(`task-cancelled-${taskId}`);
        assert.ok(cancelMsg, `${mode}: chat must receive cancellation receipt message`);
        if (mode === 'cold_deny') {
          assert.match(cancelMsg.content, /审批已拒绝/, 'cold denial chat receipt must include rejection summary');
        }
      } finally {
        await h.close();
      }
    });
  }
});

test('P1-4: normal wakeup never clears login:* / capability / signal blockers; only matching recoveryOwner unblocks', async () => {
  await withTempDir(async (ws) => {
    const h = createWorkstreamEnv(ws);
    h.runtime.start();
    try {
      h.workstreams.createWorkstream({ slug: 'csdn-ops', title: 'CSDN Ops', autonomy: 'full', platforms: ['CSDN'] });
      h.workstreams.updateWorkstream('csdn-ops', { waitFor: 'login:csdn', waitReason: '等待扫码登录 CSDN' });

      assert.equal(h.runtime.hasLoginWaiter('csdn'), true);
      const wakeLogin = h.runtime.onWakeup({ topicKey: 'ws:csdn-ops', note: 'scheduled check', wakeAtIso: '2027-01-01T00:00:00.000Z' });
      assert.equal(wakeLogin, 'defer', 'wakeup must defer while waiting for login:csdn');
      assert.equal(h.store.workstreams.getBySlug('csdn-ops')?.waitFor, 'login:csdn');
      assert.equal(h.runtime.hasLoginWaiter('csdn'), true, 'hasLoginWaiter must remain true after wakeup');
      assert.equal(h.store.tasks.listActive().length, 0);

      const handled = h.runtime.handleLoginResolved('csdn', 'ws:csdn-ops');
      assert.equal(handled, true);
      assert.equal(h.store.tasks.listActive().length, 1);
      assert.equal(h.store.workstreams.getBySlug('csdn-ops')?.waitFor, undefined);

      h.workstreams.createWorkstream({ slug: 'cap-ops', title: 'Cap Ops', autonomy: 'full' });
      h.workstreams.updateWorkstream('cap-ops', { waitFor: 'capability', waitReason: '等待新能力' });
      const wakeCap = h.runtime.onWakeup({ topicKey: 'ws:cap-ops', note: 'scheduled check', wakeAtIso: '2027-01-01T00:00:00.000Z' });
      assert.equal(wakeCap, 'defer', 'wakeup must defer while waiting for capability');
      assert.equal(h.store.workstreams.getBySlug('cap-ops')?.waitFor, 'capability');
      assert.equal(h.store.tasks.listActive().filter((t) => t.scopeId === 'ws:cap-ops').length, 0);

      h.bus.emit('evolution.updated', { runId: 'evo_1', status: 'applied', summary: 'new tool' });
      assert.equal(h.store.tasks.listActive().filter((t) => t.scopeId === 'ws:cap-ops').length, 1);
      assert.equal(h.store.workstreams.getBySlug('cap-ops')?.waitFor, undefined);

      h.workstreams.createWorkstream({ slug: 'sig-ops', title: 'Sig Ops', autonomy: 'full' });
      h.workstreams.updateWorkstream('sig-ops', { waitFor: 'signal', waitReason: '等待外部信号' });
      const wakeSig = h.runtime.onWakeup({ topicKey: 'ws:sig-ops', note: 'scheduled check', wakeAtIso: '2027-01-01T00:00:00.000Z' });
      assert.equal(wakeSig, 'defer', 'wakeup must defer while waiting for signal');
      assert.equal(h.store.workstreams.getBySlug('sig-ops')?.waitFor, 'signal');
    } finally {
      h.runtime.dispose();
      h.store.close();
    }
  });
});

test('P1-5: crash during emergency stop cancels stale-generation running read-only task instead of leaving zombie queued task', async () => {
  await withTempDir(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      await h.env.taskLane.dispose();
      const roStale = h.env.tasks.dispatchTask({
        kind: 'research', title: 'RO During Stop', scopeId: 'main', queueProfile: 'fast', sideEffect: false, payload: {},
      }).task;
      const seStale = h.env.tasks.dispatchTask({
        kind: 'agent-job', title: 'SE During Stop', scopeId: 'main', queueProfile: 'workspace', sideEffect: true, payload: {},
      }).task;
      const claimRo = h.env.lifecycle.claim(roStale);
      const claimSe = h.env.lifecycle.claim(seStale);
      assert.equal(claimRo.claimed, true);
      assert.equal(claimSe.claimed, true);

      // Persist emergency stop directly (simulating crash right after scheduler_control persisted)
      h.env.store.schedulerControl.stopAll('user', 'crash mid-stop');

      // Restart after crash -> reconcileOnStartup runs inside reopen()
      await h.reopen();
      assert.equal(h.env.store.tasks.getById(roStale.id).status, 'cancelled', 'stale-generation read-only running task must be cancelled on first restart');
      assert.equal(h.env.store.tasks.getById(seStale.id).status, 'needs_human_check', 'side-effecting running task must still require human check');

      h.env.taskLane.resumeAll('user');
      assert.equal(h.env.store.tasks.listActive().filter((t) => t.status === 'queued').length, 0, 'zero zombie queued tasks remain');
    } finally {
      await h.close();
    }
  });

  // Control: identical read-only running task WITHOUT emergency stop requeues and completes normally
  await withTempDir(async (ws) => {
    const h = bootP0Harness(ws);
    try {
      await h.env.taskLane.dispose();
      const roNormal = h.env.tasks.dispatchTask({
        kind: 'research', title: 'RO Normal Crash', scopeId: 'main', queueProfile: 'fast', sideEffect: false, payload: {},
      }).task;
      assert.equal(h.env.lifecycle.claim(roNormal).claimed, true);

      await h.reopen();
      h.env.taskLane.kick();
      await until(() => h.env.store.tasks.getById(roNormal.id).status === 'done', 3000);
    } finally {
      await h.close();
    }
  });
});

test('PR5 receipt guard: rejects CSDN homepage URL, wrong account URL, mismatched articleId, or non-numeric ID into uncertain lock', async () => {
  const cases = [
    {
      name: 'homepage URL for publish',
      operation: 'csdn.publish',
      result: { ok: true, operation: 'csdn.publish', account: 'm0_59392335', status: 'published', articleId: '999', articleUrl: 'https://blog.csdn.net/' },
      expectOk: false,
    },
    {
      name: 'wrong account in blog URL',
      operation: 'csdn.publish',
      result: { ok: true, operation: 'csdn.publish', account: 'm0_59392335', status: 'published', articleId: '999', articleUrl: 'https://blog.csdn.net/someone_else/article/details/999' },
      expectOk: false,
    },
    {
      name: 'mismatched articleId in blog URL',
      operation: 'csdn.publish',
      result: { ok: true, operation: 'csdn.publish', account: 'm0_59392335', status: 'published', articleId: '999', articleUrl: 'https://blog.csdn.net/m0_59392335/article/details/888' },
      expectOk: false,
    },
    {
      name: 'non-numeric articleId',
      operation: 'csdn.publish',
      result: { ok: true, operation: 'csdn.publish', account: 'm0_59392335', status: 'published', articleId: 'abc', articleUrl: 'https://blog.csdn.net/m0_59392335/article/details/abc' },
      expectOk: false,
    },
    {
      name: 'valid publish URL matching account and articleId',
      operation: 'csdn.publish',
      result: { ok: true, operation: 'csdn.publish', account: 'm0_59392335', status: 'published', articleId: '173151941', articleUrl: 'https://blog.csdn.net/m0_59392335/article/details/173151941' },
      expectOk: true,
    },
    {
      name: 'draft with mismatched editor articleId',
      operation: 'csdn.draft',
      result: { ok: true, operation: 'csdn.draft', account: 'm0_59392335', status: 'draft', articleId: '173151942', articleUrl: 'https://editor.csdn.net/md/?articleId=999' },
      expectOk: false,
    },
    {
      name: 'draft with matching editor URL',
      operation: 'csdn.draft',
      result: { ok: true, operation: 'csdn.draft', account: 'm0_59392335', status: 'draft', articleId: '173151942', articleUrl: 'https://editor.csdn.net/md/?articleId=173151942' },
      expectOk: true,
    },
  ];

  for (const tc of cases) {
    await withTempDir(async (ws) => {
      const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
      const bus = new EventBus();
      const tasks = new TaskStoreService(store.tasks, bus);
      const lifecycle = new TaskLifecycleService(store.tasks);
      const locks = new ResourceLockManager(store.locks);
      const constraints = new MemoryConstraintGuard({ localConstraints: store.localConstraints });
      const active = new Map();
      const gate = new TaskApprovalGate(
        store.tasks, store.approvals, locks, { notify: async () => undefined }, bus, ws, undefined,
        { csdnMandates: store.csdnMandates, checkMemoryConstraint: (i) => constraints.checkAction(i), journal: store.journal },
        lifecycle,
      );
      gate.bindActiveTaskLookup((id) => active.get(id));
      const actionGuard = new ExternalActionGuard({ repo: store.actions, csdnMandates: store.csdnMandates, eventBus: bus });
      const handlers = createInternalToolHandlers({
        workspaceDir: ws, tasks, actionGuard,
        csdnPublisher: { publishArticle: async () => tc.result },
        authorizeToolCall: gate.authorizeToolCall.bind(gate),
        getTaskSignal: (id, aid) => gate.getTaskSignal(id, aid),
      });
      try {
        const mandate = store.csdnMandates.issue(
          {
            scopeId: 'main', account: 'm0_59392335', operations: ['csdn.draft', 'csdn.publish'],
            expiresAt: new Date(Date.now() + 86400_000).toISOString(), dailyLimit: 5,
            timeZone: 'UTC', weekdays: [1, 2, 3, 4, 5, 6, 7], startMinute: 0, endMinute: 1440,
          },
          'owner:csdn-receipt-test',
        );
        const t = tasks.dispatchTask(
          {
            kind: 'agent-job', title: tc.name, scopeId: 'main', sideEffect: true,
            payload: { csdnRequest: { mandateId: mandate.id, operations: [tc.operation] } },
          },
          undefined,
          { origin: 'user_web' },
        ).task;
        const c = lifecycle.claim(t);
        assert.equal(c.claimed, true);
        active.set(t.id, {
          task: c.task, attemptId: c.attempt.id, resourceKeys: [], traceEvents: [],
          signal: new AbortController().signal, onLocksReleased() {},
        });

        const call = handlers.csdnPublish(
          {
            account: 'm0_59392335', operation: tc.operation, title: 'Test CSDN Article Title',
            markdownContent: '# Hello CSDN', publishIntentId: `intent:${tc.name}`,
          },
          { lane: 'task', taskId: t.id, attemptId: c.attempt.id },
        );

        if (tc.expectOk) {
          const res = await call;
          assert.equal(res.articleId, tc.result.articleId);
          const ledger = store.actions.listByTask(t.id);
          assert.equal(ledger.length, 1);
          assert.equal(ledger[0].status, 'confirmed');
          assert.equal(ledger[0].evidenceSource, 'adapter');
        } else {
          await assert.rejects(call, /待核实|锁定防重/, tc.name);
          const ledger = store.actions.listByTask(t.id);
          assert.equal(ledger.length, 1);
          assert.equal(ledger[0].status, 'uncertain', `${tc.name}: invalid receipt must lock as uncertain`);
          assert.equal(ledger[0].evidenceSource, 'adapter');
        }
      } finally {
        gate.dispose();
        store.close();
      }
    });
  }
});
