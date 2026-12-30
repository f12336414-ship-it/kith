import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SkillLoader } from '../dist/adapters/capabilities/skill-loader.js';
import { ModelProviderEngine } from '../dist/adapters/engines/llm/model-provider-engine.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseFrontmatter } from '../dist/domain/memory/frontmatter.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamActivityTracker } from '../dist/runtime/workstreams/workstream-activity.js';
import { WorkstreamRuntime } from '../dist/runtime/workstreams/workstream-runtime.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p4-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function makeWorkstreamHarness(ws) {
  const bus = new EventBus();
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  let rtRef = null;
  const proactive = new ProactiveEngine(
    store.proactive, mem, { notify: async () => {} }, bus, undefined,
    (w) => rtRef?.onWakeup(w) ?? false,
  );
  const skills = new SkillLoader(ws, parseFrontmatter);
  const activity = new WorkstreamActivityTracker({
    eventBus: bus, artifacts: store.artifacts, findWorkstreamByTaskId: (id) => store.workstreams.findSlugByTaskId?.(id) ?? null,
  });
  activity.start();
  const workstreams = new WorkstreamService({
    memory: mem, artifacts: store.artifacts, tasks, proactive, skills,
    workstreamRepo: store.workstreams, actionRepo: store.actions,
    monitorRepo: store.monitors, subscriptionRepo: store.subscriptions, eventRepo: store.events,
    activity, eventBus: bus,
  });
  const runtime = new WorkstreamRuntime({
    workspaceDir: ws, workstreams, activity, tasks, taskRepo: store.tasks, actionRepo: store.actions, verifications: store.verifications,
    monitors: store.monitors, subscriptions: store.subscriptions, events: store.events, proactive,
    schedule: store.schedule, proactiveRepo: store.proactive, messageRepo: store.messages,
    sandbox: { name: 'noop', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
    eventBus: bus, retryBaseMs: 15, halfOpenDelayMs: 60_000,
  });
  rtRef = runtime;
  runtime.start();
  const lifecycle = new TaskLifecycleService(store.tasks);
  return {
    bus, store, lifecycle, mem, tasks, workstreams, runtime,
    close: () => { runtime.dispose(); activity.dispose(); store.close(); },
  };
}

function makeMockOpenAiServer(capturedBodies) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { capturedBodies.push(JSON.parse(raw)); } catch {}
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const chunk = {
        id: `chatcmpl-${capturedBodies.length}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
        choices: [{ index: 0, delta: { content: '收到' }, finish_reason: null }],
      };
      const done = {
        id: `chatcmpl-${capturedBodies.length}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      res.write(`data: ${JSON.stringify(done)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/v1` });
    });
  });
}

test('P0: manual trigger on receipt_unavailable/effectStarted keeps needs_human_check across failure & restart and forces reconcile_readonly', async () => {
  await withTempDir(async (ws) => {
    const h = makeWorkstreamHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'pub-ops', title: 'Pub Ops', autonomy: 'full' });
      const { task: orig } = h.runtime.triggerStep('pub-ops', { source: 'user', actor: 'user', summary: 'Publish post' });
      const oClaim = h.lifecycle.claim(orig);
      h.lifecycle.markSideEffect(orig.id, oClaim.attempt.id);
      h.lifecycle.pauseForReview(orig.id, 'receipt_unavailable', { attemptId: oClaim.attempt.id, recovery: true });

      h.tasks.reconcileOnStartup();
      h.runtime.recoverInterruptedOnStartup();
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');

      // Simulate clicking "立即跑一轮" with empty summary
      const r1 = h.runtime.triggerStep('pub-ops', { source: 'user', actor: 'user', summary: '' });
      assert.equal(r1.accepted, true);
      assert.equal(r1.task.sideEffect, false);
      assert.equal(r1.task.capabilityCeiling?.readOnly, true);
      assert.equal(r1.task.capabilityCeiling?.denyPlatformWrites, true);
      const p1 = JSON.parse(r1.task.payloadJson);
      assert.equal(p1.recoveryMode, 'reconcile_readonly');
      assert.equal(p1.supersedesTaskId, orig.id);
      // Original must NOT be cancelled on enqueue!
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');

      // Simulate replacement failing -> original must still survive restart!
      const r1Claim = h.lifecycle.claim(r1.task);
      h.lifecycle.complete(r1.task.id, r1Claim.attempt.id, { taskId: r1.task.id, scopeId: 'ws:pub-ops', status: 'failed', summary: 'network down', finishedAt: new Date().toISOString() });
      h.tasks.reconcileOnStartup();
      h.runtime.recoverInterruptedOnStartup();
      const humanChecks = h.store.tasks.listActive().filter((t) => t.status === 'needs_human_check');
      assert.equal(humanChecks.length, 1);
      assert.equal(humanChecks[0].id, orig.id);

      // Second manual trigger completes cleanly -> without trusted evidence original stays needs_human_check; after user confirmation it cancels 1:1
      const r2 = h.runtime.triggerStep('pub-ops', { source: 'user', actor: 'user', summary: '' });
      assert.equal(r2.accepted, true);
      assert.equal(JSON.parse(r2.task.payloadJson).supersedesTaskId, orig.id);
      const r2Claim = h.lifecycle.claim(r2.task);
      const doneAt = new Date().toISOString();
      const r2Done = { taskId: r2.task.id, scopeId: 'ws:pub-ops', status: 'done', summary: 'reconciled ok', finishedAt: doneAt };
      h.lifecycle.complete(r2.task.id, r2Claim.attempt.id, r2Done);
      h.runtime.onTaskCompleted(r2.task, r2Done);
      await Promise.resolve();
      assert.equal(h.store.tasks.getById(orig.id).status, 'needs_human_check');
      const confirmed = h.runtime.confirmVerification('pub-ops', { taskId: orig.id, outcome: 'confirmed', note: 'verified live' });
      assert.equal(confirmed.settled, true);
      assert.equal(h.store.tasks.getById(orig.id).status, 'cancelled');
    } finally { h.close(); }
  });
});

test('P0: manual trigger with two interrupted loop tasks never bulk-cancels both and settles only the targeted task on done', async () => {
  await withTempDir(async (ws) => {
    const h = makeWorkstreamHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'dual-ops', title: 'Dual Ops', autonomy: 'full' });
      const tAppr = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Approval step', project: 'dual-ops', scopeId: 'ws:dual-ops',
        sideEffect: true, payload: { project: 'dual-ops', autonomy: 'full', trigger: { source: 'user', summary: 'appr' } },
      }).task;
      const tEff = h.tasks.dispatchTask({
        kind: 'workstream-step', title: 'Effect step', project: 'dual-ops', scopeId: 'ws:dual-ops',
        sideEffect: true, payload: { project: 'dual-ops', autonomy: 'full', trigger: { source: 'user', summary: 'eff' } },
      }).task;
      const aClaim = h.lifecycle.claim(tAppr);
      h.lifecycle.pauseForReview(tAppr.id, 'approval_interrupted', { attemptId: aClaim.attempt.id, recovery: true });
      const eClaim = h.lifecycle.claim(tEff);
      h.lifecycle.markSideEffect(tEff.id, eClaim.attempt.id);
      h.lifecycle.pauseForReview(tEff.id, 'receipt_unavailable', { attemptId: eClaim.attempt.id, recovery: true });

      const trig = h.runtime.triggerStep('dual-ops', { source: 'user', actor: 'user', summary: '' });
      assert.equal(trig.accepted, true);
      const p = JSON.parse(trig.task.payloadJson);
      assert.equal(p.recoveryMode, 'reconcile_readonly');
      assert.equal(p.supersedesTaskId, tEff.id);
      assert.equal(trig.task.sideEffect, false);
      // Neither task is cancelled on enqueue
      assert.equal(h.store.tasks.getById(tAppr.id).status, 'needs_human_check');
      assert.equal(h.store.tasks.getById(tEff.id).status, 'needs_human_check');

      const trigClaim = h.lifecycle.claim(trig.task);
      const doneAt = new Date().toISOString();
      const trigDone = { taskId: trig.task.id, scopeId: 'ws:dual-ops', status: 'done', summary: 'checked', finishedAt: doneAt };
      h.lifecycle.complete(trig.task.id, trigClaim.attempt.id, trigDone);
      h.runtime.onTaskCompleted(trig.task, trigDone);
      await Promise.resolve();
      assert.equal(h.store.tasks.getById(tEff.id).status, 'needs_human_check');
      h.runtime.confirmVerification('dual-ops', { taskId: tEff.id, outcome: 'confirmed', note: 'verified live' });
      assert.equal(h.store.tasks.getById(tEff.id).status, 'cancelled');
      assert.equal(h.store.tasks.getById(tAppr.id).status, 'needs_human_check');
    } finally { h.close(); }
  });
});

test('P1: warm-session reversal via real ModelProviderEngine never retains stale (Highest Priority) rule in history', async () => {
  await withTempDir(async (ws) => {
    const captured = [];
    const { server, baseUrl } = await makeMockOpenAiServer(captured);
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      storage.messages.saveScopeContext({
        scopeId: 'main',
        constraints: ['[msg:u1] 日报用A方案', '[msg:u1] 周报用B方案'],
        summaryText: '覆盖范围: 2026-12-20 10:00 ~ 2026-12-20 10:10 (6 条历史消息)\n- [u1 | 用户 | 12-20 10:00] 日报用A方案，周报用B方案',
        updatedAt: new Date().toISOString(),
      });
      const engine = new ModelProviderEngine(
        { provider: 'openai_compatible', baseUrl, model: 'mock-model', apiKeySecretName: 'MOCK_KEY' },
        { get: () => 'test-key' },
        [],
      );
      const lane = new ChatLane({
        chatRoDir: ws,
        engine,
        capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ name: 'kith', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }) },
        memory: { readCore: () => '', listLessons: () => [] },
        tasks: { listActiveTasks: () => [] },
        billing: { record: () => {}, summarize: () => ({}) },
        messageRepo: storage.messages,
        maintenance: storage.maintenance,
        eventBus: new EventBus(),
      });

      await lane.sendMessage('你好', { scopeId: 'main' });
      await lane.sendMessage('日报改用C方案', { scopeId: 'main' });
      await lane.sendMessage('生成今天的日报', { scopeId: 'main' });
      await lane.dispose();

      assert.equal(captured.length, 3);
      const serializeMsgs = (body) => JSON.stringify(body.messages ?? []);
      const turn1 = serializeMsgs(captured[0]);
      const turn2 = serializeMsgs(captured[1]);
      const turn3 = serializeMsgs(captured[2]);

      assert.ok(turn1.includes('日报用A方案'), 'Turn 1 sees current A rule ephemerally');
      assert.ok(!turn2.includes('日报用A方案'), `Turn 2 must not contain stale A anywhere, got: ${turn2}`);
      assert.ok(turn2.includes('周报用B方案'), 'Turn 2 keeps unrelated B rule');
      assert.ok(turn2.includes('日报改用C方案'), 'Turn 2 carries new C rule');
      assert.ok(!turn3.includes('日报用A方案'), `Turn 3 must not contain stale A anywhere, got: ${turn3}`);
      assert.ok(turn3.includes('周报用B方案'), 'Turn 3 keeps unrelated B rule');
      assert.ok(turn3.includes('Active Scope Constraints (Highest Priority)'), 'Turn 3 includes ephemeral constraint section');
      assert.ok(turn3.includes('日报改用C方案'), 'Turn 3 keeps C rule');
    } finally {
      storage.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('P2: 12 active tasks with 124-char titles only exclude exact rendered IDs matching coreMemoryTokens budget', async () => {
  await withTempDir(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const longSuffix = '这是一段用于模拟超长中文任务标题的固定描述内容'.repeat(5).slice(0, 114);
      const approvalTask = {
        id: 'task_long_appr', kind: 'research', title: `审批待确认_${longSuffix}`, queueProfile: 'workspace',
        status: 'waiting_approval', idempotencyKey: 'i_appr', sideEffect: false, effectStarted: false,
        scopeId: 'main', payload: {}, createdAt: '2026-12-20T01:00:00.000Z', updatedAt: '2026-12-20T01:00:00.000Z',
      };
      const hcTasks = Array.from({ length: 11 }, (_, i) => ({
        id: `task_long_hc_${String(i + 1).padStart(2, '0')}`, kind: 'research', title: `待核对任务${String(i + 1).padStart(2, '0')}_${longSuffix}`,
        queueProfile: 'workspace', status: 'needs_human_check', idempotencyKey: `i_hc_${i}`, sideEffect: false, effectStarted: false,
        scopeId: 'main', payload: {}, createdAt: `2026-12-20T02:${String(i).padStart(2, '0')}:00.000Z`, updatedAt: `2026-12-20T02:${String(i).padStart(2, '0')}:00.000Z`,
      }));
      const allTasks = [...hcTasks, approvalTask];
      const seenExcluded = [];
      const payloads = [];
      const lane = new ChatLane({
        chatRoDir: ws,
        engine: {
          name: 'mock:llm',
          createSession: async () => ({
            sessionId: 'sess_long',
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

      await lane.sendMessage('继续', { scopeId: 'main' });
      await lane.dispose();

      const renderedIds = allTasks.filter((t) => payloads[0].includes(t.id)).map((t) => t.id).sort();
      const excludedIds = [...seenExcluded[0]].sort();
      assert.ok(renderedIds.length < 12, `expected long titles to truncate below 12 tasks, got ${renderedIds.length}`);
      assert.ok(renderedIds.includes('task_long_appr'), 'waiting_approval task must be rendered first');
      assert.deepEqual(excludedIds, renderedIds, 'excludeTaskIds must match the exact rendered task IDs');
    } finally {
      storage.close();
    }
  });
});

test('P0 pass5 (PROBE A): failed reconcile_readonly with ECONNRESET stays read-only and never escalates to full/transient', async () => {
  await withTempDir(async (ws) => {
    const h = makeWorkstreamHarness(ws);
    try {
      h.workstreams.createWorkstream({ slug: 'esc-ws', title: 'Esc WS', autonomy: 'full' });
      const { task: orig } = h.runtime.triggerStep('esc-ws', { source: 'user', actor: 'user', summary: 'publish post' });
      const oClaim = h.lifecycle.claim(orig);
      h.lifecycle.markSideEffect(orig.id, oClaim.attempt.id);
      h.tasks.reconcileOnStartup();
      h.runtime.recoverInterruptedOnStartup();

      const rec1 = h.workstreams.getWorkstream('esc-ws').recentRuns[0];
      assert.equal(JSON.parse(rec1.payloadJson).recoveryMode, 'reconcile_readonly');
      const rec1Claim = h.lifecycle.claim(rec1);
      const f1 = { taskId: rec1.id, scopeId: 'ws:esc-ws', status: 'failed', summary: 'ECONNRESET during reconcile', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(rec1.id, rec1Claim.attempt.id, f1);
      h.runtime.onTaskCompleted(h.store.tasks.getById(rec1.id), f1, '');

      const pending1 = h.store.schedule.pendingActions().filter((a) => a.slug === 'esc-ws');
      assert.equal(pending1.length, 1);
      const p1 = JSON.parse(pending1[0].payloadJson);
      assert.equal(p1.recoveryMode, 'reconcile_readonly');
      assert.equal(p1.autonomyLimit, 'manual');

      // After retryCount reaches 2, must circuit_open(effect_started) with NO half_open
      const r2 = h.runtime.triggerStep('esc-ws', { source: 'retry', recoveryMode: 'reconcile_readonly', autonomyLimit: 'manual', retryCount: 2, summary: 'final read-only check' });
      assert.equal(r2.accepted, true);
      assert.equal(r2.task.sideEffect, false);
      const r2Claim = h.lifecycle.claim(r2.task);
      const f2 = { taskId: r2.task.id, scopeId: 'ws:esc-ws', status: 'failed', summary: 'ECONNRESET again', finishedAt: new Date().toISOString() };
      h.lifecycle.complete(r2.task.id, r2Claim.attempt.id, f2);
      h.runtime.onTaskCompleted(h.store.tasks.getById(r2.task.id), f2, '');
      assert.equal(h.store.schedule.getCircuit('esc-ws')?.reason, 'effect_started');
      assert.equal(h.store.schedule.pendingActions().filter((a) => a.slug === 'esc-ws' && a.key.startsWith('half_open:')).length, 0);
    } finally { h.close(); }
  });
});

test('P1 pass5 (PROBE B/C/D): waitFor=user persists until done settlement, and non-loop effectStarted forces reconcile_readonly', async () => {
  await withTempDir(async (ws) => {
    const h = makeWorkstreamHarness(ws);
    try {
      // PROBE B/C
      h.workstreams.createWorkstream({ slug: 'wait-ws', title: 'Wait WS', autonomy: 'full' });
      const { task: tEff } = h.runtime.triggerStep('wait-ws', { source: 'user', actor: 'user', summary: 'pub' });
      const eClaim = h.lifecycle.claim(tEff);
      h.lifecycle.markSideEffect(tEff.id, eClaim.attempt.id);
      h.lifecycle.pauseForReview(tEff.id, 'receipt_unavailable', { attemptId: eClaim.attempt.id, recovery: true });
      h.workstreams.updateWorkstream('wait-ws', { waitFor: 'user', waitReason: '回执缺失待核对' });

      const retry1 = h.runtime.triggerStep('wait-ws', { source: 'user', actor: 'user', summary: '' });
      assert.equal(retry1.accepted, true);
      assert.equal(h.workstreams.getWorkstream('wait-ws').waitFor, 'user');
      const r1Claim = h.lifecycle.claim(retry1.task);
      const doneAt = new Date().toISOString();
      const retryDone = { taskId: retry1.task.id, scopeId: 'ws:wait-ws', status: 'done', summary: 'reconciled', finishedAt: doneAt };
      h.lifecycle.complete(retry1.task.id, r1Claim.attempt.id, retryDone);
      h.runtime.onTaskCompleted(retry1.task, retryDone);
      await Promise.resolve();
      assert.equal(h.store.tasks.getById(tEff.id).status, 'needs_human_check');
      assert.equal(h.workstreams.getWorkstream('wait-ws').waitFor, 'user');
      h.runtime.confirmVerification('wait-ws', { taskId: tEff.id, outcome: 'confirmed', note: 'verified live' });
      assert.equal(h.store.tasks.getById(tEff.id).status, 'cancelled');
      assert.equal(h.workstreams.getWorkstream('wait-ws').waitFor ?? null, null);

      // PROBE D
      h.workstreams.createWorkstream({ slug: 'mix-ws', title: 'Mix WS', autonomy: 'full' });
      const tLoop = h.tasks.dispatchTask({ kind: 'workstream-step', title: 'Loop', project: 'mix-ws', scopeId: 'ws:mix-ws', sideEffect: true, payload: { project: 'mix-ws', autonomy: 'full' } }).task;
      const tRes = h.tasks.dispatchTask({ kind: 'research', title: 'Res', project: 'mix-ws', scopeId: 'ws:mix-ws', sideEffect: true, payload: { project: 'mix-ws' } }).task;
      const lClaim = h.lifecycle.claim(tLoop); h.lifecycle.pauseForReview(tLoop.id, 'approval_interrupted', { attemptId: lClaim.attempt.id, recovery: true });
      const resClaim = h.lifecycle.claim(tRes); h.lifecycle.markSideEffect(tRes.id, resClaim.attempt.id); h.lifecycle.pauseForReview(tRes.id, 'receipt_unavailable', { attemptId: resClaim.attempt.id, recovery: true });
      const m = h.runtime.triggerStep('mix-ws', { source: 'user', actor: 'user', summary: '' });
      assert.equal(m.accepted, true);
      assert.equal(m.task.sideEffect, false);
      assert.equal(JSON.parse(m.task.payloadJson).recoveryMode, 'reconcile_readonly');
    } finally { h.close(); }
  });
});

test('P0 pass5: spaced Chinese constraint compaction + warm reversal via real ModelProviderEngine', async () => {
  await withTempDir(async (ws) => {
    const captured = [];
    const { server, baseUrl } = await makeMockOpenAiServer(captured);
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const ctxMgr = new ChatContextManager({
        messageRepo: storage.messages,
        maintenance: storage.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 120, compactTriggerChars: 180 },
      });
      const baseMs = Date.now() - 60_000;
      const mk = (id, content, s) => ({
        id, sessionId: 's_sp', scopeId: 'main', role: 'user', content,
        createdAt: new Date(baseMs + s * 1000).toISOString(),
      });
      storage.messages.append(mk('u1', '日报用 A 方案，周报用 B 方案', 1));
      for (let i = 1; i <= 6; i += 1) storage.messages.append(mk(`pad_${i}`, `常规确认第 ${i} 轮接口状态正常`, 10 + i));
      ctxMgr.compactScope('main', true);

      const engine = new ModelProviderEngine(
        { provider: 'openai_compatible', baseUrl, model: 'mock-model', apiKeySecretName: 'MOCK_KEY' },
        { get: () => 'test-key' },
        [],
      );
      const lane = new ChatLane({
        chatRoDir: ws,
        engine,
        contextManager: ctxMgr,
        capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ name: 'kith', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }) },
        memory: { readCore: () => '', listLessons: () => [] },
        tasks: { listActiveTasks: () => [] },
        billing: { record: () => {}, summarize: () => ({}) },
        messageRepo: storage.messages,
        maintenance: storage.maintenance,
        eventBus: new EventBus(),
      });

      await lane.sendMessage('你好', { scopeId: 'main' });
      await lane.sendMessage('日报改用 C 方案', { scopeId: 'main' });
      await lane.sendMessage('生成今天的日报', { scopeId: 'main' });
      await lane.dispose();

      assert.equal(captured.length, 3);
      const turn1 = JSON.stringify(captured[0].messages ?? []);
      const turn2 = JSON.stringify(captured[1].messages ?? []);
      const turn3 = JSON.stringify(captured[2].messages ?? []);
      assert.ok(turn1.includes('日报用 A 方案'), `Turn 1 must extract spaced constraint, got: ${turn1}`);
      assert.ok(turn1.includes('周报用 B 方案'), `Turn 1 must extract spaced constraint B, got: ${turn1}`);
      assert.ok(!turn2.includes('日报用 A 方案'), `Turn 2 must evict spaced A everywhere, got: ${turn2}`);
      assert.ok(turn2.includes('周报用 B 方案') && turn2.includes('日报改用 C 方案'));
      assert.ok(!turn3.includes('日报用 A 方案'), `Turn 3 must evict spaced A everywhere, got: ${turn3}`);
      assert.ok(turn3.includes('周报用 B 方案') && turn3.includes('日报改用 C 方案'));
    } finally {
      storage.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
