import {isLiveWorkstreamSlice} from '../dist/runtime/workstreams/workstream-task-contract.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DEFAULT_CONTEXT_SLOTS, buildPartnerBootstrapPrompt } from '../dist/kernel/context-budget.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { selectScopedLessons } from '../dist/runtime/memory/lesson-selector.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { until } from './wait-for.mjs';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-audit-reg-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeWorkstreamEnv(ws, extra = {}) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const notices = [];
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  const proactive = {
    listState: () => ({ items: [], topics: [] }),
    scheduleWakeup: () => undefined,
    cancelWakeup: () => undefined,
    recordDirectNotice(topicKey, title, body, urgency) {
      const item = { id: `pro_${notices.length + 1}`, topicKey, title, body, urgency, createdAt: new Date().toISOString() };
      notices.push(item);
      return item;
    },
  };
  const activity = new WorkstreamActivityTracker({
    eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  activity.start();
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive,
    skills: { listSkills: () => [], readSkill: () => null },
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events,
    proactive, schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: JSON.stringify({ ok: true, changed: false, events: [] }), stderr: '', timedOut: false }; } },
    eventBus: bus, retryBaseMs: extra.retryBaseMs ?? 15,
  });
  const lifecycle = new TaskLifecycleService(store.tasks);
  return {
    bus, store, lifecycle, mem, notices, tasks, proactive, activity, workstreams, runtime,
    close() {
      runtime.dispose();
      activity.dispose();
      workstreams.dispose();
      store.close();
    },
  };
}

test('Bug 1a & 1d: ask_user (0 tools) and uncertain external action settle dispatched events to needs_check, never verified', async () => {
  await withTempWs(async (ws) => {
    const env = makeWorkstreamEnv(ws);
    env.runtime.start();
    try {
      env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: CSDN, 博客园\n---\n# Blog');
      env.workstreams.syncAllFromMemory();
      const router = env.runtime.getEventRouter();
      const e1 = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'p1', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'c_1', targetSlug: 'blog-ops', title: 'Comment 1', summary: 'Comment 1',
      }).record;
      const e2 = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'p2', eventType: 'comment.new', platform: 'cnblogs',
        rawEventId: 'c_2', targetSlug: 'blog-ops', title: 'Comment 2', summary: 'Comment 2',
      }).record;
      assert.equal(router.flushWorkstream('blog-ops'), true);

      const dispatched = env.store.tasks.listActive().find((t) => t.scopeId === 'ws:blog-ops');
      assert.ok(dispatched);
      const askRaw = '请老板确认后再决定是否回复。\n```kith-result\n{"status":"blocked","blocker":"user","summary":"请老板确认是否回复这两条评论"}\n```';
      const receipt = { taskId: dispatched.id, scopeId: 'ws:blog-ops', status: 'done', summary: '等待用户确认', finishedAt: new Date().toISOString() };
      const c = env.lifecycle.claim(dispatched);
      env.lifecycle.complete(dispatched.id, c.attempt.id, receipt, askRaw);
      env.runtime.onTaskCompleted(dispatched, receipt, askRaw);

      assert.equal(env.workstreams.getWorkstream('blog-ops').waitFor, 'user');
      const afterAsk = env.store.events.listBySlug('blog-ops');
      assert.equal(afterAsk.find((e) => e.id === e1.id).status, 'needs_check');
      assert.equal(afterAsk.find((e) => e.id === e2.id).status, 'needs_check');
      assert.equal(afterAsk.filter((e) => e.status === 'verified').length, 0);

      // 1d: uncertain action keeps uncertain platform in needs_check on failure without auto-retry
      const e3 = router.routeEvent({
        source: 'monitor', sourceAccount: 'p1', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'c_3', targetSlug: 'blog-ops', title: 'Comment 3', summary: 'Comment 3',
      }).routed[0];
      env.workstreams.updateWorkstream('blog-ops', { waitFor: '', waitReason: '' });
      const res = env.runtime.triggerStep('blog-ops', { source: 'user', summary: 'manual', data: { eventIds: [e3.id] } });
      assert.equal(res.accepted, true);
      const guard = new ExternalActionGuard({ repo: env.store.actions, eventBus: env.bus });
      const rev = guard.reserve({ platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'c_3', content: 'hi', taskId: res.task.id, scopeId: 'ws:blog-ops' });
      guard.finish({ actionId: rev.actionId, status: 'uncertain', note: 'network timeout after submit' }, { taskId: res.task.id, scopeId: 'ws:blog-ops' });
      env.runtime.onTaskCompleted(res.task, { taskId: res.task.id, scopeId: 'ws:blog-ops', status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() });
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === e3.id).status, 'needs_check');
    } finally { env.close(); }
  });
});

test('Bug 1b & 1c: retry carries original eventIds to verified across restart, and outbox ack waits for durable event settlement', async () => {
  await withTempWs(async (ws) => {
    const env = makeWorkstreamEnv(ws, { retryBaseMs: 10 });
    env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: CSDN\n---\n# Blog');
    env.workstreams.syncAllFromMemory();

    // Wire durable TaskCompletionCoordinator
    const coordinator = new TaskCompletionCoordinator({
      eventBus: env.bus,
      outbox: env.store.tasks,
      deliverWorkerReceipt: (task, receipt, raw) => env.runtime.onTaskCompleted(task, receipt, raw),
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      deliverFallback: (r, raw) => deliverTaskFallback({ messageRepo: env.store.messages, eventBus: env.bus }, r, raw),
    });
    env.runtime.start();
    coordinator.start();

    try {
      const router = env.runtime.getEventRouter();
      const evt = router.routeEvent({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'c_retry_1', targetSlug: 'blog-ops', title: 'Retry comment', summary: 'Retry comment',
      }).routed[0];

      let task1;
      await until(() => {
        task1 = env.store.tasks.listActive().find((t) => t.scopeId === 'ws:blog-ops');
        return Boolean(task1);
      }, 'task1 active');
      assert.equal(env.store.events.listBySlug('blog-ops')[0].status, 'dispatched');

      // Bug 1c: simulate storage failure during commitStepSettlement -> delivery MUST remain pending (not acked)
      const origCommit = env.store.schedule.commitStepSettlement.bind(env.store.schedule);
      let failOnce = true;
      env.store.schedule.commitStepSettlement = (...args) => {
        if (failOnce) { failOnce = false; throw new Error('sqlite busy'); }
        return origCommit(...args);
      };
      const failReceipt = { taskId: task1.id, scopeId: 'ws:blog-ops', status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
      const c1 = env.lifecycle.claim(task1);
      env.lifecycle.complete(task1.id, c1.attempt.id, failReceipt, 'ECONNRESET');
      env.bus.emit('task.completed', { receipt: failReceipt, rawOutput: 'ECONNRESET' });

      assert.equal(env.store.tasks.listPendingDeliveries().some((d) => d.receipt.taskId === task1.id), true);

      // Replay pending delivery -> settles event to queued, schedules retry task2 carrying original eventIds, acks task1
      await until(() => env.store.tasks.listPendingDeliveries().length === 0, 'task1 acked after replay');
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === evt.id).status, 'queued');

      let task2;
      await until(() => {
        task2 = env.store.tasks.listActive().find((t) => t.id !== task1.id && t.scopeId === 'ws:blog-ops');
        return Boolean(task2);
      }, 'task2 retry dispatched');
      const task2Payload = JSON.parse(task2.payloadJson);
      assert.deepEqual(task2Payload.trigger?.data?.eventIds, [evt.id]);
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === evt.id).status, 'dispatched');

      // Retry succeeds (backed by confirmed external_action receipt) -> original event settles to verified across restart
      const actRetry = env.store.actions.reserve({ id: 'act_retry_1', taskId: task2.id, scopeId: 'ws:blog-ops', platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'c_retry_1', contentHash: 'h_retry_1' });
      env.store.actions.finish({ actionId: actRetry.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/article/details/1#c_retry_1' }, { taskId: task2.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');
      const okReceipt = { taskId: task2.id, scopeId: 'ws:blog-ops', status: 'done', summary: '已回复', finishedAt: new Date().toISOString() };
      const okRaw = '已回复\n```kith-result\n{"status":"blocked","blocker":"monitor","summary":"done"}\n```';
      const c2 = env.lifecycle.claim(task2);
      env.lifecycle.complete(task2.id, c2.attempt.id, okReceipt, okRaw);
      env.bus.emit('task.completed', { receipt: okReceipt, rawOutput: okRaw });
      await until(() => env.store.events.listBySlug('blog-ops').find((e) => e.id === evt.id).status === 'verified', 'event verified');

      // Simulate restart recovery
      env.runtime.recoverInterruptedOnStartup();
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === evt.id).status, 'verified');
    } finally {
      coordinator.dispose();
      env.close();
    }
  });
});

test('Bug 2: Context compaction supersedes revoked constraint across engine switch and excludes retired lessons everywhere', async () => {
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);
    const billing = new BillingService(store.usage);

    const ctxMgr = new ChatContextManager({
      messageRepo: store.messages, maintenance: store.maintenance,
      slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
    });

    const t0 = Date.now() - 30_000;
    const addMsg = (id, role, content, offsetSec) => store.messages.append({
      id, sessionId: 's1', scopeId: 'main', role, content, createdAt: new Date(t0 + offsetSec * 1000).toISOString(),
    });
    addMsg('m_1', 'user', '工单必须用甲模板', 1);
    addMsg('m_2', 'assistant', '好的，收到甲模板约定。', 2);
    addMsg('m_3', 'user', '改用乙，旧约定作废', 3);
    addMsg('m_4', 'assistant', '明白，改为乙。', 4);
    for (let i = 1; i <= 7; i += 1) {
      addMsg(`m_pad_u_${i}`, 'user', `无关闲聊第 ${i} 轮：今天讨论日志格式与目录结构细节。`, 10 + i * 2);
      addMsg(`m_pad_a_${i}`, 'assistant', `第 ${i} 轮确认无误，已记录相关上下文说明。`, 11 + i * 2);
    }

    const compacted = ctxMgr.compactScope('main', true);
    assert.ok(compacted.compactedMessages >= 4);

    // Add both an active lesson and a retired lesson
    const activeLesson = mem.upsertLesson({ scope: 'main', summary: 'Keep replies concise', detail: 'Active rule', status: 'verified' });
    const retiredLesson = mem.upsertLesson({ scope: 'main', summary: 'Use template Alpha everywhere', detail: 'Deprecated obsolete advice', status: 'verified' });
    mem.recordLessonFeedback({ lessonId: retiredLesson.id, status: 'retired', byHuman: true, note: 'obsolete' });

    // 1. Fresh engine switch bootstrap must show m_3 (乙) with [msg:m_3] provenance and MUST NOT treat 甲 as active
    let firstPrompt = '';
    const freshEngine = {
      name: 'fresh-engine',
      async createSession() {
        return {
          sessionId: 'fresh_1',
          async prompt(text) {
            firstPrompt = text;
            return { text: 'ok', stopReason: 'end_turn', toolCalls: 0, durationMs: 2 };
          },
          async cancel() {},
          async close() {},
        };
      },
      async dispose() {},
    };
    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const mcpStub = { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0/mcp/chat', headers: [] }; } };
    const chat = new ChatLane({
      chatRoDir, workspaceDir: ws, engine: freshEngine, capabilityServer: mcpStub,
      memory: mem, tasks, billing, messageRepo: store.messages, maintenance: store.maintenance, eventBus: bus, contextManager: ctxMgr,
    });
    await chat.sendMessage('现在工单用哪个模板？', { scopeId: 'main' });

    assert.match(firstPrompt, /\[msg:m_3\].*改用乙/);
    assert.match(firstPrompt, /kith_context_expand/);
    assert.equal(firstPrompt.includes('工单必须用甲模板'), false);
    assert.equal(firstPrompt.includes('Use template Alpha everywhere'), false);
    assert.ok(firstPrompt.includes(activeLesson.summary));

    // Original verbatim message remains expandable via kith_context_expand
    const expanded = await ctxMgr.expandContext({ messageId: 'm_3', scopeId: 'main', around: 1 });
    assert.equal(expanded.found, true);
    assert.ok(expanded.target.content.includes('改用乙，旧约定作废'));

    // 2. Unified retired filtering across search (lessons & FTS), bootstrap, and task prompt
    assert.equal(mem.search('Alpha').lessons.length, 0);
    assert.equal(mem.search('Alpha').memories.length, 0);
    const bootDirect = buildPartnerBootstrapPrompt({
      coreMemory: mem.readCore(), activeTasks: [], capabilities: [], lessons: mem.listLessons('main'),
    });
    assert.equal(bootDirect.includes('Use template Alpha everywhere'), false);
    const taskSel = selectScopedLessons('main', mem.listLessons(), { maxItems: 6, runIndex: 1 });
    assert.equal(taskSel.selected.some((l) => l.id === retiredLesson.id), false);

    await chat.dispose();
    store.close();
  });
});

test('Bug 3a: Monotonic runIndex triggers Harness2 cleanBaseline on 10th/20th run and preserves runIndex on retry', async () => {
  await withTempWs(async (ws) => {
    const env = makeWorkstreamEnv(ws);
    env.mem.writeProject('social-ops', '---\nstatus: active\nautonomy: full\n---\n# Social');
    env.workstreams.syncAllFromMemory();
    env.mem.upsertLesson({ scope: 'ws:social-ops', summary: 'Invariant rule', detail: 'Always cite evidence', kind: 'invariant', status: 'verified' });
    env.mem.upsertLesson({ scope: 'ws:social-ops', summary: 'Playbook hook', detail: 'Use short lead', kind: 'playbook', status: 'verified' });

    const seenRuns = [];
    const locks = new ResourceLockManager(env.store.locks);
    const gate = new TaskApprovalGate(env.store.tasks, env.store.approvals, locks, { async notify() {} }, env.bus, ws,undefined,{isTaskPlanActive:t=>isLiveWorkstreamSlice(t,env.workstreams.getWorkContext(t.scopeId?.slice(3)||'')),checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:env.store.localConstraints}).checkAction(i)});
    const manager = new TaskLaneManager({
      workspaceDir: ws, taskRepo: env.store.tasks, approvalRepo: env.store.approvals, locks, approvalGate: gate,
      engine: {
        name: 'stub',
        async createSession() {
          return {
            sessionId: 's_h2',
            async setEffort() { return 'low'; },
            async prompt(text) {
              seenRuns.push({ hasCleanMarker: text.includes('[Clean Baseline Run]'), hasPlaybook: text.includes('Playbook hook') });
              return { text: 'ok', stopReason: 'end_turn', toolCalls: 0, durationMs: 2 };
            },
            async cancel() {},
            async close() {},
          };
        },
        async dispose() {},
      },
      sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', type: 'http', url: 'http://127.0.0.1:1/mcp' }) },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: env.mem, billing: new BillingService(env.store.usage), maintenance: env.store.maintenance,
      notifier: { async notify() {} }, eventBus: env.bus, workstreams: env.workstreams,
    });

    try {
      for (let i = 1; i <= 21; i += 1) {
        const doneP = new Promise((resolve) => {
          const off = env.bus.on('task.completed', (ev) => { off(); resolve(ev); });
        });
        const trig = env.runtime.triggerStep('social-ops', { source: 'user', actor:'user', summary: `Run ${i}` });
        assert.equal(trig.accepted, true);
        assert.equal(JSON.parse(trig.task.payloadJson).runIndex, i);
        await doneP;
        const idx = i - 1;
        const expectedClean = i % 10 === 0;
        assert.equal(seenRuns[idx].hasCleanMarker, expectedClean, `Run ${i} cleanBaseline mismatch`);
        assert.equal(seenRuns[idx].hasPlaybook, !expectedClean, `Run ${i} playbook exclusion mismatch`);
      }

      // Retry preserves parent runIndex (e.g. runIndex=10 stays 10)
      const retryTrig = env.runtime.triggerStep('social-ops', { source: 'retry', summary: 'Retry run 10', runIndex: 10 });
      assert.equal(retryTrig.accepted, true);
      assert.equal(JSON.parse(retryTrig.task.payloadJson).runIndex, 10);
      assert.equal(env.workstreams.getRunSeq('social-ops'), 21);
    } finally {
      await manager.dispose();
      env.close();
    }
  });
});

test('Bug 3b: Same sourceTaskId reporting win twice is deduplicated and cannot promote trial to verified', async () => {
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus);

    const t1 = tasks.dispatchTask({ kind: 'workstream-step', title: 'T1', project: 'social-ops', payload: { project: 'social-ops' } }).task;
    const t2 = tasks.dispatchTask({ kind: 'workstream-step', title: 'T2', project: 'social-ops', payload: { project: 'social-ops' } }).task;
    const handlers = createInternalToolHandlers({
      workspaceDir: ws, workstreams: { updateWorkstream: () => null }, memory: mem,
      tasks: { dispatchTask: (i) => tasks.dispatchTask(i), inspectTask: (id) => store.tasks.getById(id) },
      cancelTask: async () => ({ cancelled: false, task: null }),
      sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      skillLoader: { listSkills: () => [], readSkill: () => null },
      evolution: { applyL1Skill: () => ({ ok: true }), validateAndRegisterL2Tool: async () => ({ ok: true }) },
      proactive: { scheduleWakeup: () => {} },
      loginPrompts: { request: async () => ({ ok: false }) },
    });

    const lesson = mem.upsertLesson({ scope: 'ws:social-ops', summary: 'Double win guard', detail: 'Needs 2 distinct tasks' });
    assert.equal(lesson.status, 'trial');

    const res1 = await handlers.lessonFeedback({ lessonId: lesson.id, outcome: 'win', note: 'first' }, { lane: 'task', taskId: t1.id });
    assert.equal(res1.ok, true);
    assert.equal(res1.lesson.trials, 1);
    assert.equal(res1.lesson.wins, 1);
    assert.equal(res1.lesson.status, 'trial');

    // Duplicate feedback from same task t1 MUST NOT increment or promote
    const resDup = await handlers.lessonFeedback({ lessonId: lesson.id, outcome: 'win', note: 'duplicate replay' }, { lane: 'task', taskId: t1.id });
    assert.equal(resDup.lesson.trials, 1);
    assert.equal(resDup.lesson.wins, 1);
    assert.equal(resDup.lesson.status, 'trial');

    // Second distinct task t2 promotes trial -> verified
    const res2 = await handlers.lessonFeedback({ lessonId: lesson.id, outcome: 'win', note: 'second task' }, { lane: 'task', taskId: t2.id });
    assert.equal(res2.lesson.trials, 2);
    assert.equal(res2.lesson.wins, 2);
    assert.equal(res2.lesson.status, 'verified');

    store.close();
  });
});

test('Finding 1: Per-event settlement requires 1-to-1 confirmed evidence (A verified, unconfirmed B becomes needs_check)', async () => {
  await withTempWs(async (ws) => {
    const env = makeWorkstreamEnv(ws);
    env.runtime.start();
    try {
      env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: CSDN\n---\n# Blog');
      env.workstreams.syncAllFromMemory();
      const eA = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'p', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'A1', businessKey: 'comment:A1', targetSlug: 'blog-ops', title: '评论 A', summary: '评论 A',
      }).record;
      const eB = env.store.events.ingest({
        source: 'monitor', sourceAccount: 'p', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'B2', businessKey: 'comment:B2', targetSlug: 'blog-ops', title: '评论 B', summary: '评论 B',
      }).record;
      assert.equal(env.runtime.getEventRouter().flushWorkstream('blog-ops'), true);

      const task = env.store.tasks.listActive().find((t) => t.scopeId === 'ws:blog-ops');
      assert.ok(task);
      const guard = new ExternalActionGuard({ repo: env.store.actions, eventBus: env.bus });
      const revA = guard.reserve({ platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'comment:A1', content: '回复 A', taskId: task.id, scopeId: 'ws:blog-ops' });
      guard.finish({ actionId: revA.actionId, status: 'confirmed', externalId: 'A1', externalUrl: 'https://blog.csdn.net/me/article/details/1#A1' }, { taskId: task.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');

      const raw = '只处理 A\n```kith-result\n{"status":"blocked","blocker":"monitor","summary":"已回复 A"}\n```';
      const receipt = { taskId: task.id, scopeId: 'ws:blog-ops', status: 'done', summary: '只处理 A', finishedAt: new Date().toISOString() };
      const c = env.lifecycle.claim(task);
      env.lifecycle.complete(task.id, c.attempt.id, receipt, raw);
      env.runtime.onTaskCompleted(task, receipt, raw);

      const list = env.store.events.listBySlug('blog-ops');
      assert.equal(list.find((e) => e.id === eA.id).status, 'verified');
      assert.equal(list.find((e) => e.id === eA.id).externalActionId, revA.actionId);
      assert.equal(list.find((e) => e.id === eB.id).status, 'needs_check');
    } finally { env.close(); }
  });
});

test('Finding 2a & 2b: Atomic step settlement rolls back on enqueue failure and ask_user replays failed notice cleanly', async () => {
  await withTempWs(async (ws) => {
    const env = makeWorkstreamEnv(ws, { retryBaseMs: 10 });
    env.mem.writeProject('blog-ops', '---\nstatus: active\nautonomy: full\nplatform: CSDN\n---\n# Blog');
    env.workstreams.syncAllFromMemory();
    env.store.monitors.upsertPlan({slug:'blog-ops',name:'Configured comment listener',platform:'csdn',kind:'scheduled_task',
      target:'periodic',eventType:'comment.new',intervalSec:3600,nextRunAt:'2099-01-01T00:00:00.000Z'});
    const coordinator = new TaskCompletionCoordinator({
      eventBus: env.bus,
      outbox: env.store.tasks,
      deliverWorkerReceipt: (task, receipt, raw) => env.runtime.onTaskCompleted(task, receipt, raw),
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      deliverFallback: (r, raw) => deliverTaskFallback({ messageRepo: env.store.messages, eventBus: env.bus }, r, raw),
    });
    env.runtime.start();
    coordinator.start();

    try {
      // 2a: fail enqueueAction inside commitStepSettlement -> SQLite rolls back event_inbox to dispatched
      const evt1 = env.runtime.getEventRouter().routeEvent({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'c_atomic_1', targetSlug: 'blog-ops', title: 'Atomic retry', summary: 'Atomic retry',
      }).routed[0];
      let t1;
      await until(() => { t1 = env.store.tasks.listActive().find((t) => t.scopeId === 'ws:blog-ops'); return Boolean(t1); });

      const origEnqueue = env.store.schedule.enqueueAction.bind(env.store.schedule);
      let failEnqueue = true;
      env.store.schedule.enqueueAction = (...args) => {
        if (failEnqueue) { failEnqueue = false; throw new Error('disk full while writing retry'); }
        return origEnqueue(...args);
      };
      const failReceipt = { taskId: t1.id, scopeId: 'ws:blog-ops', status: 'failed', summary: 'ECONNRESET', finishedAt: new Date().toISOString() };
      const c1 = env.lifecycle.claim(t1);
      env.lifecycle.complete(t1.id, c1.attempt.id, failReceipt, 'ECONNRESET');
      env.bus.emit('task.completed', { receipt: failReceipt, rawOutput: 'ECONNRESET' });

      // Rolled back cleanly: receipt still pending AND event_inbox NOT orphaned in queued without action
      assert.equal(env.store.tasks.listPendingDeliveries().some((d) => d.receipt.taskId === t1.id), true);
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === evt1.id).status, 'dispatched');

      // Replay succeeds: retry task t2 carries original eventId and settles to verified
      let t2;
      await until(() => { t2 = env.store.tasks.listActive().find((t) => t.id !== t1.id && t.scopeId === 'ws:blog-ops'); return Boolean(t2); });
      assert.deepEqual(JSON.parse(t2.payloadJson).trigger?.data?.eventIds, [evt1.id]);
      const actAtomic = env.store.actions.reserve({ id: 'act_atomic_1', taskId: t2.id, scopeId: 'ws:blog-ops', platform: 'csdn', account: 'me', actionType: 'reply', targetKey: 'c_atomic_1', contentHash: 'h_atomic_1' });
      env.store.actions.finish({ actionId: actAtomic.actionId, status: 'confirmed', externalUrl: 'https://blog.csdn.net/me/article/details/1#c_atomic_1' }, { taskId: t2.id, scopeId: 'ws:blog-ops' }, 'reserved', 'adapter');
      const okRaw = 'ok\n```kith-result\n{"status":"blocked","blocker":"monitor","summary":"done"}\n```';
      const okReceipt = { taskId: t2.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() };
      const c2 = env.lifecycle.claim(t2);
      env.lifecycle.complete(t2.id, c2.attempt.id, okReceipt, okRaw);
      env.bus.emit('task.completed', { receipt: okReceipt, rawOutput: okRaw });
      await until(() => env.store.events.listBySlug('blog-ops').find((e) => e.id === evt1.id).status === 'verified');

      // 2b: ask_user notice write fails -> workstream does NOT prematurely become waitFor=user, replay delivers notice & settles event
      const evt2 = env.runtime.getEventRouter().routeEvent({
        source: 'monitor', sourceAccount: 'csdn', eventType: 'comment.new', platform: 'csdn',
        rawEventId: 'c_ask_1', targetSlug: 'blog-ops', title: 'Ask replay', summary: 'Ask replay',
      }).routed[0];
      let t3;
      await until(() => { t3 = env.store.tasks.listActive().find((t) => t.scopeId === 'ws:blog-ops'); return Boolean(t3); });

      const origCommit2 = env.store.schedule.commitStepSettlement.bind(env.store.schedule);
      let failNoticeCommit = true;
      env.store.schedule.commitStepSettlement = (input) => {
        if (failNoticeCommit && input.notices?.length) {
          failNoticeCommit = false;
          throw new Error('notice db busy');
        }
        return origCommit2(input);
      };
      const askRaw = '请确认\n```kith-result\n{"status":"blocked","blocker":"user","summary":"请拍板回复内容"}\n```';
      const askReceipt = { taskId: t3.id, scopeId: 'ws:blog-ops', status: 'done', summary: '请拍板', finishedAt: new Date().toISOString() };
      const c3 = env.lifecycle.claim(t3);
      env.lifecycle.complete(t3.id, c3.attempt.id, askReceipt, askRaw);
      env.bus.emit('task.completed', { receipt: askReceipt, rawOutput: askRaw });

      assert.equal(env.store.tasks.listPendingDeliveries().some((d) => d.receipt.taskId === t3.id), true);
      assert.notEqual(env.workstreams.getWorkstream('blog-ops').waitFor, 'user');
      assert.equal(env.store.proactive.listNotices().length, 0);

      await until(() => env.store.tasks.listPendingDeliveries().length === 0);
      assert.equal(env.store.proactive.listNotices().length, 1);
      assert.equal(env.workstreams.getWorkstream('blog-ops').waitFor, 'user');
      assert.equal(env.store.events.listBySlug('blog-ops').find((e) => e.id === evt2.id).status, 'needs_check');
    } finally {
      coordinator.dispose();
      env.close();
    }
  });
});

test('Finding 3: Subject-specific constraint replacement preserves unrelated rules and refuses to guess on ambiguous multi-rule revocation', () => {
  const mkUser = (id, content, offsetSec) => ({
    id, sessionId: 's1', scopeId: 'main', role: 'user', content,
    createdAt: new Date(Date.parse('2026-12-14T00:00:00Z') + offsetSec * 1000).toISOString(),
  });

  // Case A: "日报用甲、工单用甲" -> "工单改用乙" must keep 日报用甲 and replace ONLY 工单
  const ws1 = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-c3a-'));
  try {
    const s = createSqliteStorage(path.join(ws1, 'kith.db'), ws1);
    const ctx = new ChatContextManager({
      messageRepo: s.messages, maintenance: s.maintenance,
      slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
    });
    s.messages.append(mkUser('u1', '日报用甲、工单用甲', 1));
    s.messages.append(mkUser('u2', '工单改用乙', 2));
    for (let i = 1; i <= 7; i += 1) s.messages.append(mkUser(`pad_${i}`, `第 ${i} 轮闲聊确认接口字段细节`, 10 + i));
    ctx.compactScope('main', true);

    const d = ctx.buildScopeBootstrapData('main');
    const boot = [...(d.scopeConstraints ?? []), d.scopeSummary ?? ''].join('\n');
    assert.match(boot, /日报用甲/);
    assert.match(boot, /工单改用乙/);
    assert.equal(boot.includes('工单用甲'), false);
    s.close();
  } finally {
    try { fs.rmSync(ws1, { recursive: true, force: true }); } catch {}
  }

  // Case B: two separate rules -> ambiguous "改用乙，旧约定作废" must NOT delete 日报 or 工单
  const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-c3b-'));
  try {
    const s = createSqliteStorage(path.join(ws2, 'kith.db'), ws2);
    const ctx = new ChatContextManager({
      messageRepo: s.messages, maintenance: s.maintenance,
      slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
    });
    s.messages.append(mkUser('r1', '日报必须用甲模板', 1));
    s.messages.append(mkUser('r2', '工单必须用甲模板', 2));
    s.messages.append(mkUser('r3', '改用乙，旧约定作废', 3));
    for (let i = 1; i <= 7; i += 1) s.messages.append(mkUser(`pad2_${i}`, `第 ${i} 轮讨论部署监控流程`, 10 + i));
    ctx.compactScope('main', true);

    const d = ctx.buildScopeBootstrapData('main');
    const boot = [...(d.scopeConstraints ?? []), d.scopeSummary ?? ''].join('\n');
    assert.match(boot, /日报必须用甲模板/);
    assert.match(boot, /工单必须用甲模板/);
    assert.match(boot, /kith_context_expand/);
    s.close();
  } finally {
    try { fs.rmSync(ws2, { recursive: true, force: true }); } catch {}
  }
});

