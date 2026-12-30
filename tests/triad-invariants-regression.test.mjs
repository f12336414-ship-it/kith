import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { extractTopicWithoutRelativeDate, isTaskContinuationIntent } from '../dist/runtime/memory/recall-continuation.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { clearCircuitOnWorkstreamRecovery, recoverInterruptedWorkstreams } from '../dist/runtime/workstreams/workstream-startup-recovery.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-inv-'));
  return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function makeTask(id, status, opts = {}) {
  return {
    id,
    kind: opts.kind ?? 'research',
    title: opts.title ?? id,
    queueProfile: 'workspace',
    status,
    idempotencyKey: `idem:${id}`,
    sideEffect: Boolean(opts.effectStarted),
    effectStarted: Boolean(opts.effectStarted),
    scopeId: opts.scopeId ?? 'ws:ops',
    payload: opts.payload ?? { project: 'ops' },
    createdAt: opts.createdAt ?? '2026-12-20T10:00:00.000Z',
    updatedAt: opts.updatedAt ?? '2026-12-20T10:00:00.000Z',
    ...(opts.humanCheckReason ? { humanCheckReason: opts.humanCheckReason } : {}),
  };
}

test('task recovery: unrelated research completion keeps parallel needs_human_check tasks & waitFor=user; explicit supersedesTaskId cancels only named task', async () => {
  await withTempWs(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const bus = new EventBus();
      const mem = new MemoryService(ws, storage.memory, bus, false);
      mem.init();
      const taskSvc = new TaskStoreService(storage.tasks, bus, undefined, storage.approvals);
      const proactive = new ProactiveEngine(storage.proactive, mem, { notify: async () => {} }, bus);
      const skills = new SkillLoader(ws, parseFrontmatter);
      const activity = new WorkstreamActivityTracker({ eventBus: bus, artifacts: storage.artifacts, findWorkstreamByTaskId: (id) => storage.workstreams.findSlugByTaskId?.(id) ?? null });
      const wsSvc = new WorkstreamService({
        memory: mem, artifacts: storage.artifacts, tasks: taskSvc, proactive, skills,
        workstreamRepo: storage.workstreams, actionRepo: storage.actions,
        monitorRepo: storage.monitors, subscriptionRepo: storage.subscriptions,
        eventRepo: storage.events, activity, eventBus: bus,
      });
      wsSvc.createWorkstream({ slug: 'ops', title: 'Ops', autonomy: 'full', platforms: [] });
      wsSvc.updateWorkstream('ops', { waitFor: 'user', waitReason: 'approval interrupted' });
      const weekly = taskSvc.dispatchTask({ kind: 'research', title: '保存周报', project: 'ops', scopeId: 'ws:ops', sideEffect: true, payload: { project: 'ops' } }, undefined, { origin: 'user_workstream' }).task;
      const monthly = taskSvc.dispatchTask({ kind: 'research', title: '生成月报', project: 'ops', scopeId: 'ws:ops', sideEffect: true, payload: { project: 'ops' } }, undefined, { origin: 'user_workstream' }).task;
      const unrelated = taskSvc.dispatchTask({ kind: 'research', title: '查询本月页面访问情况', project: 'ops', scopeId: 'ws:ops', sideEffect: false, payload: { project: 'ops' } }, undefined, { origin: 'user_workstream' }).task;
      const lifecycle = new TaskLifecycleService(storage.tasks);
      const finishAndGetReceipt = (t) => {
        const c = lifecycle.claim(t);
        const receipt = { taskId: t.id, scopeId: 'ws:ops', status: 'done', summary: 'ok', finishedAt: new Date().toISOString() };
        lifecycle.complete(t.id, c.attempt.id, receipt);
        return receipt;
      };
      const wClaim = lifecycle.claim(weekly);
      lifecycle.pauseForReview(weekly.id, 'approval_interrupted', { attemptId: wClaim.attempt.id, recovery: true });
      const mClaim = lifecycle.claim(monthly);
      lifecycle.pauseForReview(monthly.id, 'crash_interrupted', { attemptId: mClaim.attempt.id, recovery: true });
      const unrelatedReceipt = finishAndGetReceipt(unrelated);

      const deps = { workstreams: wsSvc, taskRepo: storage.tasks, schedule: storage.schedule, enqueueTask: () => { throw new Error('unexpected enqueue'); } };
      clearCircuitOnWorkstreamRecovery(unrelatedReceipt, deps);
      assert.equal(storage.tasks.getById(weekly.id).status, 'needs_human_check');
      assert.equal(storage.tasks.getById(monthly.id).status, 'needs_human_check');
      assert.equal(wsSvc.getWorkstream('ops').waitFor, 'user');

      recoverInterruptedWorkstreams(deps, []);
      assert.equal(storage.tasks.getById(weekly.id).status, 'needs_human_check');
      assert.equal(storage.tasks.getById(monthly.id).status, 'needs_human_check');
      assert.equal(wsSvc.getWorkstream('ops').waitFor, 'user');

      // Explicit supersession of ONLY weekly clears weekly, keeps monthly and waitFor='user'
      const repWeekly = taskSvc.dispatchTask({ kind: 'research', title: '重跑周报', project: 'ops', scopeId: 'ws:ops', sideEffect: false, payload: { project: 'ops', supersedesTaskId: weekly.id } }, undefined, { origin: 'user_workstream' }).task;
      clearCircuitOnWorkstreamRecovery(finishAndGetReceipt(repWeekly), deps);
      assert.equal(storage.tasks.getById(weekly.id).status, 'cancelled');
      assert.equal(storage.tasks.getById(monthly.id).status, 'needs_human_check');
      assert.equal(wsSvc.getWorkstream('ops').waitFor, 'user');

      // Explicit supersession of monthly leaves zero needs_human_check -> unlocks waitFor
      const repMonthly = taskSvc.dispatchTask({ kind: 'research', title: '重跑月报', project: 'ops', scopeId: 'ws:ops', sideEffect: false, payload: { project: 'ops', supersedesTaskId: monthly.id } }, undefined, { origin: 'user_workstream' }).task;
      clearCircuitOnWorkstreamRecovery(finishAndGetReceipt(repMonthly), deps);
      assert.equal(storage.tasks.getById(monthly.id).status, 'cancelled');
      assert.equal(wsSvc.getWorkstream('ops').waitFor ?? null, null);
    } finally {
      storage.close();
    }
  });
});

test('warm-turn ChatLane re-ranks 17 compacted constraints per turn without accumulating them in historyPayload', async () => {
  await withTempWs(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const rule = '后续所有招聘纪要必须匿名处理候选人姓名';
      const constraints = [rule, ...Array.from({ length: 16 }, (_, i) => `常规文档规则 #${i + 1}：所有技术周报统一保留版本变更清单和回滚说明以及风险等级字段`)];
      storage.messages.saveScopeContext({ scopeId: 'main', constraints, summaryText: '', updatedAt: new Date().toISOString() });

      const calls = [];
      const lane = new ChatLane({
        chatRoDir: ws,
        engine: {
          name: 'mock:llm',
          createSession: async () => ({
            sessionId: 'sess_warm_c',
            prompt: async (payload, _cb, _att, opts) => {
              calls.push({ payload, historyText: opts?.historyText });
              return { text: '收到', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
            },
            cancel: async () => {},
            close: async () => {},
          }),
          dispose: async () => {},
        },
        capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ name: 'kith', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }) },
        memory: { readCore: () => '', listLessons: () => [] },
        tasks: { listActiveTasks: () => [] },
        billing: { record: () => {}, summarize: () => ({}) },
        messageRepo: storage.messages,
        maintenance: storage.maintenance,
        eventBus: new EventBus(),
      });

      await lane.sendMessage('你好', { scopeId: 'main' });
      await lane.sendMessage('整理招聘纪要', { scopeId: 'main' });
      await lane.sendMessage('今天天气不错', { scopeId: 'main' });
      await lane.dispose();

      assert.ok(calls[1].payload.includes('匿名处理候选人姓名'), 'warm turn on topic switch must inject matching constraint');
      assert.ok(!calls[1].historyText.includes('匿名处理候选人姓名'), 'ephemeral warm constraint must not enter historyPayload');
      assert.ok(!calls[2].historyText.includes('匿名处理候选人姓名'));
    } finally {
      storage.close();
    }
  });
});

test('13 active tasks with earliest waiting_approval are never starved on cold or warm turns, and excludeTaskIds matches rendered slice only', async () => {
  await withTempWs(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const approvalTask = makeTask('task_approval_01', 'waiting_approval', { title: '发布审批待确认', scopeId: 'main', createdAt: '2026-12-20T01:00:00.000Z' });
      const others = Array.from({ length: 12 }, (_, i) => makeTask(`task_q_${i + 1}`, i < 4 ? 'running' : 'queued', { title: `队列任务 ${i + 1}`, scopeId: 'main', createdAt: `2026-12-20T0${i < 9 ? i + 2 : 9}:00:00.000Z` }));
      // Deliberately put waiting_approval LAST so unsorted slicing drops it.
      const allTasks = [...others, approvalTask];
      const seenExcluded = [];
      const payloads = [];
      const lane = new ChatLane({
        chatRoDir: ws,
        engine: {
          name: 'mock:llm',
          createSession: async () => ({
            sessionId: 'sess_13',
            prompt: async (payload) => { payloads.push(payload); return { text: '好的', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 }; },
            cancel: async () => {},
            close: async () => {},
          }),
          dispose: async () => {},
        },
        capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ name: 'kith', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }) },
        memory: { readCore: () => '', listLessons: () => [] },
        tasks: { listActiveTasks: () => allTasks },
        billing: { record: () => {}, summarize: () => ({}) },
        messageRepo: storage.messages,
        maintenance: storage.maintenance,
        eventBus: new EventBus(),
        memoryRecall: {
          recallForChatTurn: async (req) => { seenExcluded.push(req.excludeTaskIds ?? []); return null; },
          clearSession: () => {},
          clearAll: () => {},
        },
      });

      await lane.sendMessage('汇报进度', { scopeId: 'main' });
      await lane.sendMessage('再汇报一下', { scopeId: 'main' });
      await lane.dispose();

      assert.ok(payloads[0].includes('task_approval_01'), 'cold bootstrap must include waiting_approval task');
      assert.ok(payloads[1].includes('task_approval_01'), 'warm turn envelope must include waiting_approval task');
      assert.equal(seenExcluded[0].length, 12, 'cold excludeTaskIds must contain only rendered 12 tasks');
      assert.equal(seenExcluded[1].length, 8, 'warm excludeTaskIds must contain only rendered 8 tasks');
      assert.ok(seenExcluded[0].includes('task_approval_01'));
      assert.ok(!seenExcluded[0].includes('task_q_12'));
    } finally {
      storage.close();
    }
  });
});

test('continuation extracts clean topic, forwards preferTaskEvents, and fails closed without raw timeline fallback', async () => {
  assert.equal(extractTopicWithoutRelativeDate('继续做上周的面试任务'), '面试');
  assert.equal(isTaskContinuationIntent('继续做上周的面试任务'), true);
  assert.equal(isTaskContinuationIntent('接着做上周任务'), true);

  const calls = [];
  let timelineCalls = 0;
  const bridge = new MemoryRecallBridge({
    client: {
      recall: async (req) => {
        calls.push(req);
        return { items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [] };
      },
      timeline: async () => { timelineCalls += 1; return { events: [] }; },
    },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, baseUrl: 'http://127.0.0.1:3199' }),
    now: () => new Date('2026-12-27T10:00:00.000Z'),
  });

  await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_inv1', query: '继续做上周的面试任务', isWarmSession: false });
  assert.equal(calls[0].query, '面试');
  assert.equal(calls[0].preferTaskEvents, true);
  assert.ok(calls[0].occurredFrom && calls[0].occurredTo);
  assert.equal(timelineCalls, 0);

  await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_inv2', query: '接着做上周任务', isWarmSession: false });
  assert.equal(calls[calls.length - 1].query, '');
  assert.equal(calls[calls.length - 1].preferTaskEvents, true);
  assert.equal(timelineCalls, 0);

  const failingBridge = new MemoryRecallBridge({
    client: {
      recall: async () => { throw new Error('recall down'); },
      timeline: async () => { timelineCalls += 1; return { events: [{ eventId: 'ev_leak', body: '允许自动发布到 CSDN', occurredAt: '2026-12-20T10:00:00Z' }] }; },
    },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, baseUrl: 'http://127.0.0.1:3199' }),
    now: () => new Date('2026-12-27T10:00:00.000Z'),
  });
  const out = await failingBridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_fail', query: '接着做上周任务', isWarmSession: false });
  assert.equal(out, null);
  assert.equal(timelineCalls, 0);

  // Red-team F2: malformed recall response must fail closed (return null, never throw TypeError).
  const malformedBridge = new MemoryRecallBridge({
    client: {
      recall: async () => ({ nonsense: true }),
      timeline: async () => { timelineCalls += 1; return { events: [] }; },
    },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, baseUrl: 'http://127.0.0.1:3199' }),
    now: () => new Date('2026-12-27T10:00:00.000Z'),
  });
  const badOut = await malformedBridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_bad', query: '接着做上周任务', isWarmSession: false });
  assert.equal(badOut, null);
  assert.equal(timelineCalls, 0);

  for (const badPayload of [
    { items: [null, undefined, 1], recentUnextractedEvents: [null], activeConstraints: [null] },
    { items: [{ id: 'a' }], recentUnextractedEvents: [{}], activeConstraints: [{}] },
  ]) {
    const deepBad = new MemoryRecallBridge({
      client: { recall: async () => badPayload, timeline: async () => { timelineCalls += 1; return { events: [] }; } },
      getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, baseUrl: 'http://127.0.0.1:3199' }),
      now: () => new Date('2026-12-27T10:00:00.000Z'),
    });
    assert.equal(await deepBad.recallForChatTurn({ scopeId: 'main', sessionId: 's_deep', query: '接着做上周任务', isWarmSession: false }), null);
    assert.equal(timelineCalls, 0);
  }
});
