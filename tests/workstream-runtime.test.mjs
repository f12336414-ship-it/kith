import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import {
  inferWorkstreamMcpTags,
  parseWorkstreamNextAction,
  resolveMonitorCommand,
  stripWorkstreamNextBlock,
} from '../dist/runtime/workstream-protocol.js';
import { WorkstreamRuntime } from '../dist/runtime/workstream-runtime.js';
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
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus);
  const notices = [];
  let rtRef = null;
  const proactive = new ProactiveEngine(store.proactive, mem, { notify: async (t, b, u) => notices.push({ t, b, u }) }, bus, undefined, (w) => rtRef?.onWakeup(w) ?? false);
  const skills = new SkillLoader(ws, parseFrontmatter);
  const workstreams = new WorkstreamService({
    memory: mem,
    artifacts: store.artifacts,
    tasks,
    proactive,
    skills,
    workstreamRepo: store.workstreams,
    eventBus: bus,
  });
  const sandboxCalls = [];
  const sandbox = {
    name: 'mock-wsl-docker',
    async exec(req) {
      sandboxCalls.push(req);
      const match = /"\/work\/tools\/([^"]+)"/.exec(req.command);
      if (!match) return { exitCode: 1, stdout: '', stderr: 'bad command', timedOut: false };
      const scriptPath = path.join(ws, 'tools', match[1]);
      if (!fs.existsSync(scriptPath)) return { exitCode: 1, stdout: '', stderr: 'not found', timedOut: false };
      const stdout = execFileSync(process.execPath, [scriptPath], { cwd: ws, encoding: 'utf8' });
      return { exitCode: 0, stdout, stderr: '', timedOut: false };
    },
  };
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws,
    workstreams,
    tasks,
    proactive,
    proactiveRepo: store.proactive,
    sandbox,
    artifacts: store.artifacts,
    notifier: { notify: async (t, b, u) => notices.push({ t, b, u }) },
    eventBus: bus,
    retryBaseMs: 20,
  });
  rtRef = runtime;
  runtime.start();
  return { bus, store, mem, tasks, proactive, workstreams, runtime, notices, sandboxCalls };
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
  assert.equal(resolveMonitorCommand('../secrets.env'), null);
  assert.equal(resolveMonitorCommand('a;rm -rf /'), null);
  assert.equal(resolveMonitorCommand('tools/csdn/mon.mjs')?.image, 'node:24.13.0-bookworm-slim');
  assert.deepEqual(inferWorkstreamMcpTags({ platforms: ['email', '163', 'qq'] }), []);
  assert.deepEqual(inferWorkstreamMcpTags({ platforms: ['CSDN', 'X'] }), ['browser', 'web']);
});

const wrapNext = (body, nextObj) => `${body}\n\`\`\`kith-next\n${JSON.stringify(nextObj)}\n\`\`\``;

test('WorkstreamRuntime chains continue steps, enforces maxTurnsPerBurst circuit breaker, and wakes on wakeup/login/capability', async () => {
  await withTempWs(async (ws) => {
    const { bus, store, tasks, proactive, workstreams, runtime, notices } = createRuntimeHarness(ws);
    workstreams.createWorkstream({ title: 'CSDN 自动专栏', slug: 'csdn-auto', platforms: ['CSDN'], maxTurnsPerBurst: 2 });

    const first = workstreams.getWorkstream('csdn-auto');
    assert.equal(first?.autonomy, 'full');
    assert.equal(first?.phase, 'ready');

    const t1 = runtime.triggerStep('csdn-auto', { source: 'user', summary: 'Step 1' });
    assert.equal(t1.accepted, true);
    store.tasks.updateStatus(t1.task.id, 'done');
    bus.emit('task.completed', {
      receipt: { taskId: t1.task.id, status: 'done', summary: 's1', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s1', { action: 'continue', nextGoal: 'Step 2' }),
    });

    const runsAfter1 = workstreams.getWorkstream('csdn-auto').recentRuns;
    assert.equal(runsAfter1.length, 2);
    const t2 = runsAfter1[0];
    assert.equal(JSON.parse(t2.payloadJson).burstTurn, 1);

    store.tasks.updateStatus(t2.id, 'done');
    bus.emit('task.completed', {
      receipt: { taskId: t2.id, status: 'done', summary: 's2', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s2', { action: 'continue', nextGoal: 'Step 3' }),
    });
    const afterBurst = workstreams.getWorkstream('csdn-auto');
    assert.equal(afterBurst.phase, 'circuit_open');
    assert.equal(afterBurst.recentRuns.length, 2);

    const t3 = runtime.triggerStep('csdn-auto', { source: 'user', summary: 'Step 3' });
    assert.equal(t3.accepted, true);
    store.tasks.updateStatus(t3.task.id, 'done');
    const wakeAtIso = '2026-12-09T23:30:00.000Z';
    bus.emit('task.completed', {
      receipt: { taskId: t3.task.id, status: 'done', summary: 's3', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s3', { action: 'wait', waitFor: 'time', reason: '夜间定点复检', wakeAtIso }),
    });
    assert.equal(workstreams.getWorkstream('csdn-auto').phase, 'waiting_event');

    await proactive.checkTransitionWindow(new Date('2026-12-09T23:31:00.000Z'));
    assert.equal(workstreams.getWorkstream('csdn-auto').recentRuns.length, 4);

    const t4 = workstreams.getWorkstream('csdn-auto').recentRuns[0];
    store.tasks.updateStatus(t4.id, 'done');
    bus.emit('task.completed', {
      receipt: { taskId: t4.id, status: 'done', summary: 's4', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s4', { action: 'wait', waitFor: 'login:csdn', reason: '需要登录 CSDN' }),
    });
    assert.equal(runtime.hasLoginWaiter('CSDN'), true);
    bus.emit('login.resolved', { id: 'l1', site: 'CSDN', url: 'https://mp.csdn.net/', status: 'completed' });
    assert.equal(workstreams.getWorkstream('csdn-auto').recentRuns.length, 5);

    const t5 = workstreams.getWorkstream('csdn-auto').recentRuns[0];
    store.tasks.updateStatus(t5.id, 'done');
    bus.emit('task.completed', {
      receipt: { taskId: t5.id, status: 'done', summary: 's5', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s5', { action: 'wait', waitFor: 'capability', reason: '等待新技能' }),
    });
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
    const { bus, store, workstreams, runtime, sandboxCalls } = createRuntimeHarness(ws);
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
    assert.equal(sandboxCalls.length, 1);
    assert.equal(sandboxCalls[0].image, 'node:24.13.0-bookworm-slim');
    assert.equal(sandboxCalls[0].allowNetwork, false);
    workstreams.updateWorkstream('mon-work', { monitorNetwork: true });
    assert.equal(await runtime.tickMonitors(170_000), 0);
    assert.equal(sandboxCalls[1].allowNetwork, true);
    assert.deepEqual(
      sandboxCalls[0].readOnlyMounts?.map((m) => m.containerDir),
      ['/work/tools', '/work/artifacts']
    );
    fs.writeFileSync(flagFile, '1', 'utf8');
    assert.equal(await runtime.tickMonitors(240_000), 1);
    assert.equal(await runtime.tickMonitors(310_000), 0);

    const tFail1 = workstreams.getWorkstream('mon-work').recentRuns[0];
    store.tasks.updateStatus(tFail1.id, 'failed');
    bus.emit('task.completed', { receipt: { taskId: tFail1.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(workstreams.getWorkstream('mon-work').recentRuns.length, 2);

    const tFail2 = workstreams.getWorkstream('mon-work').recentRuns[0];
    assert.equal(JSON.parse(tFail2.payloadJson).retryCount, 1);
    store.tasks.updateStatus(tFail2.id, 'failed');
    bus.emit('task.completed', { receipt: { taskId: tFail2.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(workstreams.getWorkstream('mon-work').recentRuns.length, 3);

    const tFail3 = workstreams.getWorkstream('mon-work').recentRuns[0];
    assert.equal(JSON.parse(tFail3.payloadJson).retryCount, 2);
    store.tasks.updateStatus(tFail3.id, 'failed');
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

test('Only scheduler steps affect work state. Busy webhooks, wakeups and monitoring wait for approvals and human checks', async () => {
  await withTempWs(async (ws) => {
    const { runtime, bus, tasks, store, workstreams, proactive, mem } = createRuntimeHarness(ws);
    try {
      mem.writeProject('review', '---\nstatus: active\nautonomy: draft\nmonitor: tools/check.py\n---\n# Example');
      workstreams.syncAllFromMemory();
      const ordinary = tasks.dispatchTask({ project: 'review', kind: 'research', title: 'Collect', payload: {} }).task;
      for (const status of ['waiting_approval', 'needs_human_check']) {
        store.tasks.updateStatus(ordinary.id, status);
        assert.equal(workstreams.listMonitorTargets()[0].isRunning, true);
        assert.equal(runtime.ingestEvent('review', { eventId: 'pending', summary: 'upload' }).reason, 'already_running');
        assert.equal(runtime.onWakeup({ topicKey: 'ws:review', note: 'resume', wakeAtIso: new Date().toISOString() }), 'defer');
      }
      store.tasks.updateStatus(ordinary.id, 'done');
      const step = (task, action) => bus.emit('task.completed', {
        receipt: { taskId: task.id, scopeId: 'ws:review', summary: 'ok', status: 'done', finishedAt: new Date().toISOString() },
        rawOutput: '```kith-next\n' + JSON.stringify(action) + '\n```',
      });
      step(ordinary, { action: 'done', summary: 'not authorized' });
      assert.equal(workstreams.getWorkstream('review').status, 'active');
      const event = runtime.ingestEvent('review', { eventId: 'pending', summary: 'upload' });
      assert.ok(event.accepted);
      assert.equal(JSON.parse(event.task.payloadJson).autonomy, 'draft');
      assert.ok(runtime.ingestEvent('review', { eventId: 'pending', summary: 'upload' }).deduplicated);
      const notifications = [];
      bus.on('proactive.notify', notice => notifications.push(notice));
      store.tasks.updateStatus(event.task.id, 'done');
      step(event.task, { action: 'ask_user', reason: 'approve?' });
      const [notice] = notifications;
      assert.ok(notice?.id);
      proactive.recordFeedback(notice.topicKey, 'acked', notice.id);
      assert.equal(proactive.listState().items.find(item => item.id === notice.id)?.status, 'acked');
    } finally {
      runtime.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    }
  });
});

test('Duplicate slugs are rejected and long or non-ASCII identifiers always resolve to a dedicated work context', async () => {
  await withTempWs(async (ws) => {
    const { runtime, store, workstreams, proactive } = createRuntimeHarness(ws);
    try {
      for (const slug of ['_leading', '财务复盘', 'x'.repeat(180), 'simple']) {
        const original = workstreams.createWorkstream({ title: 'Example ' + slug, slug });
        assert.match(original.slug, /^[a-z0-9][a-z0-9._-]{0,63}$/);
        assert.throws(() => workstreams.createWorkstream({ title: 'New title', slug }), /已存在/);
        assert.equal(workstreams.getWorkstream(original.slug).title, original.title);
      }
    } finally {
      runtime.dispose();
      workstreams.dispose();
      proactive.dispose();
      store.close();
    }
  });
});
