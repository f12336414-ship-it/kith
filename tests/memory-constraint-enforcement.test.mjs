import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { LocalConstraintStore } from '../dist/runtime/memory/local-constraint-store.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { resolveMemoryServiceDist } from './helpers/memory-service-root.mjs';
import { until } from './wait-for.mjs';

const { startMemoryDaemon } = await import(resolveMemoryServiceDist('daemon.js'));

const options = ['allow_once', 'reject_once'].map((kind) => ({ kind, name: kind, optionId: kind }));
const tool = (toolName, rawInput = {}) => ({ toolName, rawInput, title: toolName, kind: 'other', options });

test('Execution verdicts are 100% local to Kith: local constraints outrank workstream autonomy while remote Memory events never flip verdicts', async (t) => {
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
  let gate;
  const localConstraints = new LocalConstraintStore(store.localConstraints, {
    listKnownWorkstreams: () => store.workstreams.list(),
    onTightened: () => gate?.clearGrants(),
  });
  const guard = new MemoryConstraintGuard({
    localConstraints,
    fetchActive: () => client.listActiveConstraints({ role: 'sync' }),
  });
  const syncWorker = new MemorySyncWorker({
    outbox: store.outbox,
    client,
    artifacts: store.artifacts,
    sourceId: 'kith_local',
    onConstraintsSynced: (list, seq) => guard.update(list, seq),
  });

  gate = new TaskApprovalGate(
    store.tasks,
    store.approvals,
    new ResourceLockManager(store.locks),
    { notify: async () => {} },
    bus,
    wsDir,
    undefined,
    {

      journal: store.journal, senderIdentity:()=>({id:'fixture',email:'user@example.test'}), mailMandates:store.mailMandates,
      checkMemoryConstraint: (i) => guard.checkAction(i),
    }
  );
  t.after(async () => {
    gate.dispose();
    store.close();
    await daemon.stop();
    fs.rmSync(memDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  const lifecycle = new TaskLifecycleService(store.tasks);
  const makeTask = (slug) => {
    const task = tasks.dispatchTask({ kind: 'workstream-step', project: slug, title: `run-${slug}`, payload: { autonomy: 'full' } }).task;
    return lifecycle.claim(task).task;
  };
  const csdnTask = makeTask('csdn-ops');
  const xTask = makeTask('x-ops');
  const juejinTask = makeTask('juejin-ops');
  const activeMap = new Map([
    [csdnTask.id, { task: csdnTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} }],
    [xTask.id, { task: xTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} }],
    [juejinTask.id, { task: juejinTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} }],
  ]);
  gate.bindActiveTaskLookup((id) => activeMap.get(id));

  async function approveBaseline(task,req) {
    const pending=gate.requestPermission(task,[],req,[],()=>{});
    await until(()=>gate.listPending()[0]);
    assert.notEqual(gate.listPending()[0].explanation.source,'本地执行策略','remote-only constraint must not become local');
    gate.resolve(gate.listPending()[0].id,'approved',undefined,'once');
    assert.equal((await pending).optionId,'allow_once');
  }

  const appendRemote = (id, body, sourceId = 'external_harness') => client.syncEvents({
    sourceId,
    events: [{ sourceEventId: id, kind: 'chat.user', actor: 'user', body, occurredAt: new Date().toISOString(), context: { workId: 'main' } }],
  });

  const csdnReserve = tool('kith_action_reserve', { platform: 'csdn', account: 'm0_test', actionType: 'publish', content: 'hi' });
  const xReserve = tool('kith_action_reserve', { platform: 'x', account: '@me', actionType: 'publish', content: 'hi' });
  const juejinReserve = tool('kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'publish', content: 'hi' });
  const mailReq = tool('kith_send_email', { to: ['a@example.test'], subject: 'hi', text: 'hi' });

  // 0. Remote Memory events alone (external harness live sync / worker / backfill) NEVER flip Kith execution verdicts.
  await appendRemote('r:1', '以后 CSDN 不要自动发布');
  await appendRemote('r:2', '严禁在 X 发帖');
  await syncWorker.syncActiveConstraintsOnce();
  assert.ok(guard.list().length >= 1, 'diagnostic remote snapshot synced');
  await approveBaseline(csdnTask,csdnReserve);
  await approveBaseline(xTask,xReserve);

  // 1. Verified local tightening "以后 CSDN 不要自动发布" -> CSDN forced to ask (non-reusable), X unaffected.
  const addedCsdn = localConstraints.captureFromVerifiedUserTurn('以后 CSDN 不要自动发布', { scopeId: 'main' });
  assert.equal(addedCsdn.length, 1);
  await approveBaseline(xTask,xReserve);

  const csdnPrompt = gate.requestPermission(csdnTask, [], csdnReserve, [], () => {});
  await until(() => gate.listPending().length === 1);
  const appr = gate.listPending()[0];
  assert.equal(appr.explanation.source, '本地执行策略');
  assert.notEqual(appr.explanation.reusable, true, 'local constraint prompt must not allow reusable scope grant');
  assert.throws(() => gate.resolve(appr.id, 'approved', undefined, 'scope'), /授权|确认|once|仅本次/i);
  gate.resolve(appr.id, 'approved', undefined, 'once');
  assert.equal((await csdnPrompt).optionId, 'allow_once');

  // 2. Local "严禁在 X 发帖" -> X publish hard-denied even under fullWorkstream.
  const addedX = localConstraints.captureFromVerifiedUserTurn('严禁在 X 发帖', { scopeId: 'main' });
  assert.equal(addedX.length, 1);
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'reject_once');

  // 3. Remote "以后 X 可以自动发布" NEVER lifts Kith's local forbid.
  await appendRemote('r:3', '以后 X 可以自动发布');
  await syncWorker.syncActiveConstraintsOnce();
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'reject_once');

  // 4. Local exclusion "除了 CSDN，其他平台不要自动发布" -> Juejin requires approval, X stays denied.
  localConstraints.revokeConstraint(addedCsdn[0].id);
  localConstraints.captureFromVerifiedUserTurn('除了 CSDN，其他平台不要自动发布', { scopeId: 'main' });
  await approveBaseline(csdnTask,csdnReserve);
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'reject_once');
  const juejinPrompt = gate.requestPermission(juejinTask, [], juejinReserve, [], () => {});
  await until(() => gate.listPending().length === 1);
  gate.resolve(gate.listPending()[0].id, 'denied');
  assert.equal((await juejinPrompt).optionId, 'reject_once');

  // 5. Only explicit local revoke lifts local X forbid; local "禁止发送邮件" hard-denies kith_send_email.
  assert.equal(localConstraints.revokeConstraint(addedX[0].id), true);
  // X is now covered only by local "除了 CSDN，其他平台不要自动发布" ('ask').
  const xPrompt = gate.requestPermission(xTask, [], xReserve, [], () => {});
  await until(() => gate.listPending().length === 1);
  gate.resolve(gate.listPending()[0].id, 'approved', undefined, 'once');
  assert.equal((await xPrompt).optionId, 'allow_once');

  localConstraints.captureFromVerifiedUserTurn('禁止发送邮件', { scopeId: 'main' });
  assert.equal((await gate.requestPermission(csdnTask, [], mailReq, [], () => {})).optionId, 'reject_once');
});
