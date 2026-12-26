import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_APPROVALS } from '../dist/contracts/permissions.js';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { resolveMemoryServiceDist } from './helpers/memory-service-root.mjs';
import { until } from './wait-for.mjs';

const { startMemoryDaemon } = await import(resolveMemoryServiceDist('daemon.js'));

const options = ['allow_once', 'reject_once'].map((kind) => ({ kind, name: kind, optionId: kind }));
const tool = (toolName, rawInput = {}) => ({ toolName, rawInput, title: toolName, kind: 'other', options });

test('Pre-action memory constraints outrank allowAll and fullWorkstream end-to-end', async (t) => {
  const memDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-m1-mem-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-m1-ws-'));
  const daemon = await startMemoryDaemon({ dataDir: memDir, port: 0, registerSignalHandlers: false });
  const store = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir);
  const bus = new EventBus();
  const tasks = new TaskStoreService(store.tasks, bus);
  const syncToken = daemon.authStore.issueToken({ ownerId: 'owner_default', role: 'sync-writer', sourceId: 'kith_local', label: 'sync' }).token;
  const client = new MemoryHttpClient({
    baseUrl: daemon.url,
    secrets: { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? syncToken : undefined) },
  });
  const guard = new MemoryConstraintGuard({
    fetchActive: () => client.listActiveConstraints({ role: 'sync' }),
  });
  const syncWorker = new MemorySyncWorker({
    outbox: store.outbox,
    client,
    artifacts: store.artifacts,
    sourceId: 'kith_local',
    onConstraintsSynced: (list, seq) => guard.update(list, seq),
  });
  const allowAllPolicy = { ...DEFAULT_APPROVALS, allowAll: true };
  const gate = new TaskApprovalGate(
    store.tasks,
    store.approvals,
    new ResourceLockManager(store.locks),
    { notify: async () => {} },
    bus,
    wsDir,
    undefined,
    {
      getPolicy: () => allowAllPolicy,
      journal: store.journal,
      checkMemoryConstraint: (i) => guard.checkAction(i),
      refreshMemoryConstraints: () => guard.refresh(),
    }
  );
  t.after(async () => {
    gate.dispose();
    store.close();
    await daemon.stop();
    fs.rmSync(memDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  const makeTask = (slug) => {
    const task = tasks.dispatchTask({ kind: 'workstream-step', project: slug, title: `run-${slug}`, payload: { autonomy: 'full' } }).task;
    store.tasks.claim(task);
    return task;
  };
  const csdnTask = makeTask('csdn-ops');
  const xTask = makeTask('x-ops');
  const activeMap = new Map([
    [csdnTask.id, { task: csdnTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} }],
    [xTask.id, { task: xTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} }],
  ]);
  gate.bindActiveTaskLookup((id) => activeMap.get(id));

  const append = (id, body, workId = 'main') => client.syncEvents({
    sourceId: 'kith_local',
    events: [{ sourceEventId: id, kind: 'chat.user', actor: 'user', body, occurredAt: new Date().toISOString(), context: { workId } }],
  });

  // 1. "以后 CSDN 不要自动发布" -> CSDN publish forced to ask (and scope grant rejected!), X unaffected.
  await append('c:1', '以后 CSDN 不要自动发布');
  await syncWorker.syncActiveConstraintsOnce();
  const csdnReserve = tool('kith_action_reserve', { platform: 'csdn', account: 'm0_test', actionType: 'publish', content: 'hi' });
  const xReserve = tool('kith_action_reserve', { platform: 'x', account: '@me', actionType: 'publish', content: 'hi' });
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'allow_once');

  const csdnPrompt = gate.requestPermission(csdnTask, [], csdnReserve, [], () => {});
  await until(() => gate.listPending().length === 1);
  const appr = gate.listPending()[0];
  assert.equal(appr.explanation.source, '长期记忆约束');
  assert.equal(appr.explanation.reusable, false, 'constraint prompt must not allow reusable scope grant');
  assert.throws(() => gate.resolve(appr.id, 'approved', undefined, 'scope'), /扩大授权/);
  gate.resolve(appr.id, 'approved', undefined, 'once');
  assert.equal((await csdnPrompt).optionId, 'allow_once');

  // 2. "严禁在 X 发帖" -> X publish hard-denied even under allowAll: true & fullWorkstream: true.
  await append('c:2', '严禁在 X 发帖');
  await guard.refresh();
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'reject_once');

  // 3. "除了 CSDN，其他平台不要自动发布" -> CSDN allowed, X stays hard-denied (older scoped forbid outranks global require_approval), Juejin requires approval!
  await append('c:3', '除了 CSDN，其他平台不要自动发布');
  assert.equal((await gate.requestPermission(csdnTask, [], csdnReserve, [], () => {})).optionId, 'allow_once');
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'reject_once');
  const juejinTask = makeTask('juejin-ops');
  activeMap.set(juejinTask.id, { task: juejinTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} });
  const juejinReserve = tool('kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'publish', content: 'hi' });
  const juejinAfterExcl = gate.requestPermission(juejinTask, [], juejinReserve, [], () => {});
  await until(() => gate.listPending().length === 1);
  gate.resolve(gate.listPending()[0].id, 'denied');
  assert.equal((await juejinAfterExcl).optionId, 'reject_once');

  // 4. Newer "以后 X 可以自动发布" immediately lifts the ban.
  await append('c:4', '以后 X 可以自动发布');
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'allow_once');

  // 5. "禁止发送邮件" hard-denies kith_send_email even under allowAll: true.
  await append('c:5', '禁止发送邮件');
  const mailReq = tool('kith_send_email', { to: 'a@example.com', subject: 'hi', body: 'hi' });
  assert.equal((await gate.requestPermission(csdnTask, [], mailReq, [], () => {})).optionId, 'reject_once');
});
