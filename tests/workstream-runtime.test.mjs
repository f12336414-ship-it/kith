import {readWorkstreamReport,stripWorkstreamReportBlock} from '../dist/runtime/workstreams/workstream-result.js';
import {taskExecutionSlice} from '../dist/runtime/workstreams/workstream-task-contract.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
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
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import {
  inferWorkstreamMcpTags,
  resolveMonitorCommand,
} from '../dist/runtime/workstreams/workstream-protocol.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { setTimeout as delay } from 'node:timers/promises';
import { SignalWatcher } from '../dist/adapters/signals/signal-watcher.js';
import { TaskCompletionCoordinator } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { until } from './wait-for.mjs';
import { CompositeNotifier } from '../dist/adapters/channels/im-notifier.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';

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
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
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
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
    schedulerControl: store.schedulerControl,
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
  const lifecycle = new TaskLifecycleService(store.tasks);
  const completeTask = (taskId, status = 'done', summary = status, rawOutput) => {
    const t = store.tasks.getById(taskId);
    const attemptId = t.status === 'queued' ? lifecycle.claim(t).attempt.id : t.activeAttemptId;
    return lifecycle.complete(taskId, attemptId, { taskId, scopeId: t.scopeId, status, summary, finishedAt: new Date().toISOString() }, rawOutput);
  };
  return { bus, store, lifecycle, completeTask, mem, tasks, proactive, workstreams, runtime, coordinator, notices, sandboxCalls };
}

test('Legacy fences convert only to execution observations, never preserve worker schedules', () => {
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
  const parsed = readWorkstreamReport(raw);
  assert.deepEqual(parsed, {
    status: 'blocked', blocker:'time', summary:'2小时后复检评论',
  });
  assert.equal(stripWorkstreamReportBlock(raw).includes('```kith-next\n{"action":"wait"'), false);
  assert.equal(readWorkstreamReport('plain markdown response without next action'), undefined);
  assert.equal(resolveMonitorCommand('../secrets.env'), null);
  assert.equal(resolveMonitorCommand('a;rm -rf /'), null);
  assert.equal(resolveMonitorCommand('tools/csdn/mon.mjs')?.image, 'node:24.13.0-bookworm-slim');
  assert.deepEqual(inferWorkstreamMcpTags({ platforms: ['email', '163', 'qq'] }), []);
  assert.deepEqual(inferWorkstreamMcpTags({ platforms: ['CSDN', 'X'] }), ['browser', 'web']);
});

const observation = (o) => o.action === 'continue' ? {status:'incomplete',summary:o.nextGoal}
  : o.action === 'done' ? {status:'completed',summary:o.summary}
  : {status:'blocked',blocker:o.action==='wait'?o.waitFor:'user',summary:o.reason};
const wrapNext = (body, nextObj) => body+'\n```kith-result\n'+JSON.stringify(observation(nextObj))+'\n```';


test('WorkstreamRuntime chains continue steps, enforces maxTurnsPerBurst circuit breaker, and wakes on wakeup/login/capability', async () => {
  await withTempWs(async (ws) => {
    const { bus, store, completeTask, tasks, proactive, workstreams, runtime, notices } = createRuntimeHarness(ws);
    workstreams.createWorkstream({ title: 'CSDN 自动专栏', slug: 'csdn-auto', platforms: ['CSDN'], nextStep:'已登记片段', maxTurnsPerBurst: 2 });

    const first = workstreams.getWorkstream('csdn-auto');
    assert.equal(first?.autonomy, 'full');
    assert.equal(first?.phase, 'ready');

    const t1 = runtime.triggerStep('csdn-auto', { source: 'user', summary: 'Step 1' });
    assert.equal(t1.accepted, true);
    completeTask(t1.task.id, 'done', 's1');
    bus.emit('task.completed', {
      receipt: { taskId: t1.task.id, status: 'done', summary: 's1', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s1', { action: 'continue', nextGoal: 'Step 2' }),
    });

    const runsAfter1 = workstreams.getWorkstream('csdn-auto').recentRuns;
    assert.equal(runsAfter1.length, 2);
    const t2 = runsAfter1[0];
    assert.equal(JSON.parse(t2.payloadJson).burstTurn, 1);

    completeTask(t2.id, 'done', 's2');
    bus.emit('task.completed', {
      receipt: { taskId: t2.id, status: 'done', summary: 's2', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s2', { action: 'continue', nextGoal: 'Step 3' }),
    });
    const afterBurst = workstreams.getWorkstream('csdn-auto');
    assert.equal(afterBurst.phase, 'circuit_open');
    assert.equal(afterBurst.recentRuns.length, 2);

    const t3 = runtime.triggerStep('csdn-auto', { source: 'user', actor: 'user', summary: 'Step 3' });
    assert.equal(t3.accepted, true);
    completeTask(t3.task.id, 'done', 's3');
    const wakeAtIso = '2026-12-09T23:30:00.000Z';
    runtime.updateAndResume('csdn-auto',{wakeAt:'2027-01-15T00:00:00.000Z'});
    bus.emit('task.completed', {
      receipt: { taskId: t3.task.id, status: 'done', summary: 's3', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s3', { action: 'wait', waitFor: 'time', reason: '夜间定点复检', wakeAtIso }),
    });
    assert.equal(workstreams.getWorkstream('csdn-auto').phase, 'waiting_event');

    const configuredWake = workstreams.getWorkstream('csdn-auto').nextWakeup.wakeAtIso;
    assert.notEqual(configuredWake, wakeAtIso, 'worker proposed deadline is not the coordinator schedule');
    await proactive.checkTransitionWindow(new Date(Date.parse(configuredWake)+60_000));
    assert.equal(workstreams.getWorkstream('csdn-auto').recentRuns.length, 4);

    const t4 = workstreams.getWorkstream('csdn-auto').recentRuns[0];
    completeTask(t4.id, 'done', 's4');
    bus.emit('task.completed', {
      receipt: { taskId: t4.id, status: 'done', summary: 's4', finishedAt: new Date().toISOString() },
      rawOutput: wrapNext('s4', { action: 'wait', waitFor: 'login:csdn', reason: '需要登录 CSDN' }),
    });
    assert.equal(runtime.hasLoginWaiter('CSDN'), true);
    bus.emit('login.resolved', { id: 'l1', site: 'CSDN', url: 'https://mp.csdn.net/', status: 'completed' });
    assert.equal(workstreams.getWorkstream('csdn-auto').recentRuns.length, 5);

    const t5 = workstreams.getWorkstream('csdn-auto').recentRuns[0];
    completeTask(t5.id, 'done', 's5');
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
    const { bus, store, completeTask, workstreams, runtime, sandboxCalls } = createRuntimeHarness(ws);
    fs.mkdirSync(path.join(ws, 'tools', 'csdn-mon'), { recursive: true });
    const flagFile = path.join(ws, 'tools', 'csdn-mon', 'state.txt');
    fs.writeFileSync(flagFile, '0', 'utf8');
    const monScript = path.join(ws, 'tools', 'csdn-mon', 'check.mjs');
    fs.writeFileSync(monScript, `
      import fs from 'node:fs';
      const val = fs.readFileSync(${JSON.stringify(flagFile)}, 'utf8').trim();
      console.log(JSON.stringify(val === '0' ? { changed: false } : { changed: true, eventKey: 'k-' + val, summary: '发现新评论 #' + val }));
    `, 'utf8');

    workstreams.createWorkstream({ title: '监听与容错测试', slug: 'mon-work' });
    store.monitors.upsertPlan({
      id: 'p_mon_work', slug: 'mon-work', name: 'CSDN Comment', platform: 'csdn',
      kind: 'l2_script', target: 'tools/csdn-mon/check.mjs', eventType: 'comment.new',
      intervalSec: 60, allowNetwork: false, configJson: JSON.stringify({ protocol: 'text' }),
      nextRunAt: new Date(90_000).toISOString(),
    });

    assert.equal(await runtime.tickMonitors(100_000), 0);
    assert.equal(sandboxCalls.length, 1);
    assert.equal(sandboxCalls[0].image, 'node:24.13.0-bookworm-slim');
    assert.equal(sandboxCalls[0].allowNetwork, false);
    store.monitors.upsertPlan({
      id: 'p_mon_work', slug: 'mon-work', name: 'CSDN Comment', platform: 'csdn',
      kind: 'l2_script', target: 'tools/csdn-mon/check.mjs', eventType: 'comment.new',
      intervalSec: 60, allowNetwork: true, configJson: JSON.stringify({ protocol: 'text' }),
      nextRunAt: new Date(160_000).toISOString(),
    });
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
    completeTask(tFail1.id, 'failed', 'ACP connection closed');
    bus.emit('task.completed', { receipt: { taskId: tFail1.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(workstreams.getWorkstream('mon-work').recentRuns.length, 2);

    const tFail2 = workstreams.getWorkstream('mon-work').recentRuns[0];
    assert.equal(JSON.parse(tFail2.payloadJson).retryCount, 1);
    completeTask(tFail2.id, 'failed', 'ACP connection closed');
    bus.emit('task.completed', { receipt: { taskId: tFail2.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(workstreams.getWorkstream('mon-work').recentRuns.length, 3);

    const tFail3 = workstreams.getWorkstream('mon-work').recentRuns[0];
    assert.equal(JSON.parse(tFail3.payloadJson).retryCount, 2);
    completeTask(tFail3.id, 'failed', 'ACP connection closed');
    bus.emit('task.completed', { receipt: { taskId: tFail3.id, status: 'failed', summary: 'ACP connection closed', finishedAt: new Date().toISOString() } });
    assert.equal(workstreams.getWorkstream('mon-work').phase, 'circuit_open');

    const ev1 = runtime.ingestEvent('mon-work', { eventId: 'ev-99', summary: '外部 webhook 恢复' });
    assert.equal(ev1.accepted, true);
    const evDup = runtime.ingestEvent('mon-work', { eventId: 'ev-99', summary: '外部 webhook 恢复' });
    assert.equal(evDup.deduplicated, true);

    store.monitors.upsertPlan({
      id: 'p_mon_work', slug: 'mon-work', name: 'Bad Target', platform: 'csdn',
      kind: 'l2_script', target: '../secrets.env', eventType: 'comment.new',
      intervalSec: 60, allowNetwork: false, nextRunAt: new Date(800_000).toISOString(),
    });
    assert.equal(await runtime.tickMonitors(900_000), 0);

    runtime.dispose();
    store.close();
  });
});

test('Only scheduler steps affect work state. Busy webhooks, wakeups and monitoring wait for approvals and human checks', async () => {
  await withTempWs(async (ws) => {
    const { runtime, bus, tasks, store, lifecycle, completeTask, workstreams, proactive, mem } = createRuntimeHarness(ws);
    try {
      mem.writeProject('review', '---\nstatus: active\nautonomy: draft\nmonitor: tools/check.py\n---\n# Example');
      workstreams.syncAllFromMemory();
      const ordinary = tasks.dispatchTask({ project: 'review', kind: 'research', title: 'Collect', payload: {} }).task;
      const ordClaim = lifecycle.claim(ordinary);
      for (const status of ['waiting_approval', 'needs_human_check']) {
        if (status === 'waiting_approval') lifecycle.requestApproval(ordinary.id, ordClaim.attempt.id);
        else lifecycle.pauseForReview(ordinary.id, 'approval_interrupted', { attemptId: ordClaim.attempt.id, recovery: true });
        assert.equal(workstreams.listMonitorTargets()[0].isRunning, true);
        const queued = runtime.ingestEvent('review', { eventId: 'pending', summary: 'upload' });
        if (status === 'waiting_approval') { assert.equal(queued.reason, 'already_running'); assert.equal(queued.accepted, true); assert.equal(queued.queued, true); }
        else assert.equal(queued.deduplicated, true);
        assert.equal(runtime.onWakeup({ topicKey: 'ws:review', note: 'resume', wakeAtIso: new Date().toISOString() }), 'defer');
      }
      lifecycle.settleHumanCheck(ordinary.id, 'settled for done check');
      const ordinaryDone = tasks.dispatchTask({ project: 'review', kind: 'research', title: 'Collect done', payload: {} }).task;
      completeTask(ordinaryDone.id, 'done', 'ok');
      const step = (task, action) => bus.emit('task.completed', {
        receipt: { taskId: task.id, scopeId: 'ws:review', summary: 'ok', status: 'done', finishedAt: new Date().toISOString() },
        rawOutput: wrapNext('',action),
      });
      step(ordinaryDone, { action: 'done', summary: 'not authorized' });
      await Promise.resolve();
      assert.equal(workstreams.getWorkstream('review').status, 'active');
      runtime.flushEvents('review');
      const eventTask = () => store.tasks.getById(store.events.listBySlug('review')[0]?.taskId ?? '');
      await until(() => Boolean(eventTask()));
      const event = { task: eventTask() };
      assert.equal(JSON.parse(event.task.payloadJson).autonomy, 'draft');
      assert.ok(runtime.ingestEvent('review', { eventId: 'pending', summary: 'upload' }).deduplicated);
      const notifications = [];
      bus.on('proactive.notify', notice => notifications.push(notice));
      completeTask(event.task.id, 'done', 'ok');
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
    const { runtime, workstreams, tasks, store, lifecycle, completeTask, bus } = createRuntimeHarness(ws);
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha' });
      const run = runtime.triggerStep('alpha', { source: 'user', summary: 'publish' }).task;
      const runClaim = lifecycle.claim(run);
      lifecycle.markSideEffect(run.id, runClaim.attempt.id);
      const receipt = { taskId: run.id, status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
      lifecycle.complete(run.id, runClaim.attempt.id, receipt);
      bus.emit('task.completed', { receipt });
      const other = tasks.dispatchTask({ project: 'alpha', kind: 'research', title: 'Read only' }).task;
      completeTask(other.id, 'done', 'ok');
      runtime.dispose();
      runtime.start();
      assert.equal(runtime.ingestEvent('alpha', { eventId: 'a', summary: 'resume' }).reason, 'waiting_user');
      assert.equal(runtime.triggerStep('alpha', { source: 'user', actor: 'user', summary: 'checked' }).accepted, true);
    } finally { runtime.dispose(); store.close(); }
  });
});

test('A busy workstream keeps its continuation after delivery acknowledgement, replay and restart', async () => {
  await withTempWs(async ws => {
    const { runtime, coordinator, workstreams, tasks, store, lifecycle, completeTask, bus } = createRuntimeHarness(ws);
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha', nextStep:'COORDINATOR_FRAGMENT' });
      const first = runtime.triggerStep('alpha', { source: 'user', summary: 'start' }).task;
      const other = tasks.dispatchTask({ project: 'alpha', kind: 'research', title: 'Read only' }).task;
      const rawOutput = wrapNext('ok', { action: 'continue', nextGoal: 'NEXT_GOAL' });
      const receipt = { taskId: first.id, status: 'done', summary: 'ok', finishedAt: new Date().toISOString() };
      const firstClaim = lifecycle.claim(first);
      lifecycle.complete(first.id, firstClaim.attempt.id, receipt, rawOutput);
      bus.emit('task.completed', { receipt, rawOutput });
      assert.equal(store.tasks.listPendingDeliveries().length, 0);
      assert.deepEqual(tasks.listActiveTasks().map(t => t.id), [other.id]);
      runtime.dispose();
      completeTask(other.id, 'done', 'ok');
      runtime.start();
      await delay(20);
      assert.equal(tasks.listActiveTasks().length, 1);
      const next = tasks.listActiveTasks()[0];
      assert.equal(JSON.parse(next.payloadJson).objective, 'COORDINATOR_FRAGMENT');
      assert.doesNotMatch(next.payloadJson,/NEXT_GOAL/);
      completeTask(next.id, 'failed', 'failed');
      runtime.onTaskCompleted(first, receipt, rawOutput);
      assert.equal(tasks.listActiveTasks().length, 0);
    } finally { coordinator.dispose(); runtime.dispose(); store.close(); }
  });
});

test('Directory signals reach every matching workstream once across busy, approval and restart', async () => {
  await withTempWs(async ws => {
    const { runtime, workstreams, store, lifecycle, completeTask, tasks, proactive, bus } = createRuntimeHarness(ws);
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
      const busyClaim = lifecycle.claim(busy);
      lifecycle.requestApproval(busy.id, busyClaim.attempt.id);
      await watch().pollOnce();
      assert.deepEqual(tasks.listTasks().filter(t => t.kind === 'workstream-step').map(t => t.scopeId), ['ws:newsletter']);
      runtime.dispose();
      runtime.start();
      await delay(10);
      assert.equal(tasks.listTasks().length, 2);
      const receipt = { status: 'done', taskId: busy.id, summary: 'done', finishedAt: new Date().toISOString() };
      lifecycle.resumeFromApproval(busy.id, busyClaim.attempt.id);
      lifecycle.complete(busy.id, busyClaim.attempt.id, receipt);
      bus.emit('task.completed', { receipt });
      await delay(10);
      const steps = tasks.listTasks().filter(t => t.kind === 'workstream-step');
      assert.deepEqual(steps.map(t => t.scopeId).sort(), ['ws:alpha', 'ws:newsletter']);
      for (const t of steps) completeTask(t.id, 'done', 'done');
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

test('Local chat stop preserves unrelated scheduled retries across restart. Global stop cancels them', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const emergency of [false, true]) await withTempWs(async ws => {
    const { runtime, workstreams, tasks, bus, store, mem } = createRuntimeHarness(ws);
    const started = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const chat = new ChatLane({
      chatRoDir: ws, eventBus: bus, memory: mem, tasks, messageRepo: store.messages, maintenance: store.maintenance,
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core' }) }, billing: { record() {} },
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
      const stepClaim = new TaskLifecycleService(store.tasks).claim(step);
      const receipt = { taskId: step.id, status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
      new TaskLifecycleService(store.tasks).complete(step.id, stepClaim.attempt.id, receipt);
      bus.emit('task.completed', { receipt });
      await chat.stopActive('ws:alpha');
      await active;
      assert.equal(store.schedule.pendingActions().length, 1);
      if (emergency) {
        store.schedulerControl.stopAll('test', 'emergency');
        bus.emit('system.emergency_stop', { reason: 'test' });
      }
      // P0 invariant: emergency stop preserves pending actions in DB without executing them until explicit resume.
      assert.equal(store.schedule.pendingActions().length, 1);
      runtime.dispose();
      now += 65;
      runtime.start();
      await Promise.resolve();
      assert.equal(tasks.listActiveTasks().length, emergency ? 0 : 1);
      if (!emergency) assert.equal(JSON.parse(tasks.listActiveTasks()[0].payloadJson).retryCount, 1);
    } finally { await chat.dispose(); runtime.dispose(); store.close(); }
  });
});

function startWorkers(h, ws, capture) {
  const { store, workstreams, bus, mem } = h;
  const manager = new TaskLaneManager({
      permissionServices:{isTaskPlanActive:task=>{const slice=taskExecutionSlice(task);const live=workstreams.getWorkContext(task.scopeId?.slice(3)||'');return Boolean(slice&&live&&slice.goalId===task.scopeId&&(JSON.parse(task.payloadJson).recoveryMode==='reconcile_readonly'||!slice.planBodyRevision||live.bodyRevision===slice.planBodyRevision));},checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
    workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks: new ResourceLockManager(store.locks),
    workstreams, messageRepo: store.messages, memory: mem, maintenance: store.maintenance, eventBus: bus,
    capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core' }) }, skills: { readSkill: () => null },
    externalMcps: { getServersForLane: () => [], listConfigs: () => [] }, billing: { record() {} }, notifier: { notify: async () => {} },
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
      const job = runtime.triggerStep('alpha', { source: 'user', actor: 'user', summary: '' }).task;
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
          for (const value of ['CORE_ONLY', 'STEP_ONLY', 'Current execution ceiling=' + expected]) assert.ok(capture[0].includes(value), value);
          assert.doesNotMatch(capture[0], /beta_RULE|alpha_RULE|GOAL_ONLY|User explicitly authorized full/);
        }
      } finally { await manager.dispose(); runtime.dispose(); store.close(); }
    });
  }
});

test('A completion received during pause preserves the exact next step and original authority on resume', async () => {
  for (const mode of ['draft', 'manual']) await withTempWs(async ws => {
    const { runtime, workstreams, store, lifecycle, tasks, bus } = createRuntimeHarness(ws);
    try {
      workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha', autonomy: mode, nextStep:'COORDINATOR_STEP' });
      const task = runtime.triggerStep('alpha', { source: 'user', actor: 'user', summary: 'start' }).task;
      const taskClaim = lifecycle.claim(task);
      runtime.updateAndResume('alpha', { status: 'paused' });
      const receipt = { taskId: task.id, status: 'done', summary: 'ready', finishedAt: new Date().toISOString() };
      lifecycle.complete(task.id, taskClaim.attempt.id, receipt);
      bus.emit('task.completed', { receipt, rawOutput: wrapNext('ok', { action: 'continue', nextGoal: 'EXACT_NEXT' }) });
      assert.equal(tasks.listActiveTasks().length, 0);
      runtime.updateAndResume('alpha', { status: 'active', autonomy: 'full' });
      await delay(12);
      const steps = tasks.listActiveTasks();
      assert.equal(steps.length, 1);
      const data = JSON.parse(steps[0].payloadJson);
      if (mode === 'draft') {
        assert.equal(data.objective, 'COORDINATOR_STEP');
        assert.doesNotMatch(JSON.stringify(data),/EXACT_NEXT/);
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
        const tClaim = first.lifecycle.claim(task);
        if (slug === 'protected') first.lifecycle.markSideEffect(task.id, tClaim.attempt.id);
        const receipt = { taskId: task.id, status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
        first.lifecycle.complete(task.id, tClaim.attempt.id, receipt);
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
      assert.deepEqual(second.store.schedule.pendingActions().map(a => a.slug), ['protected']);
      assert.equal(second.store.events.listBySlug('protected')[0].status, 'queued');
      second.completeTask(active[0].id, 'done', 'ok');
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
      const tClaim = h.lifecycle.claim(task);
      const receipt = {taskId:task.id, status:'done', finishedAt:new Date().toISOString(), summary:'稀土掘金受阻，博客园已确认',
        platformIssues:[{platform:'稀土掘金', status:'blocked', detail:'昵称核对需登录'}]};
      const rawOutput = '\x60\x60\x60kith-result\n{"status":"completed","summary":"all done"}\n\x60\x60\x60';
      h.lifecycle.complete(task.id, tClaim.attempt.id, receipt, rawOutput);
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

function scenario(name, run) {
  test(name, () => withTempWs(async ws => {
    const h = createRuntimeHarness(ws);
    try { await run(h, ws); }
    finally {
      h.coordinator.dispose();
      h.runtime.dispose();
      h.workstreams.dispose();
      h.proactive.dispose();
      h.store.close();
    }
  }));
}

scenario('Only coordinator progress writes can update body; control fields and other scopes stay protected', async (h, ws) => {
  const { runtime, workstreams, store, bus, mem, tasks } = h;
  const gate = new TaskApprovalGate(store.tasks, store.approvals, new ResourceLockManager(store.locks),
    { notify: async () => { } }, bus, ws, undefined,{isTaskPlanActive:()=>true,checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)});
  const handlers = createInternalToolHandlers({ memory: mem, tasks, workstreams, workspaceDir: ws, getActiveWorkstreamSlug:()=> 'alpha', isVerifiedCoordinatorTurn:()=>true,checkCoordinatorPolicy:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i) });
  const specs = createInternalToolSpecs(handlers, { workspaceDir: ws, run: (...args) => gate.runTaskTool(...args) });
  const save = specs.find(s => s.name === 'kith_memory_save');
  workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha', autonomy: 'draft' });
  workstreams.createWorkstream({ slug: 'beta', title: 'Beta', autonomy: 'manual' });
  workstreams.updateWorkstream('beta', { status: 'paused' });
  const { task } = runtime.triggerStep('alpha', { source: 'user', summary: 'save progress' });
  const tClaim = h.lifecycle.claim(task);
  gate.bindActiveTaskLookup(id => id === task.id ? { task: tClaim.task, attemptId: tClaim.attempt.id, signal: new AbortController().signal, traceEvents: [], allowedWriteRoots: [ws] } : undefined);
  const input = { target: 'project', projectName: 'alpha', content: '# 进度' };
  await assert.rejects(save.execute(input, {lane:'task',taskId:task.id}),/协调层/);
  const ctx = { lane: 'chat' };
  await save.execute(input, ctx);
  assert.equal(workstreams.getWorkstream('alpha').autonomy, 'draft');
  await save.execute({ ...input, content: '---\nautonomy: full\nstatus: done\n---\n# update' }, ctx);
  assert.equal(workstreams.getWorkstream('alpha').autonomy, 'draft');
  assert.equal(workstreams.getWorkstream('alpha').status, 'active');
  await assert.rejects(save.execute({ ...input, projectName: 'beta' }, ctx));
  assert.equal(workstreams.getWorkstream('beta').status, 'paused');
  assert.equal(isL0ChatPermissionAllowed({sessionId:'test',toolName:'kith_memory_save',kind:'other',title:'save',rawInput:{target:'project'},options:[]}),true);
  await assert.rejects(save.execute({target:'lesson',content:'no'},ctx),/Task required/);
});

scenario('Edit checks a single workstream revision and never resumes on stale body', ({ workstreams, runtime, store }) => {
  const w = workstreams.createWorkstream({ slug: 'book', title: 'Book', autonomy: 'draft' });
  const paused = runtime.updateAndResume('book', { status: 'paused', waitReason: 'decision' });
  assert.throws(() => runtime.updateAndResume('book', { content: w.rawContent, revision: w.revision }), /冲突|刷新/);
  const saved = runtime.updateAndResume('book', { content: w.rawContent + '\nnew text', revision: paused.revision, title: 'Now', autonomy: 'manual' });
  assert.equal(saved.title, 'Now');
  assert.equal(saved.status, 'paused');
  assert.equal(saved.waitReason, 'decision');
  assert.equal(saved.autonomy, 'manual');
  assert.match(saved.rawContent, /new text/);
  assert.equal(store.tasks.listActive().length, 0);
});

function finishStep(h, label, action) {
  const { task, accepted } = h.runtime.triggerStep('ops', { source: 'user', summary: label });
  assert.ok(accepted);
  const c = h.lifecycle.claim(task);
  const receipt = { taskId: task.id, status: 'done', scopeId: task.scopeId, summary: label, finishedAt: new Date().toISOString() };
  const rawOutput = wrapNext(label, action);
  h.lifecycle.complete(task.id, c.attempt.id, receipt, rawOutput);
  h.bus.emit('task.completed', { receipt, rawOutput });
}

scenario('Late receipt cannot overwrite a later decision on replay', h => {
  h.workstreams.createWorkstream({ slug: 'ops', title: 'Ops' });
  const deliver = h.runtime.onTaskCompleted.bind(h.runtime);
  h.runtime.onTaskCompleted = () => { throw Error('temporary failure'); };
  finishStep(h, 'old', { action: 'done', summary: 'old' });
  h.runtime.onTaskCompleted = deliver;
  finishStep(h, 'new', { action: 'ask_user', reason: 'new decision' });
  assert.equal(h.store.tasks.listPendingDeliveries().length, 1);
  h.coordinator.dispose();
  h.coordinator.start();
  assert.equal(h.store.tasks.listPendingDeliveries().length, 0);
  const ws = h.workstreams.getWorkstream('ops');
  assert.equal(ws.status, 'active');
  assert.equal(ws.waitReason, 'new decision');
  assert.equal(h.notices.length, 1);
});

scenario('An acknowledgement error retries only local delivery without duplicate notification', async h => {
  h.workstreams.createWorkstream({ slug: 'ops', title: 'Ops' });
  const ack = h.store.tasks.ackDelivery.bind(h.store.tasks);
  let attempts = 0;
  h.store.tasks.ackDelivery = id => { if (!attempts++) throw Error('busy'); ack(id); };
  finishStep(h, 'review', { action: 'ask_user', reason: 'review required' });
  await until(() => h.store.tasks.listPendingDeliveries().length === 0);
  assert.equal(attempts, 2);
  assert.equal(h.notices.length, 1);
});

scenario('Frequent workstream switches compact persisted history without losing a constraint', async (h, ws) => {
  const prompts = [];
  let seq = 0;
  const chat = new ChatLane({
    chatRoDir: ws, workspaceDir: ws, memory: h.mem, tasks: h.tasks, eventBus: h.bus, messageRepo: h.store.messages,
    maintenance: h.store.maintenance, capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core' }) }, billing: { record() { } }, maxWarmSessions: 1,
    engine: {
      name: 'fake', createSession: async ({ scopeId }) => ({
        sessionId: 'sess' + (++seq), cancel: async () => { }, close: async () => { },
        prompt: async text => {
          if (scopeId === 'ws:alpha') prompts.push(text);
          return { text: 'reply', stopReason: 'end_turn', durationMs: 1, toolCalls: 0 };
        }
      }),
    },
  });
  try {
    for (const slug of ['alpha', 'beta']) h.workstreams.createWorkstream({ slug, title: slug });
    for (let n = 0; n < 23; n++) {
      await chat.sendMessage(n === 0 ? '只写草稿，代号 FIRST_CONSTRAINT' : '跟进第' + n + '次', { scopeId: 'ws:alpha' });
      await chat.sendMessage('test' + n, { scopeId: 'ws:beta' });
    }
    assert.match(prompts.at(-1), /FIRST_CONSTRAINT/);
    assert.ok(chat.getScopeContext('ws:alpha').summaryUpToMsgId);
    assert.equal(h.store.messages.listRecent(100, 'ws:alpha').length, 46);
    await chat.sendMessage('/new', { scopeId: 'ws:alpha' });
    await chat.sendMessage('另一件事', { scopeId: 'ws:alpha' });
    assert.doesNotMatch(prompts.at(-1), /FIRST_CONSTRAINT/);
  } finally { await chat.dispose(); }
});

test('An outage persists failed channels and retries only those channels after restart', () => withTempWs(async ws => {
  let good = 0, bad = 0, polls = 0;
  const notify = new CompositeNotifier([
    { destination: () => 'good', notify: async () => { good++; } },
    { destination: () => 'bad', notify: async () => { if (++bad === 1) throw Error('unavailable'); } },
  ]);
  function boot() {
    const store = createSqliteStorage(path.join(ws, 'mail.db'), ws);
    store.monitors.upsertPlan({
      id: 'p_mail', slug: 'mail', name: 'Mail', platform: 'email', kind: 'builtin_email',
      target: 'builtin:email', eventType: 'email.inbound', intervalSec: 60, nextRunAt: new Date(0).toISOString(),
    });
    const eventBus = new EventBus();
    const proactive = new ProactiveEngine(store.proactive, {}, notify, eventBus);
    const runtime = new WorkstreamRuntime({
      workspaceDir: ws, schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
      monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
      workstreams: {
        automaticTargets: () => [{ slug: 'mail', title: 'mail', status: 'active', autonomy: 'draft', monitorIntervalSec: 60 }],
        listMonitorTargets: () => [{ slug: 'mail', title: 'mail', status: 'active', autonomy: 'draft', monitor: 'builtin:email', monitorIntervalSec: 60 }],
      },
      email: {
        listAccounts: () => [{ id: 'test', label: 'mail', email: 'test@example.com', hasPassword: true }],
        pollInbox: async () => { polls++; throw Error('mock mail failure'); }
      },
      proactive, eventBus,
    });
    return { runtime, proactive, store, close: () => { runtime.dispose(); proactive.dispose(); store.close(); } };
  }
  let h = boot();
  try {
    await h.runtime.tickMonitors(0);
    await delay(10);
    assert.equal(h.proactive.listState().items[0].status, 'queued');
    assert.deepEqual([good, bad], [1, 1]);
    h.close();
    h = boot();
    await h.runtime.tickMonitors(61000);
    await h.proactive.checkTransitionWindow(new Date(Date.now() + 120000));
    assert.deepEqual([good, bad, polls], [1, 2, 2]);
    assert.equal(h.proactive.listState().items[0].status, 'delivered');
    assert.equal(h.store.messages.listRecent(10, 'main').length, 1);
  } finally { h.close(); }
}));

scenario('Compaction advances across full pages and restores constraints only in the source scope', h => {
  const deps = { messageRepo: h.store.messages, maintenance: h.store.maintenance };
  const scopeId = 'ws:alpha';
  const createdAt = new Date().toISOString();
  for (let i = 0; i < 223; i++) {
    h.store.messages.append({
      id: 'paged_' + i, scopeId, sessionId: 's', createdAt,
      role: i % 2 ? 'assistant' : 'user', content: i ? 'progress ' + i : '只写草稿 FIRST_RULE'
    });
  }
  const result = new ChatContextManager(deps).compactScope(scopeId, true);
  assert.equal(result.compactedMessages + result.keptMessages, 223);
  assert.equal(result.keptMessages, 2);
  const rebooted = new ChatContextManager(deps);
  const d = rebooted.buildScopeBootstrapData(scopeId);
  assert.match([...(d.scopeConstraints ?? []), d.scopeSummary ?? ''].join('\n'), /FIRST_RULE/);
  assert.equal(rebooted.compactScope(scopeId, true).compactedMessages, 0);
  assert.equal(rebooted.buildScopeBootstrapData('ws:beta').scopeConstraints, undefined);
  assert.equal(rebooted.buildScopeBootstrapData('ws:beta').scopeSummary, undefined);
});

scenario('An ambiguous delivery remains visible across restarts and does not retry', async h => {
  let calls = 0;
  const target = { notify: async () => { calls++; throw Error('timeout'); } };
  const create = () => new ProactiveEngine(h.store.proactive, {}, target, h.bus);
  const first = create();
  const item = first.recordDirectNotice('ws:alpha', 'Review', 'test', 'urgent');
  await until(() => item.status === 'uncertain');
  first.dispose();
  const restored = create();
  try {
    await restored.checkTransitionWindow(new Date(Date.now() + 3600000));
    assert.equal(calls, 1);
    assert.equal(restored.listState().items[0].status, 'uncertain');
    restored.recordFeedback('ws:alpha', 'acked', item.id);
    assert.deepEqual(h.store.proactive.listNotices(), []);
  } finally { restored.dispose(); }
});

scenario('Only the exact workstream may receive a scheduled wakeup, even with shared keywords', async h => {
  const { workstreams, runtime, proactive, store } = h;
  for (const slug of ['alpha', 'beta']) workstreams.createWorkstream({ slug, title: slug, platforms: ['CSDN'] });
  workstreams.updateWorkstream('beta', { waitFor: 'time' });
  const offset = '2026-12-13T10:55:00+08:00';
  const paused = workstreams.updateWorkstream('alpha', { status: 'paused', wakeAt: offset, waitReason: 'CSDN' });
  assert.equal(paused.nextWakeup.wakeAtIso, '2026-12-13T02:55:00.000Z');
  assert.equal(workstreams.getWorkstream('beta').nextWakeup, null);
  assert.equal(workstreams.getWorkstream('beta').phase, 'waiting_user');
  const now = new Date(offset);
  assert.equal(store.proactive.listDueWakeups(new Date(+now - 1).toISOString()).length, 0);
  assert.equal(store.proactive.listDueWakeups(now.toISOString()).length, 1);
  await proactive.checkTransitionWindow(now);
  assert.equal(workstreams.getWorkstream('beta').totalRunCount, 0);
  assert.equal(store.proactive.listDueWakeups(now.toISOString()).length, 1);
  assert.equal(runtime.onWakeup({ topicKey: 'csdn', note: 'CSDN', wakeAtIso: offset }), false);
  runtime.updateAndResume('alpha', { status: 'active' });
  assert.equal(workstreams.getWorkstream('alpha').totalRunCount, 0);
  await proactive.checkTransitionWindow(now);
  await proactive.checkTransitionWindow(now);
  assert.equal(workstreams.getWorkstream('alpha').totalRunCount, 1);
  assert.equal(store.proactive.listDueWakeups(now.toISOString()).length, 0);
});

scenario('Scoped MCP wakeup updates the one editable timer and invalidates outdated forms', async h => {
  const { workstreams, proactive } = h;
  const initial = workstreams.createWorkstream({ slug: 'writer', title: 'Writer', wakeAt: '2027-03-30T00:10:00Z' });
  const handlers = createInternalToolHandlers({
    proactive, tasks: { inspectTask: () => ({ scopeId: 'ws:writer' }) },
    getActiveWorkstreamSlug: () => 'writer', isVerifiedCoordinatorTurn:()=>true,checkCoordinatorPolicy:()=>null,
  });
  const ctx = { lane:'chat' };
  const input = { topicKey: 'daily', note: 'Review', wakeAtIso: '2027-03-30T10:15:00+08:00' };
  await assert.rejects(handlers.scheduleWakeup({ ...input, topicKey: 'ws:other' }, ctx), /当前工位/);
  const result = await handlers.scheduleWakeup(input, ctx);
  assert.equal(result.topicKey, 'ws:writer');
  assert.equal(result.wakeAtIso, '2027-03-30T02:15:00.000Z');
  assert.throws(() => workstreams.updateWorkstream('writer', { revision: initial.revision, wakeAt: null }), /刷新/);
  const current = workstreams.getWorkstream('writer');
  assert.equal(current.nextWakeup.wakeAtIso, result.wakeAtIso);
  assert.doesNotMatch(current.rawContent, /wakeAt:/);
  assert.throws(() => workstreams.updateWorkstream('writer', { wakeAt: '2027-02-30T01:00:00Z' }), /唤醒时间/);
  assert.equal(workstreams.updateWorkstream('writer', { revision: current.revision, wakeAt: null }).nextWakeup, null);
});

scenario('A missing timer cannot silently strand an automatic worker or replay a frontmatter date', async h => {
  const { mem, runtime, store, completeTask, workstreams, bus } = h;
  mem.writeProject('legacy', '---\nstatus: active\nautonomy: full\nwakeAt: 2026-01-01T01:00:00+08:00\n---\n# Legacy');
  assert.match(workstreams.getWorkstream('legacy').waitReason, /未登记/);
  assert.equal(store.proactive.listDueWakeups(new Date().toISOString()).length, 0);
  const { task } = runtime.triggerStep('legacy', { source: 'user', actor: 'user', summary: 'review' });
  completeTask(task.id, 'done', 'pause');
  bus.emit('task.completed', {
    receipt: { taskId: task.id, status: 'done', summary: 'pause', finishedAt: new Date().toISOString() },
    rawOutput: wrapNext('pause', { action: 'wait', waitFor: 'time', reason: 'missing', wakeAtIso: 'unparsable' }),
  });
  assert.equal(workstreams.getWorkstream('legacy').waitFor, 'user');
  assert.equal(workstreams.getWorkstream('legacy').nextWakeup,null);
});
