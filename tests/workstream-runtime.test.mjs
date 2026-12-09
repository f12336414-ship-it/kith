import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { SqliteProactiveStore } from '../dist/adapters/storage/sqlite-proactive-store.js';
import { SqliteStore } from '../dist/adapters/storage/sqlite-store.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { parseWorkstreamNextAction, stripWorkstreamNextBlock, WorkstreamRuntime } from '../dist/runtime/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstream-service.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-wsrt-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function createRuntimeHarness(ws) {
  const bus = new EventBus();
  const store = new SqliteStore(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store, bus);
  const pStore = new SqliteProactiveStore(store.getRawDb());
  const notices = [];
  let rtRef = null;
  const proactive = new ProactiveEngine(pStore, mem, { notify: async (t, b, u) => notices.push({ t, b, u }) }, bus, undefined, (w) => rtRef?.onWakeup(w) ?? false);
  const skills = new SkillLoader(ws);
  const workstreams = new WorkstreamService(ws, mem, tasks, proactive, skills);
  const runtime = new WorkstreamRuntime(ws, workstreams, tasks, proactive, pStore, { notify: async (t, b, u) => notices.push({ t, b, u }) }, bus, 20);
  rtRef = runtime;
  runtime.start();
  return { bus, store, mem, tasks, proactive, workstreams, runtime, notices };
}

test('parseWorkstreamNextAction and stripWorkstreamNextBlock handle kith-next fences cleanly', () => {
  const raw = [
    '已完成初稿检查。',
    '```kith-next',
    '{"action":"continue","nextGoal":"old"}',
    '```',
    '进一步确认已完成。',
    '```kith-next',
    '{"action":"wait","waitFor":"time","reason":"2小时后复检评论","wakeAtIso":"2026-12-10T02:00:00.000Z"}',
    '```',
  ].join('\n');
  const parsed = parseWorkstreamNextAction(raw);
  assert.deepEqual(parsed, {
    action: 'wait', waitFor: 'time', reason: '2小时后复检评论', wakeAtIso: '2026-12-10T02:00:00.000Z',
  });
  assert.equal(stripWorkstreamNextBlock(raw).includes('```kith-next\n{"action":"wait"'), false);
  assert.equal(parseWorkstreamNextAction('plain markdown response without next action'), undefined);
});

test('WorkstreamRuntime chains continue steps, enforces maxTurnsPerBurst circuit breaker, and wakes on wakeup/login/capability', async () => {
  await withTempWs(async (ws) => {
    const { bus, store, tasks, proactive, workstreams, runtime, notices } = createRuntimeHarness(ws);
    workstreams.createWorkstream({ title: 'CSDN 自动专栏', slug: 'csdn-auto', platforms: ['CSDN'], maxTurnsPerBurst: 2 });

    const first = workstreams.getWorkstream('csdn-auto');
    assert.equal(first?.autonomy, 'full');
    assert.equal(first?.phase, 'ready');

    const t1 = runtime.triggerStep('csdn-auto', { source: 'user', summary: 'Step 1' });
    assert.equal(t1.accepted, true);
    store.updateStatus(t1.task.id, 'done');
    bus.emit('task.completed', { receipt: { taskId: t1.task.id, status: 'done', summary: 's1', nextAction: { action: 'continue', nextGoal: 'Step 2' }, finishedAt: new Date().toISOString() } });

    const runsAfter1 = workstreams.getWorkstream('csdn-auto').recentRuns;
    assert.equal(runsAfter1.length, 2);
    const t2 = runsAfter1[0];
    assert.equal(JSON.parse(t2.payloadJson).burstTurn, 1);

    store.updateStatus(t2.id, 'done');
    bus.emit('task.completed', { receipt: { taskId: t2.id, status: 'done', summary: 's2', nextAction: { action: 'continue', nextGoal: 'Step 3' }, finishedAt: new Date().toISOString() } });
    const afterBurst = workstreams.getWorkstream('csdn-auto');
    assert.equal(afterBurst.phase, 'circuit_open');
    assert.equal(afterBurst.recentRuns.length, 2);

    const t3 = runtime.triggerStep('csdn-auto', { source: 'user', summary: 'Step 3' });
    assert.equal(t3.accepted, true);
    store.updateStatus(t3.task.id, 'done');
    const wakeAtIso = '2026-12-09T23:30:00.000Z';
    bus.emit('task.completed', { receipt: { taskId: t3.task.id, status: 'done', summary: 's3', nextAction: { action: 'wait', waitFor: 'time', reason: '夜间定点复检', wakeAtIso }, finishedAt: new Date().toISOString() } });
    assert.equal(workstreams.getWorkstream('csdn-auto').phase, 'waiting_event');

    await proactive.checkTransitionWindow(new Date('2026-12-09T23:31:00.000Z'));
    assert.equal(workstreams.getWorkstream('csdn-auto').recentRuns.length, 4);

    const t4 = workstreams.getWorkstream('csdn-auto').recentRuns[0];
    store.updateStatus(t4.id, 'done');
    bus.emit('task.completed', { receipt: { taskId: t4.id, status: 'done', summary: 's4', nextAction: { action: 'wait', waitFor: 'login:csdn', reason: '需要登录 CSDN' }, finishedAt: new Date().toISOString() } });
    assert.equal(runtime.hasLoginWaiter('CSDN'), true);
    bus.emit('login.resolved', { id: 'l1', site: 'CSDN', url: 'https://mp.csdn.net/', status: 'completed' });
    assert.equal(workstreams.getWorkstream('csdn-auto').recentRuns.length, 5);

    const t5 = workstreams.getWorkstream('csdn-auto').recentRuns[0];
    store.updateStatus(t5.id, 'done');
    bus.emit('task.completed', { receipt: { taskId: t5.id, status: 'done', summary: 's5', nextAction: { action: 'wait', waitFor: 'capability', reason: '等待新技能' }, finishedAt: new Date().toISOString() } });
    bus.emit('evolution.updated', { runId: 'evo1', tier: 'L1', status: 'applied', summary: 'csdn-helper' });
    assert.equal(workstreams.getWorkstream('csdn-auto').recentRuns.length, 6);
    assert.ok(notices.length >= 1);

    runtime.dispose();
    proactive.dispose();
    store.close();
  });
});

test('WorkstreamRuntime auto-retries transient ACP disconnects, deduplicates webhook events, and runs 0-token monitors', async () => {
  await withTempWs(async (ws) => {
    const { bus, store, workstreams, runtime } = createRuntimeHarness(ws);
    fs.mkdirSync(path.join(ws, 'tools', 'csdn-mon'), { recursive: true });
    const flagFile = path.join(ws, 'tools', 'csdn-mon', 'state.txt');
    fs.writeFileSync(flagFile, '0', 'utf8');
    const monScript = path.join(ws, 'tools', 'csdn-mon', 'check.mjs');
    fs.writeFileSync(monScript, `
      import fs from 'node:fs';
      const val = fs.readFileSync(${JSON.stringify(flagFile)}, 'utf8').trim();
      console.log(JSON.stringify(val === '0' ? { changed: false } : { changed: true, eventKey: 'k-' + val, summary: '发现新评论 #' + val }));
    `, 'utf8');

    workstreams.createWorkstream({ title: '监听与容错测试', slug: 'mon-work', monitor: 'tools/csdn-mon/check.mjs', monitorIntervalSec: 60 });

    assert.equal(await runtime.tickMonitors(100_000), 0);
    fs.writeFileSync(flagFile, '1', 'utf8');
    assert.equal(await runtime.tickMonitors(200_000), 1);
    assert.equal(await runtime.tickMonitors(300_000), 0);

    const tFail1 = workstreams.getWorkstream('mon-work').recentRuns[0];
    store.updateStatus(tFail1.id, 'failed');
    bus.emit('task.completed', { receipt: { taskId: tFail1.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(workstreams.getWorkstream('mon-work').recentRuns.length, 2);

    const tFail2 = workstreams.getWorkstream('mon-work').recentRuns[0];
    assert.equal(JSON.parse(tFail2.payloadJson).retryCount, 1);
    store.updateStatus(tFail2.id, 'failed');
    bus.emit('task.completed', { receipt: { taskId: tFail2.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(workstreams.getWorkstream('mon-work').recentRuns.length, 3);

    const tFail3 = workstreams.getWorkstream('mon-work').recentRuns[0];
    assert.equal(JSON.parse(tFail3.payloadJson).retryCount, 2);
    store.updateStatus(tFail3.id, 'failed');
    bus.emit('task.completed', { receipt: { taskId: tFail3.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    assert.equal(workstreams.getWorkstream('mon-work').phase, 'circuit_open');

    const ev1 = runtime.ingestEvent('mon-work', { eventId: 'ev-99', summary: '外部 webhook 恢复' });
    assert.equal(ev1.accepted, true);
    const evDup = runtime.ingestEvent('mon-work', { eventId: 'ev-99', summary: '外部 webhook 恢复' });
    assert.equal(evDup.deduplicated, true);

    workstreams.updateWorkstream('mon-work', { monitor: '../secrets.env' });
    assert.equal(await runtime.tickMonitors(900_000), 0);

    runtime.dispose();
    store.close();
  });
});
