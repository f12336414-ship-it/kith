import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-audit11-'));
  return Promise.resolve(fn(dir)).finally(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); } catch {}
  });
}

test('orphaned resource locks clear on startup reconciliation and cancelTask of needs_human_check task', async () => {
  await withTemp(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const s1 = createSqliteStorage(dbPath, ws);
    const locks1 = new ResourceLockManager(s1.locks);
    const tasks1 = new TaskStoreService(s1.tasks, new EventBus(), undefined, s1.approvals, undefined, { locks: locks1 });
    const { task: taskA } = tasks1.dispatchTask({
      kind: 'research', title: 'Locked task A', sideEffect: true, resourceKeys: ['browser:default', 'project:csdn'], payload: {},
    });
    assert.equal(locks1.acquire(taskA.id, ['browser:default', 'project:csdn']).acquired, true);
    new TaskLifecycleService(s1.tasks).claim(taskA);
    // Simulate SIGKILL leaving dead lock rows behind
    s1.close();

    const s2 = createSqliteStorage(dbPath, ws);
    const bus2 = new EventBus();
    const locks2 = new ResourceLockManager(s2.locks);
    const tasks2 = new TaskStoreService(s2.tasks, bus2, undefined, s2.approvals, undefined, { locks: locks2 });
    const rec = tasks2.reconcileOnStartup();
    assert.deepEqual(rec.needsCheckIds, [taskA.id]);
    assert.equal(locks2.listActive().length, 0);

    const { task: taskB } = tasks2.dispatchTask({
      kind: 'research', title: 'Recovery task B', sideEffect: false, forceRerun: true,
      resourceKeys: ['browser:default', 'project:csdn'], payload: {},
    });
    assert.equal(locks2.acquire(taskB.id, ['browser:default', 'project:csdn']).acquired, true);
    locks2.releaseAll(taskB.id);

    // Also verify manual cancelTask releases stale lock on a non-running task
    assert.equal(locks2.acquire(taskA.id, ['browser:default']).acquired, true);
    const fakeLocks = new ResourceLockManager(s2.locks);
    const lane = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:s2.localConstraints}).checkAction(i)},
      workspaceDir: ws, taskRepo: s2.tasks, approvalRepo: s2.approvals, locks: fakeLocks,
      sandbox: { name: 'mock', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      memory: { listLessons: () => [], upsertLesson: () => {}, readCore: () => '' },
      notifier: { async notify() {} }, eventBus: bus2,
      engine: { name: 'mock', async createSession() { throw new Error('unused'); }, async dispose() {} },
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', type: 'http', url: 'http://127.0.0.1:1' }) },
      externalMcps: { getServersForLane: () => [] }, skills: { list: () => [] },
      messageRepo: s2.messages, billing: { record: () => {} }, maintenance: s2.maintenance,
    });
    try {
      const res = await lane.cancelTask(taskA.id);
      assert.equal(res.cancelled, true);
      assert.equal(fakeLocks.listActive().length, 0);
    } finally {
      await lane.dispose();
      s2.close();
    }
  });
});

test('workstream startup recovery preserves needs_human_check when redispatch fails and downgrades effectStarted to reconcile_readonly', async () => {
  await withTemp(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const eventBus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, eventBus, false, () => false);
    memory.init();
    const tasks = new TaskStoreService(storage.tasks, eventBus, undefined, storage.approvals, undefined, {
      workstreams: storage.workstreams, schedulerControl: storage.schedulerControl,
    });
    const proactive = new ProactiveEngine(storage.proactive, memory, { async notify() {} }, eventBus);
    const workstreams = new WorkstreamService({
      memory, artifacts: storage.artifacts, tasks, proactive, skills: new SkillLoader(ws, parseFrontmatter),
      workstreamRepo: storage.workstreams, actionRepo: storage.actions,
      monitorRepo: storage.monitors, subscriptionRepo: storage.subscriptions,
      eventRepo: storage.events, messageRepo: storage.messages, eventBus,
    });
    workstreams.createWorkstream({ slug: 'fail-ws', title: 'Fail WS', autonomy: 'full' });
    workstreams.createWorkstream({ slug: 'eff-ws', title: 'Eff WS', autonomy: 'full' });
    const rt = new WorkstreamRuntime({
      workspaceDir: ws, workstreams, tasks, taskRepo: storage.tasks, actionRepo: storage.actions,
      monitors: storage.monitors, subscriptions: storage.subscriptions, events: storage.events,
      schedulerControl: storage.schedulerControl, proactive, messageRepo: storage.messages,
      schedule: storage.schedule, proactiveRepo: storage.proactive, eventBus,
      sandbox: { name: 'mock', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
    });
    try {
      const lifecycle = new TaskLifecycleService(storage.tasks);
      const { task: tFail } = rt.triggerStep('fail-ws', { source: 'user', actor: 'user', summary: 'Critical job' });
      lifecycle.claim(tFail);
      tasks.reconcileOnStartup();

      const origDispatch = tasks.dispatchTask.bind(tasks);
      tasks.dispatchTask = (input, once, trusted) => {
        if (input.project === 'fail-ws') throw new Error('model unavailable');
        return origDispatch(input, once, trusted);
      };
      const origWarn = console.warn;
      const warns = [];
      console.warn = (...args) => warns.push(args.join(' '));
      try {
        const recFail = rt.recoverInterruptedOnStartup();
        assert.deepEqual(recFail, []);
        assert.ok(warns.some((w) => w.includes('fail-ws') && w.includes('model unavailable')));
      } finally {
        console.warn = origWarn;
        tasks.dispatchTask = origDispatch;
      }
      assert.equal(storage.tasks.getById(tFail.id)?.status, 'needs_human_check');

      const { task: tEff } = rt.triggerStep('eff-ws', { source: 'user', actor: 'user', summary: 'Mutated job' });
      const effClaim = lifecycle.claim(tEff);
      lifecycle.markSideEffect(tEff.id, effClaim.attempt.id);
      tasks.reconcileOnStartup();

      const rec = rt.recoverInterruptedOnStartup();
      assert.ok(rec.includes('eff-ws'));
      assert.equal(storage.tasks.getById(tEff.id)?.status, 'needs_human_check');
      const nextEff = workstreams.getWorkstream('eff-ws').recentRuns[0];
      assert.equal(nextEff.sideEffect, false);
      assert.equal(nextEff.capabilityCeiling?.readOnly, true);
      assert.equal(JSON.parse(nextEff.payloadJson).recoveryMode, 'reconcile_readonly');
      assert.equal(JSON.parse(nextEff.payloadJson).supersedesTaskId, tEff.id);
    } finally {
      rt.dispose();
      proactive.dispose();
      workstreams.dispose();
      storage.close();
    }
  });
});

test('ChatLane warmUp() does not skip first-turn continuation recall and avoids triple task injection', async () => {
  await withTemp(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const eventBus = new EventBus();
    const memory = new MemoryService(ws, storage.memory, eventBus, false, () => true);
    memory.init();
    const tasks = new TaskStoreService(storage.tasks, eventBus);
    const { task: mainTask } = tasks.dispatchTask({ kind: 'research', title: 'Audit report task', scopeId: 'main', payload: {} });

    const seenRecall = [];
    const bridge = new MemoryRecallBridge({
      client: {
        recall: async () => ({ items: [{ targetKind: 'event', id: 'ev1', text: 'Previous SQLite decision', occurredAt: '2026-12-25T00:00:00Z' }], recentUnextractedEvents: [], suppressedStaleMemoryIds: [] }),
        timeline: async () => ({ events: [{ eventId: 'ev1', body: 'Previous SQLite decision', occurredAt: '2026-12-25T00:00:00Z' }] }),
      },
      getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800, maxItemsPerTurn: 5 }),
      listOpenTasks: (s) => storage.tasks.listActive().filter((t) => s === 'main' || t.scopeId === s).map((t) => ({ id: t.id, title: t.title, status: t.status, scopeId: t.scopeId, updatedAt: t.updatedAt })),
    });
    const sentPrompts = [];
    const chatLane = new ChatLane({
      chatRoDir: ws, workspaceDir: ws,
      engine: {
        name: 'acp:codex',
        async createSession({ scopeId }) {
          return {
            sessionId: `s_${scopeId}`, engine: 'acp:codex',
            async prompt(p) { sentPrompts.push(p); return { text: 'ok', stopReason: 'end_turn', durationMs: 1, model: 'm' }; },
            async cancel() {}, async close() {},
          };
        },
        async dispose() {},
      },
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', type: 'http', url: 'http://127.0.0.1:1' }) },
      memory, tasks, billing: { record: () => {} }, messageRepo: storage.messages, maintenance: storage.maintenance,
      eventBus, isMemoryServiceEnabled: () => true,
      memoryRecall: {
        recallForChatTurn: async (req) => {
          const out = await bridge.recallForChatTurn(req);
          seenRecall.push({ isWarmSession: req.isWarmSession, hasExclude: req.excludeTaskIds?.includes(mainTask.id) ?? false, out });
          return out;
        },
        clearSession: (id) => bridge.clearSession(id),
        clearAll: () => bridge.clearAll(),
      },
    });
    try {
      chatLane.warmUp('main');
      await new Promise((r) => setTimeout(r, 30));
      await chatLane.sendMessage('继续', { scopeId: 'main' });
      assert.equal(seenRecall[0]?.isWarmSession, false);
      assert.equal(seenRecall[0]?.hasExclude, true);
      assert.ok(seenRecall[0]?.out?.includes('Previous SQLite decision'));
      const occurrences = (sentPrompts[0] ?? '').split(mainTask.id).length - 1;
      assert.equal(occurrences, 1, `Expected mainTask once in Turn 1 prompt, got ${occurrences}`);
    } finally {
      await chatLane.dispose();
      storage.close();
    }
  });
});

test('MemoryRecallBridge reserves activeConstraints over large openTasks and tracks ACP Turn 1 budget/dedup', async () => {
  const openTasks = Array.from({ length: 5 }, (_, i) => ({
    id: `t_${i + 1}`,
    title: `任务${i + 1}_` + '整理跨平台发布台账与内容核验工作流步骤清单明细'.repeat(7),
    status: 'running', scopeId: 'ws:csdn-ops', updatedAt: '2026-12-26T10:00:00Z',
  }));
  const bridge = new MemoryRecallBridge({
    client: {
      recall: async () => ({
        items: [{ targetKind: 'memory', id: 'm1', text: 'History item', basis: 'user_explicit' }],
        activeConstraints: [{ targetKind: 'memory', id: 'cst_1', kind: 'constraint', text: '以后 CSDN 不要自动发布，必须人工审批', basis: 'user_explicit' }],
        recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
      }),
    },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
    listOpenTasks: () => openTasks,
  });
  const block = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_cst', query: '继续做未完成任务', isWarmSession: false, isAcpEngine: false });
  assert.ok(block && block.includes('不要自动发布'), 'activeConstraints must never be evicted by openTasks');
  assert.ok(block.length <= 1200);

  let turn = 0;
  const acpBridge = new MemoryRecallBridge({
    client: {
      recall: async () => {
        turn += 1;
        return {
          items: [{ targetKind: 'memory', id: turn <= 2 ? 'dup_1' : `big_${turn}`, text: turn <= 2 ? 'SQLite 单文件方案'.repeat(10) : 'A'.repeat(1000), basis: 'user_explicit' }],
          recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
        };
      },
    },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
  });
  const t1 = await acpBridge.recallForChatTurn({ scopeId: 'main', sessionId: 'acp_t1', query: '主库', isAcpEngine: true, isWarmSession: false });
  assert.ok(t1 && t1.includes('dup_1'));
  assert.equal(acpBridge.getSessionStats('acp_t1').totalChars, t1.length);
  const t2 = await acpBridge.recallForChatTurn({ scopeId: 'main', sessionId: 'acp_t1', query: '主库', isAcpEngine: true, isWarmSession: true });
  assert.equal(t2, null, 'Turn 2 must deduplicate memory injected on Turn 1');
  let total = t1.length;
  for (let i = 3; i <= 8; i += 1) {
    const out = await acpBridge.recallForChatTurn({ scopeId: 'main', sessionId: 'acp_t1', query: `q${i}`, isAcpEngine: true, isWarmSession: true });
    if (out) total += out.length;
  }
  assert.ok(total <= 4800, `ACP cumulative chars ${total} exceeded 4800`);
});

test('SqliteMemoryOutbox.resetStaleSending clears mid-crash sending leases immediately', async () => {
  await withTemp(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const s1 = createSqliteStorage(dbPath, ws);
    s1.outbox.setEnabledProvider(() => true);
    s1.messages.append({ id: 'm_crash', sessionId: 's1', scopeId: 'main', role: 'user', content: 'crash msg', createdAt: new Date().toISOString() });
    const t0 = Date.now();
    assert.equal(s1.outbox.claimPending(10, new Date(t0).toISOString()).length, 1);
    s1.close();

    const s2 = createSqliteStorage(dbPath, ws);
    s2.outbox.setEnabledProvider(() => true);
    assert.equal(s2.outbox.resetStaleSending(), 1);
    assert.equal(s2.outbox.claimPending(10, new Date(t0 + 1000).toISOString()).length, 1);
    s2.close();
  });
});
