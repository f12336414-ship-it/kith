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
import { GoalNativeAcpProvider } from '../dist/adapters/engines/acp/goal-native-acp-provider.js';
import { GoalModelOutputError } from '../dist/contracts/goal-model-output.js';
import { GoalMainChat } from '../dist/runtime/goal-main-chat.js';
import { SqliteGoalChat } from '../dist/adapters/storage/sqlite-goal-chat.js';
import { SqliteGoalEventInbox } from '../dist/adapters/storage/sqlite-goal-events-inbox.js';
import { GoalEventPoller } from '../dist/runtime/goal-event-poller.js';
import { GoalAuthorityService } from '../dist/runtime/goal-authority-service.js';
import { GoalModelCoordinator } from '../dist/runtime/goal-model-coordinator.js';
import { goalReasonText, scheduleText } from '../web/goal-user-panels.js';
import { extractEditableSchedule } from '../web/goal-app-tasks.js';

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
  assert.ok(goalReasonText('verifier_unavailable').includes('独立验收阶段调用失败'));
  assert.ok(goalReasonText('verifier_timeout').includes('自动重试验收'));
});

const testPin = { connectionId: 'fixture', version: 1, name: 'fixture', model: 'test', source: 'worker' };
const computeSkill = { id: 'compute', version: '1', enabled: true, provides: ['goal.compute'], requiresMcp: [] };

function registerComputeWorker(kernel, id, now) {
  assert.equal(kernel.registerWorker({
    id, revision: '1', modelPin: testPin, lifecycle: 'permanent', runId: null,
    expiresAt: null, maxConcurrency: 1, readOnly: true,
    bindings: { skills: [{ id: computeSkill.id, version: computeSkill.version }], mcp: [] },
  }, { skills: [computeSkill], mcp: [] }, now), true);
}

function seedVerifyingTask(port, now) {
  const kernel = new GoalKernel(port);
  registerComputeWorker(kernel, 'w1', now);
  kernel.createGoal({
    ...recurringGoal,
    id: 'g-verify',
    kind: 'once',
    triggerSpec: null,
  });
  port.enqueue('g-verify', 'once-1', 'manual', now);
  const run = port.startRun('g-verify', 'once-1', [
    { key: 't1', objective: 'work', acceptance: ['proof'], capabilities: ['goal.compute'], dependsOn: [], effectRisk: 'read_only', maxAttempts: 1 },
  ], now);
  const task = port.listTasks(run.id)[0];
  const claim = port.claim(task.id, now, 30000);
  assert.ok(claim);
  assert.equal(port.observe(claim.attempt.id, claim.attempt.leaseToken, 'done-output', now + 1), true);
  assert.equal(port.confirmStopped(claim.attempt.id, 'stopped-ok', now + 2), true);
  return { run, task };
}

test('scheduler retries verifier timeouts with backoff without re-executing worker', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const port = new SqliteGoalKernel(db, reduceGoalTask);
  const store = new SqliteGoalScheduling(db);
  let now = 1000;
  const { run, task } = seedVerifyingTask(port, now);

  let verifyCalls = 0;
  let executeCalls = 0;
  const errors = [];
  const scheduler = new GoalRuntimeScheduler({
    port,
    store,
    now: () => now,
    onError: (msg) => errors.push(msg),
    plan: async () => null,
    execute: async () => { executeCalls++; },
    verify: async (input) => {
      verifyCalls++;
      if (verifyCalls === 1) {
        const err = new Error('verifier slow timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return input.claim.subject === 'task' ? 'task-verified-proof' : 'run-verified-proof';
    },
  });

  // First tick: verifier times out, enters retry_wait for +10s, logs detail.
  await scheduler.tick();
  await setImmediate();
  assert.equal(verifyCalls, 1);
  assert.equal(executeCalls, 0);
  assert.ok(errors.some((e) => e.startsWith('verifier_timeout:TimeoutError: verifier slow timeout')));
  assert.deepEqual(store.verificationStatus(run.id), [
    { subject: 'task', id: task.id, state: 'retry_wait', reason: 'verifier_timeout' },
  ]);

  // Before 10s backoff elapses, do not retry.
  now = 6000;
  await scheduler.tick();
  await setImmediate();
  assert.equal(verifyCalls, 1);

  // After 10s backoff, retry succeeds without re-running worker.
  now = 11005;
  await scheduler.tick();
  await setImmediate();
  assert.equal(verifyCalls, 2);
  assert.equal(executeCalls, 0);
  assert.equal(port.listTasks(run.id)[0].state, 'succeeded');
  await scheduler.dispose();
});

test('scheduler logs non-timeout verifier failures, stays blocked until manual wake, and logs worker/cleanup failures', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const port = new SqliteGoalKernel(db, reduceGoalTask);
  const store = new SqliteGoalScheduling(db);
  const now = 2000;
  const { run, task } = seedVerifyingTask(port, now);

  let verifyCalls = 0;
  const errors = [];
  const scheduler = new GoalRuntimeScheduler({
    port,
    store,
    now: () => now,
    onError: (msg) => errors.push(msg),
    plan: async () => null,
    execute: async () => {},
    verify: async () => {
      verifyCalls++;
      if (verifyCalls === 1) throw new Error('bad verifier socket');
      return 'manual-retry-proof';
    },
  });

  await scheduler.tick();
  await setImmediate();
  await scheduler.tick();
  await setImmediate();
  assert.equal(verifyCalls, 1);
  assert.ok(errors.some((e) => e === 'verifier_unavailable:Error: bad verifier socket'));
  assert.deepEqual(store.verificationStatus(run.id), [
    { subject: 'task', id: task.id, state: 'blocked', reason: 'verifier_unavailable' },
  ]);

  // Manual wakeVerification unlocks retry.
  assert.equal(store.wakeVerification('task', task.id, now), true);
  await scheduler.tick();
  await setImmediate();
  assert.equal(verifyCalls, 2);
  assert.equal(port.listTasks(run.id)[0].state, 'succeeded');
  await scheduler.dispose();

  // Worker failure & cleanup failure log sanitized error details.
  const db2 = new DatabaseSync(':memory:');
  t.after(() => db2.close());
  const port2 = new SqliteGoalKernel(db2, reduceGoalTask);
  const store2 = new SqliteGoalScheduling(db2);
  const kernel2 = new GoalKernel(port2);
  registerComputeWorker(kernel2, 'w2', 0);
  kernel2.createGoal({
    ...recurringGoal,
    id: 'g-fail',
    kind: 'once',
    triggerSpec: null,
  });
  port2.enqueue('g-fail', 'once-fail', 'manual', 100);
  port2.startRun('g-fail', 'once-fail', [
    { key: 't1', objective: 'boom', acceptance: ['ok'], capabilities: ['goal.compute'], dependsOn: [], effectRisk: 'read_only', maxAttempts: 1 },
  ], 100);
  const failErrors = [];
  const scheduler2 = new GoalRuntimeScheduler({
    port: port2,
    store: store2,
    now: () => 200,
    onError: (msg) => failErrors.push(msg),
    plan: async () => null,
    execute: async () => { throw new Error('worker crashed hard'); },
    recoverStopped: async () => { throw new Error('cleanup rpc failed'); },
    verify: async () => null,
  });
  await scheduler2.tick();
  await setImmediate();
  assert.ok(failErrors.some((e) => e === 'goal_worker_failure:Error: worker crashed hard'));
  await scheduler2.tick();
  await setImmediate();
  assert.ok(failErrors.some((e) => e === 'goal_cleanup_failed:Error: cleanup rpc failed'));
  await scheduler2.dispose();
});

test('native ACP allows read-only list_resources and read_resource while blocking run_command', async () => {
  const runWithTool = async (toolName) => {
    const enc = new TextEncoder(), dec = new TextDecoder(), mode = 'permission-profile:kith_native';
    let out, buffer = '', stopped = false;
    const readable = new ReadableStream({ start(c) { out = c; } });
    const send = (o) => { if (!stopped) try { out.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch {} };
    const writable = new WritableStream({
      write(bytes) {
        buffer += dec.decode(bytes, { stream: true });
        for (let end; (end = buffer.indexOf('\n')) !== -1;) {
          const m = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (m.id === undefined) continue;
          if (m.method === 'initialize') {
            send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === 'session/new') {
            send({
              jsonrpc: '2.0', id: m.id,
              result: {
                sessionId: 's',
                configOptions: [
                  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] },
                  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'test', options: [{ value: 'test', name: 'test' }] },
                ],
              },
            });
          } else if (m.method === 'session/prompt') {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: toolName, title: toolName, status: 'completed' } } });
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"kind":"reply","text":"ok"}' } } } });
            send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
          }
        }
      },
    });
    const provider = new GoalNativeAcpProvider(testPin, 't-acp', () => ({
      open: async () => ({
        readable, writable, exited: new Promise(() => {}), requiredMode: mode, cwd: '/work',
        mcpServers: [], authMethod: '', diagnostic: () => '',
        stop: async () => { if (!stopped) { stopped = true; try { out.close(); } catch {} } },
      }),
    }), () => true);
    try {
      return await provider.prompt('check', [], { steps: 1, outputTokens: 100, toolCalls: 0 }, new AbortController().signal);
    } finally {
      await provider.stop();
    }
  };

  assert.equal((await runWithTool('list_resources')).stopReason, 'stop');
  assert.equal((await runWithTool('read_resource')).stopReason, 'stop');
  await assert.rejects(
    runWithTool('run_command'),
    (e) => e instanceof GoalModelOutputError && e.message.includes('Disallowed built-in ACP tool completed: run_command'),
  );
});

test('GoalMainChat proposes automatic mode for non-critical actions on autonomous goals', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const port = new SqliteGoalKernel(db, reduceGoalTask);
  const kernel = new GoalKernel(port);
  const chatStore = new SqliteGoalChat(db);
  const chat = new GoalMainChat({
    chat: chatStore,
    port,
    now: () => 1000,
    sanitize: (s) => s,
    knownCapabilities: () => ['csdn.publish', 'csdn.save_draft', 'browser.read'],
    createGoal: (g) => kernel.createGoal(g),
    model: () => ({
      pin: testPin,
      stop: async () => ({ confirmed: true, evidence: 'ok' }),
      prompt: async () => ({
        text: JSON.stringify({
          kind: 'goal',
          title: 'CSDN 自主运营',
          goalKind: 'recurring',
          acceptance: ['发布成功'],
          capabilities: ['csdn.publish', 'csdn.save_draft'],
          authorizationTargets: [
            { capability: 'csdn.publish', target: 'csdn:m0_59392335', targetMatch: 'exact', mode: 'approve', maxRisk: 'high' },
            { capability: 'csdn.save_draft', target: 'csdn:m0_59392335', targetMatch: 'exact', mode: 'approve', maxRisk: 'critical' },
          ],
        }),
        stopReason: 'stop', modelSteps: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1, durationMs: 1,
      }),
    }),
  });
  const reply = await chat.ask('req-auto-1', 'CSDN 全自动自主运营每天发帖', 5000);
  assert.ok(reply.reply.length > 0);
  const created = port.listGoals()[0];
  assert.ok(created);
  const rules = created.definition.authorizationProposal;
  assert.equal(rules.find((r) => r.capability === 'csdn.publish')?.mode, 'automatic');
  assert.equal(rules.find((r) => r.capability === 'csdn.save_draft')?.mode, 'approve');
  await chat.dispose();
});

test('cross-goal goal.run.succeeded event triggers downstream goal and revise supports upstreamGoalId', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const port = new SqliteGoalKernel(db, reduceGoalTask);
  const kernel = new GoalKernel(port);
  const store = new SqliteGoalScheduling(db);
  const authority = new GoalAuthorityService(port);
  const inbox = new SqliteGoalEventInbox(db, (s) => s);
  registerComputeWorker(kernel, 'w-up', 0);

  kernel.createGoal({
    ...recurringGoal,
    id: 'g-x',
    title: 'X 热点雷达',
    triggerSpec: [{ id: 'manual', kind: 'manual', overlap: 'skip' }],
  });
  kernel.createGoal({
    ...recurringGoal,
    id: 'g-csdn-linked',
    title: 'CSDN 联动发帖',
    authorizationRef: 'auth:csdn-linked',
    triggerSpec: [
      { id: 'manual', kind: 'manual', overlap: 'skip' },
      { id: 'upstream:g-x', kind: 'event', eventType: 'goal.run.succeeded', sourceId: 'g-x', overlap: 'queue' },
    ],
  });

  // Pause check / authorization gate helper matching host.
  const goalEventScoped = (goalId, revision, triggerId) => {
    const g = port.getGoal(goalId);
    if (!g || g.state !== 'active' || g.revision !== revision) return false;
    if (!g.definition.triggerSpec?.some((tr) => tr.id === triggerId && tr.kind === 'event' && tr.eventType === 'goal.run.succeeded')) return false;
    if (!g.definition.authorizationRef) return true;
    const r = port.root(g.definition.authorizationRef);
    return !!r && r.goalRevision === revision && r.revokedAt === null && r.validFrom <= 5000 && r.validUntil > 5000;
  };

  let poller;
  const scheduler = new GoalRuntimeScheduler({
    port,
    store,
    now: () => 5000,
    plan: async () => null,
    execute: async () => {},
    verify: async ({ claim }) => claim.subject === 'task' ? 'task-ok' : 'run-ok-x',
    runAccepted: (run, evidence) => {
      const subs = port.listGoals().flatMap((g) => g.definition.id === run.goalId ? [] : (g.definition.triggerSpec ?? [])
        .filter((tr) => tr.kind === 'event' && tr.eventType === 'goal.run.succeeded' && tr.sourceId === run.goalId && g.state === 'active')
        .map((tr) => ({ goalId: g.definition.id, goalRevision: g.revision, triggerId: tr.id })));
      if (!subs.length) return;
      const payload = {
        sourceGoalId: run.goalId,
        sourceGoalTitle: run.definition.title,
        sourceRunId: run.id,
        acceptedEvidence: evidence,
        taskSummaries: port.listTasks(run.id).filter((tk) => tk.state === 'succeeded').map((tk) => ({
          key: tk.key, objective: tk.objective, observation: port.attempts(tk.id).at(-1)?.observation ?? '',
        })),
      };
      inbox.acceptGoalEvent(run.goalId, run.id, 'goal.run.succeeded', payload, subs, 5000);
      inbox.acceptGoalEvent(run.goalId, run.id, 'goal.run.succeeded', payload, subs, 5000); // idempotent
    },
  });

  poller = new GoalEventPoller(inbox, () => [], () => [], (delivery) => {
    if (delivery.event.eventType !== 'goal.run.succeeded') return 'skip';
    const g = port.getGoal(delivery.goalId);
    if (!g || g.revision !== delivery.goalRevision || g.state === 'archived' || g.state === 'completed') return 'skip';
    if (!goalEventScoped(g.definition.id, g.revision, delivery.triggerId)) return 'wait';
    return port.enqueue(delivery.goalId, delivery.key, delivery.triggerId, delivery.event.at) ? 'dispatched' : 'wait';
  }, () => 5000);

  port.enqueue('g-x', 'x-1', 'manual', 1000);
  const runX = port.startRun('g-x', 'x-1', [
    { key: 'scan', objective: 'scan X', acceptance: ['brief'], capabilities: ['goal.compute'], dependsOn: [], effectRisk: 'read_only', maxAttempts: 2 },
  ], 1000);
  const taskX = port.listTasks(runX.id)[0];
  const claimX = port.claim(taskX.id, 1000, 30000);
  assert.ok(claimX);
  assert.equal(port.observe(claimX.attempt.id, claimX.attempt.leaseToken, 'hot topic: MCP events', 1001), true);
  assert.equal(port.confirmStopped(claimX.attempt.id, 'stopped', 1002), true);

  await scheduler.tick();
  await setImmediate();
  await scheduler.tick();
  await setImmediate();
  assert.equal(port.getRun(runX.id)?.state, 'succeeded');
  assert.equal(inbox.pending().length, 1, 'duplicate acceptGoalEvent must be idempotent');

  // Unauthorized downstream goal waits instead of dispatching.
  await poller.poll();
  assert.equal(inbox.pending().length, 1);

  // Installing authorization lets downstream enqueue with upstream observation.
  assert.equal(authority.installOwnerAuthorization({
    id: 'auth:csdn-linked', goalId: 'g-csdn-linked', goalRevision: 1, revision: 1,
    validFrom: 0, validUntil: 99999, revokedAt: null,
    rules: [{ id: 'r0', capability: 'goal.compute', target: 'local', maxRisk: 'low', mode: 'automatic' }],
  }), true);
  await poller.poll();
  assert.equal(inbox.pending().length, 0);
  const occ = port.listOccurrences(10).find((o) => o.goalId === 'g-csdn-linked');
  assert.ok(occ);
  const ev = inbox.event('g-csdn-linked', occ.key);
  assert.equal(ev?.eventType, 'goal.run.succeeded');
  assert.equal(ev?.data.acceptedEvidence, 'run-ok-x');
  assert.equal(ev?.data.taskSummaries[0].observation, 'hot topic: MCP events');

  await poller.close();
  await scheduler.dispose();

  // Route revise supports attaching/clearing upstreamGoalId while keeping authorization when content unchanged.
  let savedSchedule = null;
  const route = createGoalRuntimeRoutes({
    port,
    store,
    createGoal: () => {},
    installRoot: () => false,
    requestSchedule: (def) => { savedSchedule = def; return true; },
    pendingApprovals: () => [],
    resolveApproval: () => false,
    isStopped: () => false,
    emergencyStop: () => false,
    sanitize: (s) => s,
  });
  let status = 0, payload = null;
  await route.handle({
    url: new URL('http://127.0.0.1:3190/api/goal-runtime/goals/g-csdn-linked/revise'),
    method: 'POST',
    ownerSessionKey: 'owner-1',
    authenticated: true,
    readJson: async () => ({ revision: 1, upstreamGoalId: 'g-x' }),
    res: { setHeader: () => {} },
    sendJson: (s, p) => { status = s; payload = p; },
  });
  assert.equal(status, 200);
  assert.equal(payload.unchanged, true);

  await route.handle({
    url: new URL('http://127.0.0.1:3190/api/goal-runtime/goals/g-csdn-linked/revise'),
    method: 'POST',
    ownerSessionKey: 'owner-1',
    authenticated: true,
    readJson: async () => ({ revision: 1, upstreamGoalId: null }),
    res: { setHeader: () => {} },
    sendJson: (s, p) => { status = s; payload = p; },
  });
  assert.equal(status, 200);
  assert.equal(payload.requiresReauthorization, false);
  assert.equal(savedSchedule.triggerSpec.some((tr) => tr.kind === 'event'), false);

  const schedInfo = extractEditableSchedule(port.getGoal('g-csdn-linked').definition);
  assert.equal(schedInfo.editable, true);
  assert.equal(schedInfo.upstreamGoalId, 'g-x');
  assert.ok(scheduleText(port.getGoal('g-csdn-linked').definition).includes('上游目标完成后联动'));
});

test('native ACP soft-denies tool calls at budget limit and classifies hard overrun with explicit code', async () => {
  const runScenario = async (requestedCalls) => {
    const enc = new TextEncoder(), dec = new TextDecoder(), mode = 'permission-profile:kith_native';
    let out, buffer = '', stopped = false, realToolInvocations = 0;
    const readable = new ReadableStream({ start(c) { out = c; } });
    const send = (o) => { if (!stopped) try { out.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch {} };
    const toolReplies = [];
    const writable = new WritableStream({
      write(bytes) {
        buffer += dec.decode(bytes, { stream: true });
        for (let end; (end = buffer.indexOf('\n')) !== -1;) {
          const m = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (m.id === undefined) continue;
          if (m.method === 'initialize') {
            send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === 'session/new') {
            send({
              jsonrpc: '2.0', id: m.id,
              result: {
                sessionId: 's',
                configOptions: [
                  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] },
                  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'test', options: [{ value: 'test', name: 'test' }] },
                ],
              },
            });
          } else if (m.method === 'session/prompt') {
            (async () => {
              for (let i = 0; i < requestedCalls; i++) {
                const reply = await mcpRef({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name: 'demo_read', arguments: {} } }, new AbortController().signal);
                toolReplies.push(reply);
              }
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"ok":true}' } } } });
              send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
            })();
          }
        }
      },
    });
    let mcpRef;
    const provider = new GoalNativeAcpProvider(testPin, 't-budget', (services) => {
      mcpRef = services.mcp;
      return {
        open: async () => ({
          readable, writable, exited: new Promise(() => {}), requiredMode: mode, cwd: '/work',
          mcpServers: [], authMethod: '', diagnostic: () => '',
          stop: async () => { if (!stopped) { stopped = true; try { out.close(); } catch {} } },
        }),
      };
    }, () => true);
    const tool = { name: 'demo_read', description: 'read', inputSchema: { type: 'object', properties: {} }, invoke: async () => { realToolInvocations++; return { data: 'ok' }; } };
    try {
      const res = await provider.prompt('check', [tool], { steps: 1, outputTokens: 100, toolCalls: 1 }, new AbortController().signal);
      return { res, realToolInvocations, toolReplies };
    } finally {
      await provider.stop();
    }
  };

  // Soft budget denial at call #2: returns budget_exhausted without calling real tool again, and still finishes cleanly.
  const soft = await runScenario(2);
  assert.equal(soft.res.stopReason, 'stop');
  assert.equal(soft.realToolInvocations, 1);
  assert.match(soft.toolReplies[1].result.content[0].text, /tool_call_budget_exhausted_finalize_now/);

  // Hard overrun past limit + grace (1 + 4 = 5): aborts with explicit goal_worker_tool_limit error.
  await assert.rejects(
    runScenario(7),
    (e) => e instanceof GoalModelOutputError && e.message === 'goal_worker_tool_limit',
  );
});

test('GoalModelCoordinator deterministically normalizes read_only maxAttempts>=2 and possible_write maxAttempts=1', async () => {
  const coordinator = new GoalModelCoordinator({
    model: () => ({
      pin: testPin,
      stop: async () => ({ confirmed: true, evidence: 'ok' }),
      prompt: async () => ({
        text: JSON.stringify({
          tasks: [
            { key: 'r1', objective: 'read', acceptance: ['ok'], capabilities: ['goal.compute'], dependsOn: [], effectRisk: 'read_only', maxAttempts: 1 },
            { key: 'w1', objective: 'write', acceptance: ['ok'], capabilities: ['csdn.publish'], dependsOn: ['r1'], effectRisk: 'possible_write', maxAttempts: 3 },
          ],
        }),
        stopReason: 'stop', modelSteps: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1, durationMs: 1,
      }),
    }),
    candidates: () => [{ capabilities: ['goal.compute'], readOnly: true }, { capabilities: ['csdn.publish'], readOnly: false }],
    evidence: () => null,
    writeAllowed: () => true,
  });
  const tasks = await coordinator.plan({
    occurrence: { goalId: 'g', goalRevision: 1, key: 'k', triggerId: 'manual', at: 1, state: 'planning', reason: null },
    definition: {
      id: 'g', kind: 'once', title: 't', objective: 'o', acceptance: ['ok'], constraints: [],
      authorizationRef: 'auth:g', requiredCapabilities: ['goal.compute', 'csdn.publish'], triggerSpec: null,
    },
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(tasks);
  assert.equal(tasks.find((t) => t.key === 'r1')?.maxAttempts, 2);
  assert.equal(tasks.find((t) => t.key === 'w1')?.maxAttempts, 1);
});

test('native ACP enforces idle timeout (not flat wall cap) and injects tool boundary notice', async () => {
  assert.ok(goalReasonText('goal_worker_idle_timeout').includes('长时间无任何输出'));

  const runIdleCase = async (keepAlive, tools = []) => {
    const enc = new TextEncoder(), dec = new TextDecoder(), mode = 'permission-profile:kith_native';
    let out, buffer = '', stopped = false, seenPrompt = '';
    const readable = new ReadableStream({ start(c) { out = c; } });
    const send = (o) => { if (!stopped) try { out.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch {} };
    const timers = [];
    const writable = new WritableStream({
      write(bytes) {
        buffer += dec.decode(bytes, { stream: true });
        for (let end; (end = buffer.indexOf('\n')) !== -1;) {
          const m = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (m.id === undefined) continue;
          if (m.method === 'initialize') {
            send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === 'session/new') {
            send({
              jsonrpc: '2.0', id: m.id,
              result: {
                sessionId: 's',
                configOptions: [
                  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] },
                  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'test', options: [{ value: 'test', name: 'test' }] },
                ],
              },
            });
          } else if (m.method === 'session/prompt') {
            seenPrompt = m.params.prompt.map((b) => b.text ?? '').join('\n');
            if (keepAlive) {
              // Emit thought/text activity every 50ms for 220ms (> 120ms idleTimeoutMs).
              for (const delay of [50, 100, 150, 200]) {
                timers.push(setTimeout(() => send({
                  jsonrpc: '2.0', method: 'session/update',
                  params: { sessionId: 's', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '.' } } },
                }), delay));
              }
              timers.push(setTimeout(() => {
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'alive-done' } } } });
                send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
              }, 230));
            }
          }
        }
      },
    });
    const provider = new GoalNativeAcpProvider(testPin, 't-idle', () => ({
      open: async () => ({
        readable, writable, exited: new Promise(() => {}), requiredMode: mode, cwd: '/work',
        mcpServers: [], authMethod: '', diagnostic: () => '',
        stop: async () => { if (!stopped) { stopped = true; timers.forEach(clearTimeout); try { out.close(); } catch {} } },
      }),
    }), () => true, undefined, 120);
    try {
      const res = await provider.prompt('do work', tools, { steps: 1, outputTokens: 100, toolCalls: 4 }, new AbortController().signal);
      return { res, seenPrompt };
    } finally {
      timers.forEach(clearTimeout);
      await provider.stop();
    }
  };

  // Active streaming past idleTimeoutMs completes cleanly and receives tool boundary notice.
  const alive = await runIdleCase(true, [{ name: 'browser_read_x', description: 'read', inputSchema: { type: 'object', properties: {} }, invoke: async () => ({}) }]);
  assert.equal(alive.res.stopReason, 'stop');
  assert.equal(alive.res.text, 'alive-done');
  assert.ok(alive.seenPrompt.includes('[Kith Runtime Tool Boundary]'));
  assert.ok(alive.seenPrompt.includes('browser_read_x'));
  assert.ok(alive.seenPrompt.includes('search_web'));
  assert.ok(alive.seenPrompt.includes('budget of at most 4 gateway tool calls'));

  // Silent stalled session aborts with explicit goal_worker_idle_timeout.
  await assert.rejects(
    runIdleCase(false),
    (e) => e instanceof GoalModelOutputError && e.message === 'goal_worker_idle_timeout',
  );
});

test('GoalModelCoordinator.verifyDetailed reports missing capabilities and keeps long observations intact', async () => {
  const missing = new GoalModelCoordinator({
    model: () => assert.fail('verifier model must not be called when required capability receipt is missing'),
    candidates: () => [],
    evidence: () => ({
      criteria: ['c1'],
      requiredCapabilities: ['browser.read', 'browser.screenshot'],
      requiresWrite: false,
      facts: [{ ref: 'read:1', kind: 'read_receipt', capability: 'browser.read', text: 'ok' }],
    }),
  });
  const missingRes = await missing.verifyDetailed({
    claim: { subject: 'task', id: 't1', runId: 'r1', attemptId: 'a1', token: 'tok' },
    run: { id: 'r1', goalId: 'g1', goalRevision: 1, triggerKey: 'k1', definition: { ...recurringGoal, triggerSpec: null } },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(missingRes.evidence, null);
  assert.equal(missingRes.reason, 'acceptance_not_verified: 缺少必需能力回执（browser.screenshot）');

  const marker = 'TAIL_MARKER_9000';
  const longObs = 'x'.repeat(8950) + marker;
  let capturedPrompt = '';
  const longCoord = new GoalModelCoordinator({
    model: () => ({
      pin: testPin,
      stop: async () => ({ confirmed: true, evidence: 'ok' }),
      prompt: async (text) => {
        capturedPrompt = text;
        return {
          text: JSON.stringify({ criteria: [{ index: 0, passed: true, refs: ['obs:1'], reason: 'ok' }] }),
          stopReason: 'stop', modelSteps: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1, durationMs: 1,
        };
      },
    }),
    candidates: () => [],
    evidence: () => ({
      criteria: ['c1'],
      requiredCapabilities: [],
      requiresWrite: false,
      facts: [{ ref: 'obs:1', kind: 'observation', text: longObs }],
    }),
  });
  const okRes = await longCoord.verifyDetailed({
    claim: { subject: 'task', id: 't2', runId: 'r2', attemptId: 'a2', token: 'tok' },
    run: { id: 'r2', goalId: 'g2', goalRevision: 1, triggerKey: 'k2', definition: { ...recurringGoal, triggerSpec: null } },
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(okRes.evidence);
  assert.ok(capturedPrompt.includes(marker), '9000-char worker_observation must not be truncated before verifier');
});
