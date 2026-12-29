import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { SqliteGoalKernel } from '../dist/adapters/storage/sqlite-goal-kernel.js';
import { SqliteGoalScheduling } from '../dist/adapters/storage/sqlite-goal-scheduling.js';
import { GoalKernel } from '../dist/runtime/goal-kernel.js';
import { GoalRuntimeScheduler } from '../dist/runtime/goal-runtime-scheduler.js';
import { reduceGoalTask } from '../dist/domain/goals/task-state-machine.js';
import { createGoalRuntimeRoutes } from '../dist/adapters/channels/web-routes-goal-runtime.js';
import { goalReasonText } from '../web/goal-user-panels.js';

const recurringGoal = {
  id: 'g-csdn',
  kind: 'recurring',
  title: 'CSDN 每日发帖',
  objective: '每天发帖',
  acceptance: ['ok'],
  constraints: [],
  authorizationRef: null,
  requiredCapabilities: ['goal.compute'],
  triggerSpec: [{ id: 'manual', kind: 'manual', overlap: 'skip' }],
};

test('enqueue supersedes stale failed-plan occurrences on recurring overlap:skip goals while preserving provider waits', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const port = new SqliteGoalKernel(db, reduceGoalTask);
  const kernel = new GoalKernel(port);
  const store = new SqliteGoalScheduling(db);
  kernel.createGoal(recurringGoal);

  // 1. Stale goal_plan_failed occurrence should be superseded by a new manual trigger.
  const first = port.enqueue('g-csdn', 'run-1', 'manual', 100);
  assert.equal(first?.state, 'queued');
  const claim = store.claimPlan(100, 60000);
  assert.ok(claim);
  assert.equal(store.settlePlan(claim, null, 'goal_plan_failed', 110), true);
  assert.equal(store.blockedPlans(5).length, 1);

  const second = port.enqueue('g-csdn', 'run-2', 'manual', 200);
  assert.equal(second?.state, 'queued', 'new manual trigger must not be silently skipped as overlap');
  const oldRow = db.prepare("SELECT state, reason FROM goal_occurrences WHERE trigger_key='run-1'").get();
  assert.deepEqual({ ...oldRow }, { state: 'skipped', reason: 'goal_plan_failed:superseded' });

  // 2. Active provider wait must NOT be superseded by a duplicate manual click.
  const claim2 = store.claimPlan(200, 60000);
  assert.ok(claim2);
  assert.equal(store.settlePlan(claim2, null, 'goal_provider_unavailable', 210), true);
  const third = port.enqueue('g-csdn', 'run-3', 'manual', 300);
  assert.equal(third?.state, 'skipped');
  assert.equal(third?.reason, 'overlap');
});

test('scheduler classifies planning timeouts for bounded auto-retry and logs detailed non-timeout failures', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const port = new SqliteGoalKernel(db, reduceGoalTask);
  const kernel = new GoalKernel(port);
  const store = new SqliteGoalScheduling(db);
  kernel.createGoal(recurringGoal);
  port.enqueue('g-csdn', 'k-timeout', 'manual', 10);

  let now = 10;
  let attempts = 0;
  const errors = [];
  const scheduler = new GoalRuntimeScheduler({
    port,
    store,
    now: () => now,
    onError: (msg) => errors.push(msg),
    plan: async () => {
      attempts++;
      if (attempts === 1) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return [{ key: 't1', objective: 'ok', acceptance: ['proof'], capabilities: ['goal.compute'], dependsOn: [], effectRisk: 'read_only', maxAttempts: 1 }];
    },
    execute: async () => {},
    verify: async () => null,
  });

  await scheduler.tick();
  await setImmediate();
  assert.equal(attempts, 1);
  assert.equal(store.blockedPlans(5)[0].reason, 'goal_plan_timeout');
  assert.ok(errors.some((e) => e.startsWith('goal_plan_timeout:TimeoutError:')));

  // Before backoff elapses, do not retry yet.
  now = 5000;
  await scheduler.tick();
  await setImmediate();
  assert.equal(attempts, 1);

  // After 10s backoff, retry succeeds and starts a Run.
  now = 10020;
  await scheduler.tick();
  await setImmediate();
  assert.equal(attempts, 2);
  assert.equal(store.blockedPlans(5).length, 0);
  assert.equal(port.listRuns(5).length, 1);
  await scheduler.dispose();

  // Ordinary non-timeout failure stays blocked and logs real detail with zero auto-retry.
  const db2 = new DatabaseSync(':memory:');
  t.after(() => db2.close());
  const port2 = new SqliteGoalKernel(db2, reduceGoalTask);
  const store2 = new SqliteGoalScheduling(db2);
  new GoalKernel(port2).createGoal(recurringGoal);
  port2.enqueue('g-csdn', 'k-err', 'manual', 10);
  let failAttempts = 0;
  const failErrors = [];
  const scheduler2 = new GoalRuntimeScheduler({
    port: port2,
    store: store2,
    now: () => 100000,
    onError: (msg) => failErrors.push(msg),
    plan: async () => { failAttempts++; throw new Error('ACP session cancelled.'); },
    execute: async () => {},
    verify: async () => null,
  });
  await scheduler2.tick();
  await setImmediate();
  await scheduler2.tick();
  await setImmediate();
  assert.equal(failAttempts, 1);
  assert.equal(store2.blockedPlans(5)[0].reason, 'goal_plan_failed');
  assert.ok(failErrors.some((e) => e === 'goal_plan_failed:Error: ACP session cancelled.'));
  await scheduler2.dispose();
});

test('POST /api/goal-runtime/retry-plan wakes blocked occurrence and UI translates plan failure codes', async () => {
  const woke = [];
  const route = createGoalRuntimeRoutes({
    port: {
      getGoal: (id) => id === 'g-csdn' ? { id, revision: 1, state: 'active', definition: recurringGoal } : null,
      listGoals: () => [], listRuns: () => [], listTasks: () => [], attempts: () => [],
      workers: () => [], listOccurrences: () => [], events: () => [],
    },
    store: {
      cursor: () => null,
      wakePlan: (g, k) => { woke.push({ g, k }); return true; },
    },
    createGoal: () => {},
    installRoot: () => false,
    pendingApprovals: () => [],
    resolveApproval: () => false,
    isStopped: () => false,
    emergencyStop: () => false,
    sanitize: (s) => s,
  });

  let status = 0;
  let payload = null;
  await route.handle({
    url: new URL('http://127.0.0.1:3190/api/goal-runtime/retry-plan'),
    method: 'POST',
    ownerSessionKey: 'owner-1',
    authenticated: true,
    readJson: async () => ({ goalId: 'g-csdn', key: 'chat:123' }),
    res: { setHeader: () => {} },
    sendJson: (s, p) => { status = s; payload = p; },
  });
  assert.equal(status, 200);
  assert.deepEqual(payload, { accepted: true });
  assert.deepEqual(woke, [{ g: 'g-csdn', k: 'chat:123' }]);

  assert.ok(goalReasonText('goal_plan_failed').includes('重试规划'));
  assert.ok(goalReasonText('goal_plan_timeout').includes('自动重试'));
  assert.ok(goalReasonText('goal_plan_requires_input').includes('工位/权限范围校验'));
  assert.ok(goalReasonText('goal_capability_unavailable').includes('暂未就绪'));
});
