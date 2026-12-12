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
import { setTimeout as delay } from 'node:timers/promises';
import { SignalWatcher } from '../dist/adapters/signals/signal-watcher.js';
import { TaskCompletionCoordinator } from '../dist/runtime/task-completion-coordinator.js';
import { ChatLane } from '../dist/runtime/chat-lane.js';
import { TaskLaneManager } from '../dist/runtime/task-lane.js';
import { ResourceLockManager } from '../dist/runtime/resource-lock.js';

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
    schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox,
    notifier: { notify: async (t, b, u) => notices.push({ t, b, u }) },
    eventBus: bus,
    retryBaseMs: 20,
  });
  rtRef = runtime;
  runtime.start();
  const coordinator = new TaskCompletionCoordinator({
    eventBus: bus, outbox: store.tasks,
    readArtifact: file => store.maintenance.readArtifact(file),
    deliverWorkerReceipt: (task, receipt, raw) => runtime.onTaskCompleted(task, receipt, raw),
    sendSystemFollowup: async () => ({ reply: 'ok' }),
    deliverFallback: () => {},
  });
  coordinator.start();
  return { bus, store, mem, tasks, proactive, workstreams, runtime, coordinator, notices, sandboxCalls };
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
      await Promise.resolve();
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

test('Webhook recovery remains tied to the tripped step across unrelated tasks and restart', async () => {
  await withTempWs(async ws => {
    const { runtime, workstreams, tasks, store, bus } = createRuntimeHarness(ws);
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha' });
      const run = runtime.triggerStep('alpha', { source: 'user', summary: 'publish' }).task;
      store.tasks.markSideEffect(run.id);
      const receipt = { taskId: run.id, status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
      store.tasks.finish(receipt);
      bus.emit('task.completed', { receipt });
      const other = tasks.dispatchTask({ project: 'alpha', kind: 'research', title: 'Read only' }).task;
      store.tasks.updateStatus(other.id, 'done');
      runtime.dispose();
      runtime.start();
      assert.equal(runtime.ingestEvent('alpha', { eventId: 'a', summary: 'resume' }).reason, 'waiting_user');
      assert.equal(runtime.triggerStep('alpha', { source: 'user', summary: 'checked' }).accepted, true);
    } finally { runtime.dispose(); store.close(); }
  });
});

test('A busy workstream keeps its continuation after delivery acknowledgement, replay and restart', async () => {
  await withTempWs(async ws => {
    const { runtime, coordinator, workstreams, tasks, store, bus } = createRuntimeHarness(ws);
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha' });
      const first = runtime.triggerStep('alpha', { source: 'user', summary: 'start' }).task;
      const other = tasks.dispatchTask({ project: 'alpha', kind: 'research', title: 'Read only' }).task;
      const rawOutput = wrapNext('ok', { action: 'continue', nextGoal: 'NEXT_GOAL' });
      const receipt = { taskId: first.id, status: 'done', summary: 'ok', finishedAt: new Date().toISOString() };
      store.tasks.finish(receipt, rawOutput);
      bus.emit('task.completed', { receipt, rawOutput });
      assert.equal(store.tasks.listPendingDeliveries().length, 0);
      assert.deepEqual(tasks.listActiveTasks().map(t => t.id), [other.id]);
      runtime.dispose();
      store.tasks.updateStatus(other.id, 'done');
      runtime.start();
      await delay(20);
      assert.equal(tasks.listActiveTasks().length, 1);
      const next = tasks.listActiveTasks()[0];
      assert.equal(JSON.parse(next.payloadJson).objective, 'NEXT_GOAL');
      store.tasks.updateStatus(next.id, 'failed');
      runtime.onTaskCompleted(first, receipt, rawOutput);
      assert.equal(tasks.listActiveTasks().length, 0);
    } finally { coordinator.dispose(); runtime.dispose(); store.close(); }
  });
});

test('Directory signals reach every matching workstream once across busy, approval and restart', async () => {
  await withTempWs(async ws => {
    const { runtime, workstreams, store, tasks, proactive, bus } = createRuntimeHarness(ws);
    const inbox = path.join(ws, 'inbox');
    fs.mkdirSync(inbox);
    fs.writeFileSync(path.join(inbox, 'newsletter.txt'), 'new');
    const watch = () => new SignalWatcher({ watchDirs: [{ enabled: true, id: 'inbox', path: inbox, topicKey: 'alpha' }], feeds: [] }, async sig => {
      runtime.onExternalSignal(sig);
      await proactive.ingestSignal(sig);
    });
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha' });
      workstreams.createWorkstream({ slug: 'newsletter', title: 'Newsletter', platforms: ['newsletter'] });
      workstreams.updateWorkstream('newsletter', { waitFor: 'signal' });
      const busy = tasks.dispatchTask({ kind: 'research', title: 'busy', project: 'alpha' }).task;
      store.tasks.updateStatus(busy.id, 'waiting_approval');
      await watch().pollOnce();
      assert.deepEqual(tasks.listTasks().filter(t => t.kind === 'workstream-step').map(t => t.scopeId), ['ws:newsletter']);
      runtime.dispose();
      runtime.start();
      await delay(10);
      assert.equal(tasks.listTasks().length, 2);
      const receipt = { status: 'done', taskId: busy.id, summary: 'done', finishedAt: new Date().toISOString() };
      store.tasks.finish(receipt);
      bus.emit('task.completed', { receipt });
      await delay(10);
      const steps = tasks.listTasks().filter(t => t.kind === 'workstream-step');
      assert.deepEqual(steps.map(t => t.scopeId).sort(), ['ws:alpha', 'ws:newsletter']);
      for (const t of steps) store.tasks.updateStatus(t.id, 'done');
      await watch().pollOnce();
      assert.equal(tasks.listTasks().length, 3);
    } finally { runtime.dispose(); store.close(); }
  });
});

test('Source acknowledges the file only after its downstream handoff succeeds', async () => {
  await withTempWs(async ws => {
    fs.writeFileSync(path.join(ws, 'daily.txt'), 'report');
    let attempts = 0;
    const watcher = new SignalWatcher({ watchDirs: [{ enabled: true, id: 'd', path: ws }], feeds: [] }, async () => {
      if (++attempts === 1) throw Error('unavailable');
    });
    await assert.rejects(watcher.pollOnce(), /unavailable/);
    assert.equal(await watcher.pollOnce(), 1);
    assert.equal(await watcher.pollOnce(), 0);
  });
});

test('Local chat stop preserves unrelated scheduled retries across restart. Global stop cancels them', async () => {
  for (const emergency of [false, true]) await withTempWs(async ws => {
    const { runtime, workstreams, tasks, bus, store, mem } = createRuntimeHarness(ws);
    const started = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const chat = new ChatLane({
      chatRoDir: ws, eventBus: bus, memory: mem, tasks, messageRepo: store.messages, maintenance: store.maintenance,
      capabilityServer: { getMcpServerConfig: () => ({}) }, billing: { record() {} },
      engine: { name: 'fake', createSession: async () => ({
        sessionId: 'mock', cancel: async () => cancelled.resolve(), close: async () => {},
        prompt: async () => { started.resolve(); await cancelled.promise; throw Error('cancelled'); },
      }) },
    });
    try {
      workstreams.createWorkstream({ slug: 'beta', title: 'Beta' });
      const active = assert.rejects(chat.sendMessage('hello', { scopeId: 'ws:alpha' }), /cancel/i);
      await started.promise;
      const step = runtime.triggerStep('beta', { source: 'user', summary: 'start' }).task;
      const receipt = { taskId: step.id, status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
      store.tasks.finish(receipt);
      bus.emit('task.completed', { receipt });
      await chat.stopActive('ws:alpha');
      await active;
      if (emergency) bus.emit('system.emergency_stop', { reason: 'test' });
      runtime.dispose();
      runtime.start();
      await delay(65);
      assert.equal(tasks.listActiveTasks().length, emergency ? 0 : 1);
      if (!emergency) assert.equal(JSON.parse(tasks.listActiveTasks()[0].payloadJson).retryCount, 1);
    } finally { await chat.dispose(); runtime.dispose(); store.close(); }
  });
});

function startWorkers(h, ws, capture) {
  const { store, workstreams, bus, mem } = h;
  const manager = new TaskLaneManager({
    workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks: new ResourceLockManager(store.locks),
    workstreams, messageRepo: store.messages, memory: mem, maintenance: store.maintenance, eventBus: bus,
    capabilityServer: { getMcpServerConfig: () => ({}) }, skills: { readSkill: () => null },
    externalMcps: { getServersForLane: () => [] }, billing: { record() {} }, notifier: { notify: async () => {} },
    engine: { name: 'fake', createSession: async ({ taskId }) => ({
      sessionId: taskId, close: async () => {}, cancel: async () => {},
      async prompt(text) {
        capture.push(text);
        return { text: 'OK', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
      },
    }) },
  });
  manager.kick();
  return manager;
}

test('Work steps respect pause, closure and the narrower of queued and current permissions. Context is scoped', async () => {
  for (const [initial, live, expected] of [['full','draft','draft'], ['manual','full','manual'], ['full','manual','manual'], ['full','full','full'], ['full','archived',null]]) {
    await withTempWs(async ws => {
      const h = createRuntimeHarness(ws);
      const { store, workstreams, mem, runtime } = h;
      const capture = [];
      mem.writeCore('CORE_ONLY');
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha', autonomy: initial, goal: 'GOAL_ONLY', nextStep: 'STEP_ONLY' });
      for (const slug of ['alpha', 'beta']) store.messages.append({
        scopeId: 'ws:' + slug, sessionId: 's', id: slug, role: 'user', content: slug + '_RULE', createdAt: new Date().toISOString(),
      });
      const job = runtime.triggerStep('alpha', { source: 'user', summary: '' }).task;
      assert.equal(JSON.parse(job.payloadJson).objective, 'STEP_ONLY');
      runtime.updateAndResume('alpha', { status: 'paused' });
      const manager = startWorkers(h, ws, capture);
      try {
        await delay(10);
        assert.equal(store.tasks.getById(job.id).status, 'queued');
        assert.equal(store.locks.listActive().length, 0);
        runtime.updateAndResume('alpha', expected ? { status: 'active', autonomy: live } : { status: 'archived' });
        for (let i = 0; i < 80 && store.tasks.getById(job.id).status === 'queued'; i++) await delay(10);
        const result = store.tasks.getById(job.id);
        assert.equal(result.status, expected ? 'done' : 'cancelled');
        assert.equal(capture.length, expected ? 1 : 0);
        if (expected) {
          assert.equal(JSON.parse(result.payloadJson).autonomy, expected);
          assert.equal(result.sideEffect, expected !== 'manual');
          for (const value of ['CORE_ONLY', 'GOAL_ONLY', 'STEP_ONLY', 'alpha_RULE', 'Autonomy=' + expected.toUpperCase()]) assert.ok(capture[0].includes(value), value);
          assert.doesNotMatch(capture[0], /beta_RULE/);
          assert.equal(capture[0].includes('Autonomy=FULL'), expected === 'full');
        }
      } finally { await manager.dispose(); runtime.dispose(); store.close(); }
    });
  }
});

test('A completion received during pause preserves the exact next step and original authority on resume', async () => {
  for (const mode of ['draft', 'manual']) await withTempWs(async ws => {
    const { runtime, workstreams, store, tasks, bus } = createRuntimeHarness(ws);
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha', autonomy: mode });
      const task = runtime.triggerStep('alpha', { source: 'user', summary: 'start' }).task;
      runtime.updateAndResume('alpha', { status: 'paused' });
      const receipt = { taskId: task.id, status: 'done', summary: 'ready', finishedAt: new Date().toISOString() };
      store.tasks.finish(receipt);
      bus.emit('task.completed', { receipt, rawOutput: wrapNext('ok', { action: 'continue', nextGoal: 'EXACT_NEXT' }) });
      assert.equal(tasks.listActiveTasks().length, 0);
      runtime.updateAndResume('alpha', { status: 'active', autonomy: 'full' });
      await delay(12);
      const steps = tasks.listActiveTasks();
      assert.equal(steps.length, 1);
      const data = JSON.parse(steps[0].payloadJson);
      if (mode === 'draft') {
        assert.equal(data.objective, 'EXACT_NEXT');
        assert.equal(data.autonomy, 'draft');
      } else assert.notEqual(data.objective, 'EXACT_NEXT');
      assert.equal(store.schedule.pendingActions().length, 0);
    } finally { runtime.dispose(); store.close(); }
  });
});

test('Reopening SQLite restores a scheduled retry once and keeps a different workstream blocked', async t => {
  // Control the deadline independently of SQLite commit time and host load.
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await withTempWs(async ws => {
    const close = h => {
      h.coordinator.dispose();
      h.runtime.dispose();
      h.workstreams.dispose();
      h.proactive.dispose();
      h.store.close();
    };
    const first = createRuntimeHarness(ws);
    try {
      for (const slug of ['protected', 'recoverable']) {
        first.workstreams.createWorkstream({ slug, title: slug });
        const { task } = first.runtime.triggerStep(slug, { source: 'user', summary: 'start' });
        if (slug === 'protected') first.store.tasks.markSideEffect(task.id);
        const receipt = { taskId: task.id, status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
        first.store.tasks.finish(receipt);
        first.bus.emit('task.completed', { receipt });
        assert.equal(first.store.tasks.getById(task.id).deliveryStatus, "delivered");
      }
      assert.equal(first.store.schedule.pendingActions().length, 1);
    } finally { close(first); }
    now += 60_000;
    const second = createRuntimeHarness(ws);
    try {
      await Promise.resolve();
      assert.equal(second.runtime.ingestEvent('protected', { eventId: 'after-reopen', summary: 'retry' }).reason, 'waiting_user');
      const active = second.tasks.listActiveTasks();
      assert.equal(active.length, 1);
      assert.equal(active[0].scopeId, 'ws:recoverable');
      assert.equal(JSON.parse(active[0].payloadJson).retryCount, 1);
      assert.deepEqual(second.store.schedule.pendingActions(), []);
      second.store.tasks.updateStatus(active[0].id, 'done');
    } finally { close(second); }
    now += 60_000;
    const third = createRuntimeHarness(ws);
    try {
      await Promise.resolve();
      assert.equal(third.tasks.listActiveTasks().length, 0);
    } finally { close(third); }
  });
});

test('A failed workstream enqueue does not block other scheduled scopes and can be retried', async t => {
  await withTempWs(async ws => {
    const { runtime, workstreams, tasks, store, bus } = createRuntimeHarness(ws);
    try {
      for (const slug of ['one', 'two']) {
        workstreams.createWorkstream({ slug, title: slug });
        store.schedule.enqueueAction({
          slug, key: 'continue:' + slug, dueAt: 1, payloadJson: JSON.stringify({ source: 'continue', summary: slug }),
        }, 'continue');
      }
      const dispatch = tasks.dispatchTask.bind(tasks);
      const broken = t.mock.method(tasks, 'dispatchTask', input => {
        if (input.project === 'one') throw Error('dispatch failed');
        return dispatch(input);
      });
      await delay(10);
      assert.deepEqual(tasks.listActiveTasks().map(t => t.scopeId), ['ws:two']);
      assert.deepEqual(store.schedule.pendingActions().map(a => a.slug), ['one']);
      broken.mock.restore();
      bus.emit('memory.updated', { target: 'project', slug: 'one' });
      await delay(10);
      assert.equal(tasks.listActiveTasks().length, 2);
      assert.deepEqual(store.schedule.pendingActions(), []);
    } finally { runtime.dispose(); workstreams.dispose(); store.close(); }
  });
});

test('Unreadable queued context keeps its task idle without stalling unrelated work', async t => {
  await withTempWs(async ws => {
    const h = createRuntimeHarness(ws);
    const { workstreams, runtime, store, bus } = h;
    const capture = [];
    const ids = ['alpha', 'beta'].map(slug => {
      workstreams.createWorkstream({ slug, title: slug });
      return runtime.triggerStep(slug, { source: 'user', summary: slug }).task.id;
    });
    const get = workstreams.getWorkContext.bind(workstreams);
    const blocked = t.mock.method(workstreams, 'getWorkContext', slug => {
      if (slug === 'alpha') throw Error('temporary read failure');
      return get(slug);
    });
    let manager;
    try {
      manager = startWorkers(h, ws, capture);
      await delay(30);
      assert.equal(store.tasks.getById(ids[0]).status, 'queued');
      assert.equal(store.tasks.getById(ids[1]).status, 'done');
      assert.equal(capture.length, 1);
      blocked.mock.restore();
      bus.emit('memory.updated', { target: 'project', slug: 'alpha' });
      await delay(30);
      assert.equal(store.tasks.getById(ids[0]).status, 'done');
      assert.equal(capture.length, 2);
    } finally {
      await manager?.dispose();
      h.coordinator.dispose();
      runtime.dispose();
      store.close();
    }
  });
});

test('Partial platform issues survive historical reads and keep a premature done response from closing the job', async () => {
  await withTempWs(async ws => {
    const h = createRuntimeHarness(ws);
    try {
      h.workstreams.createWorkstream({slug:'blog', title:'Blog', platforms:['博客园','稀土掘金'], autonomy:'full'});
      const {task} = h.runtime.triggerStep('blog', {source:'user', summary:'check platforms'});
      const receipt = {taskId:task.id, status:'done', finishedAt:new Date().toISOString(), summary:'稀土掘金受阻，博客园已确认',
        platformIssues:[{platform:'稀土掘金', status:'blocked', detail:'昵称核对需登录'}]};
      const rawOutput = '\x60\x60\x60kith-next\n{"action":"done","summary":"all done"}\n\x60\x60\x60';
      h.store.tasks.finish(receipt,rawOutput);
      h.bus.emit('task.completed',{receipt,rawOutput});
      const detail = h.workstreams.getWorkstreamDetail('blog');
      assert.equal(detail.workstream.status,'active');
      assert.match(detail.workstream.waitReason,/稀土掘金.*需登录/);
      assert.equal(detail.activity[0].status,'error');
      assert.equal(detail.workstream.latestActivity.status,'error');
      assert.equal(h.notices.filter(n=>n.u==='urgent'&&n.b.includes('稀土掘金')).length,1);
    } finally {
      h.coordinator.dispose();
      h.runtime.dispose();
      h.proactive.dispose();
      h.store.close();
    }
  });
});
