import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/tasks/task-completion-coordinator.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { resolveMemoryServiceDist } from './helpers/memory-service-root.mjs';

const { startMemoryDaemon } = await import(resolveMemoryServiceDist('daemon.js'));
const { tokenizeForFts } = await import(resolveMemoryServiceDist('tokenizer.js'));

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-b4-'));
  return Promise.resolve(fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function evalWindowInTz(tz, isoNow, query = '上周') {
  const moduleUrl = pathToFileURL(path.resolve('dist/runtime/memory/recall-continuation.js')).href;
  const script = `import(${JSON.stringify(moduleUrl)}).then(m => console.log(JSON.stringify(m.resolveRelativeDateWindow(${JSON.stringify(query)}, new Date(${JSON.stringify(isoNow)})))))`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  }).trim();
  return JSON.parse(out);
}

test('Batch 4: resolveRelativeDateWindow handles Sun->Mon boundary under both Asia/Shanghai and UTC', () => {
  // 2026-12-27T16:30:00Z is Mon 2026-12-28 00:30 in Asia/Shanghai and Sun 2026-12-27 16:30 in UTC.
  const crossBoundaryIso = '2026-12-27T16:30:00.000Z';
  const targetDec18 = Date.parse('2026-12-18T10:00:00.000Z');
  const fixedDec25 = '2026-12-25T05:00:00.000Z';

  for (const tz of ['Asia/Shanghai', 'UTC']) {
    const fixedWin = evalWindowInTz(tz, fixedDec25, '上周');
    assert.ok(fixedWin && fixedWin.label === 'last_week', `${tz} fixed label`);
    assert.ok(
      Date.parse(fixedWin.fromIso) <= targetDec18 && targetDec18 <= Date.parse(fixedWin.toIso),
      `${tz} fixed 2026-12-25 window must include 2026-12-18: ${JSON.stringify(fixedWin)}`,
    );

    const boundaryWin = evalWindowInTz(tz, crossBoundaryIso, '上周');
    assert.ok(boundaryWin && boundaryWin.label === 'last_week', `${tz} boundary label`);
    const sevenDaysAgoMs = Date.parse(crossBoundaryIso) - 7 * 86_400_000;
    assert.ok(
      Date.parse(boundaryWin.fromIso) <= sevenDaysAgoMs && sevenDaysAgoMs <= Date.parse(boundaryWin.toIso),
      `${tz} Sun->Mon boundary must cover now-7d: ${JSON.stringify(boundaryWin)}`,
    );
  }

  // Distinct local weeks produce exact Monday-start ranges for Asia/Shanghai vs UTC.
  const shBoundary = evalWindowInTz('Asia/Shanghai', crossBoundaryIso, '上周');
  const utcBoundary = evalWindowInTz('UTC', crossBoundaryIso, '上周');
  assert.notEqual(shBoundary.fromIso, utcBoundary.fromIso, 'Sun/Mon split shifts ISO week start between UTC and Asia/Shanghai');
});

test('Batch 4: parallel 2->1->0 waiting_approval cancellations update warm ChatLane without manual reset', async () => {
  await withTempDir(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
    const prompts = [];
    const engine = {
      name: 'mock',
      async createSession() {
        return {
          sessionId: 'sess_parallel_cancel',
          engine: 'mock',
          async prompt(text) {
            prompts.push(text);
            return { text: '收到', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 };
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    const ctxMgr = new ChatContextManager({ messageRepo: store.messages, maintenance: store.maintenance, slots: DEFAULT_CONTEXT_SLOTS });
    const lane = new ChatLane({
      chatRoDir: ws, workspaceDir: ws, engine,
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith', command: 'noop', args: [] }) },
      memory: mem, tasks, billing: store.billing, messageRepo: store.messages,
      maintenance: store.maintenance, eventBus: bus, contextManager: ctxMgr,
    });
    const coord = new TaskCompletionCoordinator({
      eventBus: bus, outbox: store.tasks,
      deliverWorkerReceipt: () => {},
      sendSystemFollowup: async () => ({ reply: 'ok' }),
      deliverFallback: (receipt, raw) => deliverTaskFallback({ messageRepo: store.messages, eventBus: bus }, receipt, raw),
    });
    coord.start();

    try {
      const lifecycle = new TaskLifecycleService(store.tasks);
      const t1 = tasks.dispatchTask({ kind: 'research', title: '并行审批任务甲', scopeId: 'main', sideEffect: true, payload: {} }, undefined, { origin: 'user' }).task;
      const t2 = tasks.dispatchTask({ kind: 'research', title: '并行审批任务乙', scopeId: 'main', sideEffect: true, payload: {} }, undefined, { origin: 'user' }).task;
      const c1 = lifecycle.claim(t1);
      lifecycle.requestApproval(t1.id, c1.attempt.id);
      const c2 = lifecycle.claim(t2);
      lifecycle.requestApproval(t2.id, c2.attempt.id);

      await lane.sendMessage('查看待审批任务', { scopeId: 'main' });
      assert.ok(prompts[0].includes('并行审批任务甲') && prompts[0].includes('并行审批任务乙'), 'Turn 1 sees both waiting tasks');

      // Cancel #1 -> #2 remains visible, #1 disappears + cancellation notice arrives.
      lifecycle.cancel(t1.id, { receipt: { taskId: t1.id, status: 'cancelled', summary: 'Cancelled #1.', finishedAt: new Date().toISOString() } });
      bus.emit('task.cancelled', { taskId: t1.id, scopeId: 'main' });

      await lane.sendMessage('现在还有几个', { scopeId: 'main' });
      const activeSection1 = prompts[1].split('## Active Tasks')[1]?.split('\n## ')[0] ?? '';
      assert.ok(!activeSection1.includes('并行审批任务甲'), `Turn 2 active tasks still lists cancelled #1:\n${activeSection1}`);
      assert.ok(activeSection1.includes('并行审批任务乙'), `Turn 2 active tasks dropped live #2:\n${activeSection1}`);
      assert.ok(prompts[1].includes('已取消'), 'Turn 2 includes cancellation notice');

      // Cancel #2 -> 0 remaining, explicit empty active tasks.
      lifecycle.cancel(t2.id, { receipt: { taskId: t2.id, status: 'cancelled', summary: 'Cancelled #2.', finishedAt: new Date().toISOString() } });
      bus.emit('task.cancelled', { taskId: t2.id, scopeId: 'main' });

      await lane.sendMessage('再确认一次', { scopeId: 'main' });
      assert.ok(prompts[2].includes('## Active Tasks\n- (none)'), `Turn 3 must show empty active tasks:\n${prompts[2]}`);
      assert.ok(!prompts[2].includes('waiting_approval'), `Turn 3 must not retain stale waiting_approval:\n${prompts[2]}`);
    } finally {
      coord.dispose();
      await lane.dispose();
      store.close();
    }
  });
});

test('Batch 4: real HTTP 100k-row daemon + MemoryRecallBridge stays within 700ms across <=4k and >4k windows without blocking follow-ups', { timeout: 60_000 }, async () => {
  await withTempDir(async (memDir) => {
    const daemon = await startMemoryDaemon({ dataDir: memDir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000 });
    try {
      const ownerId = 'owner_b4_100k';
      const supTok = daemon.authStore.issueToken({ ownerId, role: 'supervisor-reader' }, 'sup').token;
      const store = daemon.store;
      store.ensureOwner(ownerId);

      const total = 100_000;
      const startMs = Date.parse('2025-01-01T00:00:00.000Z');
      const spanMs = Date.parse('2025-12-25T00:00:00.000Z') - startMs;
      const insE = store.db.prepare(
        `INSERT INTO events (event_id,owner_id,source_id,source_event_id,kind,actor,body,content_hash,occurred_at,recorded_at,seq,is_directive,sensitivity)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,0,'private')`,
      );
      const insC = store.db.prepare('INSERT INTO event_context (event_id,owner_id,work_id) VALUES (?,?,?)');
      const insF = store.db.prepare('INSERT INTO events_fts (event_id,owner_id,work_id,tokens) VALUES (?,?,?,?)');
      const tokInterview = tokenizeForFts('完成面试任务总结并整理回执');
      const tokTidy = tokenizeForFts('执行自动整理流程归档记录');
      const tokDaily = tokenizeForFts('日常日志记录构建耗时正常');

      store.db.exec('BEGIN IMMEDIATE;');
      for (let i = 0; i < total; i += 1) {
        const id = `evt_b4_${i}`;
        const occ = new Date(startMs + Math.floor((i / total) * spanMs)).toISOString();
        const isInterview = i % 37 === 0;
        const isTidy = i % 19 === 0;
        const body = isInterview ? `完成面试任务总结 #${i}` : isTidy ? `执行自动整理流程 #${i}` : `日常日志记录 #${i}`;
        const toks = isInterview ? tokInterview : isTidy ? tokTidy : tokDaily;
        const kind = isInterview ? 'task.receipt' : 'chat.user';
        insE.run(id, ownerId, 'bench', `s_${i}`, kind, 'system', body, `h_${i}`, occ, occ, i + 1);
        insC.run(id, ownerId, 'main');
        insF.run(id, ownerId, 'main', toks);
      }
      store.db.exec('COMMIT;');
      store.setEngineState(ownerId, { extractedThrough: total, indexedThrough: total });

      const client = new MemoryHttpClient({
        baseUrl: daemon.url,
        secrets: { get: (k) => (k === 'MEMORY_SUPERVISOR_TOKEN' ? supTok : undefined) },
      });
      const bridge = new MemoryRecallBridge({
        client: {
          recall: (req, opts) => client.recall({
            query: req.query, workHint: req.workHint, occurredFrom: req.occurredFrom, occurredTo: req.occurredTo,
            preferTaskEvents: req.preferTaskEvents, limit: req.limit, maxChars: req.maxChars,
          }, { role: 'supervisor' }, { signal: opts?.signal }),
          timeline: (req, opts) => client.timeline({
            workHint: req.workHint, fromIso: req.fromIso, toIso: req.toIso, order: req.order, limit: req.limit,
          }, { role: 'supervisor' }, { signal: opts?.signal }),
        },
        getSettings: () => ({
          ...DEFAULT_MEMORY_SERVICE_SETTINGS,
          enabled: true,
          autoRecall: true,
          baseUrl: daemon.url,
          primaryTimeoutMs: 700,
          semanticTimeoutMs: 700,
          maxItemsPerTurn: 5,
          maxCharsPerTurn: 1200,
        }),
        now: () => new Date('2025-12-25T10:00:00.000Z'),
      });

      // Warm-up query
      await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'b4_warm', query: '接着做上周任务', isWarmSession: false, isAcpEngine: false });

      // Bounded window (<=4,000 rows: last week)
      const t0 = performance.now();
      const bounded = await bridge.recallForChatTurn({
        scopeId: 'main', sessionId: 'b4_bound', query: '继续做上周的面试任务', isWarmSession: false, isAcpEngine: false,
      });
      const boundedMs = performance.now() - t0;
      assert.ok(bounded && boundedMs < 700, `bounded 100k HTTP recall failed or timed out: ${boundedMs.toFixed(1)}ms`);

      // Wide window (>4,000 rows: last 30 days)
      const t1 = performance.now();
      const wide = await bridge.recallForChatTurn({
        scopeId: 'main', sessionId: 'b4_wide', query: '继续做最近30天的自动整理任务', isWarmSession: false, isAcpEngine: false,
      });
      const wideMs = performance.now() - t1;
      assert.ok(wide && wideMs < 700, `wide (>4k) 100k HTTP recall failed or timed out: ${wideMs.toFixed(1)}ms`);

      // Follow-up normal query immediately after wide query must remain unblocked & fast
      const t2 = performance.now();
      const followup = await bridge.recallForChatTurn({
        scopeId: 'main', sessionId: 'b4_follow', query: '接着做上周任务', isWarmSession: false, isAcpEngine: false,
      });
      const followupMs = performance.now() - t2;
      assert.ok(followup && followupMs < 700, `follow-up recall blocked/timed out: ${followupMs.toFixed(1)}ms`);
    } finally {
      await daemon.stop();
    }
  });
});
