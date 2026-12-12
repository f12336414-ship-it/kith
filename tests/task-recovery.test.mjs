import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { canonicalPath } from '../dist/adapters/storage/canonical-path.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { TaskLaneManager } from '../dist/runtime/task-lane.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { ResourceLockManager } from '../dist/runtime/resource-lock.js';
import { classifyDangerousPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permission-policy.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';

const reply = (text, stopReason = 'end_turn') => ({ text, stopReason, toolCalls: 0, durationMs: 1 });
async function until(condition, message) {
  const deadline = Date.now() + 4000;
  while (!condition() && Date.now() < deadline) await delay(10);
  assert.ok(condition(), message);
}

function managerFor(t, prompt, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-lane-'));
  const ws = path.join(root, 'workspace');
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const locks = new ResourceLockManager(store.locks, options.ttl ?? 5000);
  const bus = new EventBus();
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  const calls = [];
  const sandboxCalls = [];
  const manager = new TaskLaneManager({
    workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks,
    canonicalizePath: canonicalPath,
    engine: { name: 'model-provider:demo', async createSession(request) {
      calls.push(request.taskId);
      return {
        sessionId: request.taskId, prompt: (text, cb) => prompt(request, text, cb),
        cancel: async () => {}, close: options.close ?? (async () => {}),
      };
    } },
    sandbox: { name: 'fake', exec: async (req) => {
      sandboxCalls.push(req);
      return { stdout: 'OK', stderr: '', timedOut: false, exitCode: 0 };
    } },
    capabilityServer: { getMcpServerConfig: () => ({}) },
    externalMcps: { getServersForLane: () => [] }, skills: { readSkill: () => null },
    memory: { upsertLesson() {}, listLessons: () => [] }, billing: { record() {} },
    maintenance: { ...store.maintenance, ...options.maintenance }, notifier: { notify: async () => {} }, eventBus: bus,
  });
  t.after(async () => {
    await manager.dispose();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  });
  const dispatch = (title, payload = {}, extra = {}) => tasks.dispatchTask({
    kind: 'ops', title, queueProfile: 'heavy', resourceKeys: ['exclusive'], payload, ...extra,
  }).task;
  return { manager, tasks, store, bus, calls, dispatch, sandboxCalls, root, ws };
}

test('Emergency stop cancels the backlog before the active task frees its slot', async (t) => {
  const { manager, store, calls, dispatch } = managerFor(t, async () => new Promise(() => {}));
  const one = dispatch('first');
  const two = dispatch('second');
  await until(() => calls.length === 1);
  assert.equal(await manager.emergencyStopAll(), 2);
  assert.deepEqual(calls, [one.id]);
  assert.equal(store.tasks.getById(two.id).status, 'cancelled');
  assert.deepEqual(store.locks.listActive(), []);
  assert.deepEqual(store.tasks.listPendingDeliveries(), []);
});

test('A worker never reports success after cancellation, truncated output, repeated blank replies or a budget stop beyond 120 updates', async (t) => {
  let blanks = 0;
  const { store, dispatch } = managerFor(t, async (_opts, txt, cb) => {
    if (txt.includes('truncated')) return reply('partial', 'max_tokens');
    if (txt.includes('cancelled')) return reply('partial', 'cancelled');
    if (txt.includes('budget-test')) {
      for (let i = 0; i < 125; i++) cb.onToolUpdate('same', 'read', 'running');
      for (let i = 1; i <= 9; i++) cb.onToolUpdate('different-' + i, 'read', 'running');
      return reply('late success');
    }
    blanks++;
    return reply('');
  });
  for (const title of ['truncated', 'cancelled', 'blank', 'budget-test']) {
    const task = dispatch(title, { maxToolSteps: 10 });
    await until(() => store.tasks.getById(task.id).receipt, title);
    const receipt = store.tasks.getById(task.id).receipt;
    assert.equal(receipt.status, 'failed', title);
    if (title === 'budget-test') assert.match(receipt.summary, /budget/);
  }
  assert.equal(blanks, 2);
});

test('Expired startup leases trigger the scheduler, live leases renew, and a failed trace cannot stall the next task', async (t) => {
  const release = Promise.withResolvers();
  const { store, calls, dispatch, manager } = managerFor(t, async (_opts, txt) => {
    if (txt.includes('holder')) await release.promise;
    return reply('ok');
  }, {
    ttl: 120,
    maintenance: { offloadArtifact() { throw new Error('simulated trace write failure'); } },
  });
  store.locks.acquireBatch('previous-process', ['exclusive'], 120);
  const holder = dispatch('holder');
  manager.kick();
  assert.equal(calls.length, 0);
  await until(() => calls.length === 1, 'queued task not started after stale lock expired');
  await delay(350);
  assert.equal(store.locks.acquireBatch('other', ['exclusive'], 1000).acquired, false);
  const follower = dispatch('follower');
  release.resolve();
  await until(() => store.tasks.getById(follower.id).status === 'done');
  assert.deepEqual(calls, [holder.id, follower.id]);
  assert.equal(store.locks.listActive().length, 0);
});

test('An approved sandbox run is marked before execution. System probes cannot run on denial or become chat replies', async (t) => {
  const { manager, store, ws, sandboxCalls, dispatch } = managerFor(t, async () => reply('wrong worker'));
  const task = dispatch('sandbox request', { sandboxCommand: 'echo hi' });
  assert.equal(task.sideEffect, true);
  const approval = () => store.approvals.listPending()[0];
  await until(approval);
  assert.equal(sandboxCalls.length, 0);
  await manager.resolveApproval(approval().id, 'approved');
  await until(() => store.tasks.getById(task.id).receipt);
  assert.equal(store.tasks.getById(task.id).effectStarted, true);
  assert.equal(sandboxCalls.length, 1);
  const probe = manager.runSystemSandbox({ workDir: ws, command: 'echo doctor' }, 'doctor');
  await until(approval);
  const denied = assert.rejects(probe, /denied/i);
  await manager.resolveApproval(approval().id, 'denied');
  await denied;
  assert.equal(sandboxCalls.length, 1);
  assert.deepEqual(store.tasks.listPendingDeliveries().map(row => row.receipt.taskId), [task.id]);
});

test('Email approval is bound to one task and exact content, and cannot be consumed twice', async (t) => {
  let actualSends = 0;
  const { store, manager, dispatch, ws } = managerFor(t, async (opts) => {
    const gate = manager.getApprovalGate();
    const handlers = createInternalToolHandlers({
      workspaceDir: ws, authorizeToolCall: (id, name, input) => gate.authorizeToolCall(id, name, input),
      email: { sendEmail: async () => { actualSends++; return {}; } },
    });
    const input = { to: ['test@example.invalid'], subject: 'approved', text: 'first draft' };
    const ctx = { lane: 'task', taskId: opts.taskId };
    const decision = await opts.onPermission({ sessionId: 's', toolName: 'kith_send_email', kind: 'other', title: 'send',
      rawInput: input, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] });
    assert.equal(decision.optionId, 'yes');
    await assert.rejects(handlers.emailSend({ ...input, text: 'different draft' }, ctx), /denied/);
    await handlers.emailSend(input, ctx);
    await assert.rejects(handlers.emailSend(input, ctx), /denied/);
    return reply('ok');
  });
  const task = dispatch('send');
  for (const decision of ['approved','denied','denied']) {
    await until(() => store.approvals.listPending().length, 'missing approval ' + decision);
    await manager.resolveApproval(store.approvals.listPending()[0].id, decision);
  }
  await until(() => store.tasks.getById(task.id).receipt);
  assert.equal(store.tasks.getById(task.id).receipt.status, 'done');
  assert.equal(actualSends, 1);
  assert.equal(store.tasks.getById(task.id).effectStarted, true);
});

test('Artifact and task path checks reject real filesystem aliases outside the workspace', (t) => {
  const { root, store, ws } = managerFor(t, async () => reply('unused'));
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sample.txt'), 'fixture');
  const sample = store.artifacts.offloadArtifact('test', 'name.txt', 'a');
  const link = path.join(path.dirname(path.join(ws, sample)), 'linked.txt');
  fs.linkSync(path.join(outside, 'sample.txt'), link);
  assert.equal(store.artifacts.readArtifact(path.relative(ws, link)), null);
  assert.throws(() => store.artifacts.offloadArtifact('test', 'linked.txt', 'changed'), /Unsafe artifact/);
  assert.equal(fs.readFileSync(path.join(outside, 'sample.txt'), 'utf8'), 'fixture');
  const junction = path.join(ws, 'artifacts', 'alias');
  fs.mkdirSync(path.dirname(junction), { recursive: true });
  fs.symlinkSync(outside, junction, 'junction');
  assert.equal(store.artifacts.readArtifactBinary('artifacts/alias/sample.txt'), null);
  assert.equal(store.maintenance.readArtifact('artifacts/alias/sample.txt'), null);
  const req = { sessionId: 's', rawInput: { path: path.join(junction, 'child', 'new.txt') }, options: [] };
  assert.ok(classifyDangerousPermission({ ...req, title: 'write', kind: 'edit', toolName: 'edit_file' }, undefined, [ws], ws, ws, canonicalPath));
  assert.equal(isL0ChatPermissionAllowed({ ...req, title: 'read', kind: 'read', toolName: 'read_file' }, undefined, undefined, [ws], ws, canonicalPath), false);
});

test('MCP and HTTP cancellation wait for cleanup and self-cancellation never joins itself', async t => {
  for (const origin of ['mcp', 'http', 'self']) {
    const started = Promise.withResolvers();
    const close = Promise.withResolvers();
    const { manager, tasks, dispatch, store } = managerFor(t, async () => {
      started.resolve();
      return new Promise(() => {});
    }, { close: () => close.promise });
    const handlers = createInternalToolHandlers({ tasks, cancelTask: (id, caller) => manager.cancelTask(id, caller) });
    const item = dispatch('cancel ' + origin);
    await started.promise;
    const response = origin === 'http' ? manager.cancelTask(item.id)
      : handlers.cancelTask(item.id, origin === 'self' ? { taskId: item.id } : undefined);
    try {
      const first = await Promise.race([response, delay(50, 'waiting')]);
      if (origin === 'self') assert.equal(first.cleanupPending, true);
      else assert.equal(first, 'waiting');
      assert.equal(store.locks.listActive().length, 1);
    } finally { close.resolve(); }
    assert.equal((await response).cancelled, true);
    if (origin === 'self') await until(() => !store.locks.listActive().length);
    assert.equal(store.locks.listActive().length, 0);
    assert.equal((await handlers.cancelTask(item.id)).cancelled, false);
  }
});

test('Sandbox tasks use the configured timeout by default and need no model, skills or chat service', async () => {
  const { executeSandboxTask } = await import('../dist/runtime/task-executors.js');
  const requests = [];
  const approvals = [];
  const deps = {
    workspaceDir: process.cwd(), taskRepo: { updateCheckpoint() {} }, billing: { record() {} },
    maintenance: { offloadArtifact: () => assert.fail('unexpected artifact') }, eventBus: new EventBus(),
    gate: { authorizeToolCall: async (id, tool, request) => {
      assert.equal(tool, 'kith_sandbox_exec');
      approvals.push(request);
      return { approved: true };
    } },
    sandbox: { name: 'local', exec: async request => {
      requests.push(request);
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    } },
  };
  for (const timeoutMs of [undefined, 14500]) {
    const attempt = { task: { id: 'fake', title: 'Sandbox', kind: 'test' }, controller: new AbortController(), traceEvents: [] };
    const outcome = await executeSandboxTask(deps, attempt, { sandboxCommand: 'echo ok', timeoutMs });
    assert.equal(outcome.ok, true);
    assert.equal(approvals.at(-1).timeoutMs, timeoutMs);
    assert.equal(requests.at(-1).timeoutMs, timeoutMs);
  }
  assert.equal(requests.length, 2);
});
