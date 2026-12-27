import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildRecallArgs } from '../dist/adapters/memory/memory-lineage-http.js';
import { ModelProviderEngine } from '../dist/adapters/engines/llm/model-provider-engine.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ctx-triad-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function makeBridge(client, extra = {}) {
  return new MemoryRecallBridge({
    client,
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, maxItemsPerTurn: 6, maxCharsPerTurn: 2000 }),
    now: () => NOW,
    ...extra,
  });
}

test('buildRecallArgs serializes occurredFrom/occurredTo as occurred_from/occurred_to', () => {
  const args = buildRecallArgs({ query: '面试', occurredFrom: daysAgo(7), occurredTo: daysAgo(1), limit: 5 });
  assert.equal(args.occurred_from, daysAgo(7));
  assert.equal(args.occurred_to, daysAgo(1));
  assert.equal(args.query, '面试');
  assert.equal(args.limit, 5);
});

test('(1)-(3) joint date+topic recall passes window, filters out-of-window items, and never falls back to timeline', async () => {
  const seenCalls = [];
  let timelineCalls = 0;

  // (1) "上周面试": mock returns 1 last-week + 12 this-week items (simulating older server ignoring window)
  const interviewItems = [
    ...Array.from({ length: 12 }, (_, i) => ({
      targetKind: 'event', id: `ev_this_week_${i}`, kind: 'chat.user',
      text: `本周面试记录 #${i} - THIS_WEEK_DISTRACTOR_${i}`, basis: 'event_record', occurredAt: daysAgo(0.2 + i * 0.1),
    })),
    {
      targetKind: 'event', id: 'ev_last_week_interview', kind: 'chat.user',
      text: '上周候选人李四技术面试通过', basis: 'event_record', occurredAt: daysAgo(7),
    },
  ];
  const bridge1 = makeBridge({
    recall: async (req) => {
      seenCalls.push(req);
      return { items: interviewItems, recentUnextractedEvents: [], suppressedStaleMemoryIds: [] };
    },
    timeline: async () => { timelineCalls += 1; return { events: [] }; },
  });
  const block1 = await bridge1.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: '上周面试', isWarmSession: false });
  assert.ok(seenCalls[0].occurredFrom && seenCalls[0].occurredTo, 'must pass occurredFrom/occurredTo');
  assert.equal(seenCalls[0].query, '面试');
  assert.equal(seenCalls[0].limit, 6);
  assert.ok(block1 && block1.includes('上周候选人李四技术面试通过'));
  assert.ok(!block1.includes('THIS_WEEK_DISTRACTOR'), 'must drop all 12 this-week items');
  assert.equal(timelineCalls, 0);

  // (2) "上周退税": only a 50-day-old record -> 0 injected, no timeline fallback
  const bridge2 = makeBridge({
    recall: async (req) => {
      seenCalls.push(req);
      return {
        items: [{ targetKind: 'event', id: 'ev_tax_50d', kind: 'chat.user', text: '50天前退税记录', basis: 'event_record', occurredAt: daysAgo(50) }],
        recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
      };
    },
    timeline: async () => {
      timelineCalls += 1;
      return { events: [{ eventId: 'ev_unrelated', body: '上周买菜', occurredAt: daysAgo(7) }] };
    },
  });
  const block2 = await bridge2.recallForChatTurn({ scopeId: 'main', sessionId: 's2', query: '上周退税', isWarmSession: false });
  assert.equal(block2, null);
  assert.equal(timelineCalls, 0);

  // (3) "上周钢琴": 0 piano hits, restaurant reservation in last week -> 0 injected, NEVER falls back to timeline
  const bridge3 = makeBridge({
    recall: async () => ({ items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [] }),
    timeline: async () => {
      timelineCalls += 1;
      return { events: [{ eventId: 'ev_dinner', body: '上周订了餐厅晚餐位置', occurredAt: daysAgo(7) }] };
    },
  });
  const block3 = await bridge3.recallForChatTurn({ scopeId: 'main', sessionId: 's3', query: '上周钢琴', isWarmSession: false });
  assert.equal(block3, null);
  assert.equal(timelineCalls, 0);
});

test('(4) "接着做上周任务" calls recall first with occurredFrom/To to keep activeConstraints and suppress stale allow', async () => {
  const recallCalls = [];
  let timelineCalls = 0;
  const bridgeReal = makeBridge({
    recall: async (req) => {
      recallCalls.push(req);
      return {
        items: [],
        activeConstraints: [{ targetKind: 'memory', id: 'mem_forbid', kind: 'constraint', text: '严禁自动发布文章，必须人工确认', basis: 'user_explicit', occurredAt: daysAgo(1) }],
        recentUnextractedEvents: [],
        suppressedStaleMemoryIds: ['mem_stale_allow'],
      };
    },
    timeline: async () => { timelineCalls += 1; return { events: [{ eventId: 'ev_stale', body: '允许自动发布文章', occurredAt: daysAgo(7) }] }; },
  });
  const block = await bridgeReal.recallForChatTurn({ scopeId: 'main', sessionId: 's4', query: '接着做上周任务', isWarmSession: false });
  assert.equal(recallCalls.length, 1);
  assert.equal(recallCalls[0].query, '');
  assert.ok(recallCalls[0].occurredFrom && recallCalls[0].occurredTo);
  assert.equal(timelineCalls, 0);
  assert.ok(block && block.includes('严禁自动发布文章'));
  assert.ok(!block.includes('允许自动发布文章'));

  // Fail-closed: NEVER fall back to raw timeline when recall returns null/throws
  const bridgeFallback = makeBridge({
    recall: async () => { throw new Error('daemon offline'); },
    timeline: async () => {
      timelineCalls += 1;
      return { events: [{ eventId: 'ev_tl_ok', body: '上周已完成初稿', occurredAt: daysAgo(7) }] };
    },
  });
  const fb = await bridgeFallback.recallForChatTurn({ scopeId: 'main', sessionId: 's4b', query: '接着做上周任务', isWarmSession: false });
  assert.equal(timelineCalls, 0);
  assert.equal(fb, null);
});

test('(5) Fresh ChatLane session: "你好" then "继续" preserves continuation recall for open task + yesterday progress', async () => {
  await withTempWs(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const bus = new EventBus();
      const prompts = [];
      const seenWarmFlags = [];
      let timelineCalls = 0;
      const bridge = makeBridge(
        {
          recall: async (req) => (req.query === '' && req.occurredFrom
            ? {
                items: [{ targetKind: 'event', id: 'ev_yest', kind: 'event_record', text: '昨天完成了需求评审文档', basis: 'event_record', occurredAt: daysAgo(1), source: 'primary' }],
                recentUnextractedEvents: [],
                suppressedStaleMemoryIds: [],
              }
            : { items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [] }),
          timeline: async () => { timelineCalls += 1; return { events: [{ eventId: 'ev_yest', body: '昨天完成了需求评审文档', occurredAt: daysAgo(1) }] }; },
        },
        {
          listOpenTasks: () => [{ id: 'task_open_99', title: '补齐压测报告', status: 'queued', scopeId: 'main', updatedAt: daysAgo(1) }],
        },
      );
      const lane = new ChatLane({
        chatRoDir: ws,
        engine: {
          name: 'mock:test',
          createSession: async () => ({
            sessionId: 'sess_hello_cont',
            prompt: async (text) => { prompts.push(text); return { text: '收到', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 }; },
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
        eventBus: bus,
        memoryRecall: {
          recallForChatTurn: async (req) => {
            seenWarmFlags.push({ query: req.query, isWarmSession: req.isWarmSession });
            return bridge.recallForChatTurn(req);
          },
          clearSession: (id) => bridge.clearSession(id),
          clearAll: () => bridge.clearAll(),
        },
      });

      await lane.sendMessage('你好', { scopeId: 'main' });
      await lane.sendMessage('继续', { scopeId: 'main' });
      await lane.dispose();

      assert.equal(timelineCalls, 0, 'continuation recall must never call raw timeline');
      assert.equal(seenWarmFlags[0].isWarmSession, false);
      assert.equal(seenWarmFlags[1].isWarmSession, false, '"继续" after "你好" must still see isWarmSession=false');
      assert.ok(prompts[1].includes('补齐压测报告'), 'second turn must inject open task');
      assert.ok(prompts[1].includes('昨天完成了需求评审文档'), 'second turn must inject yesterday progress');

      // Warm session "继续" with un-injected open task must NOT skip via warm_control
      const warmOpen = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'sess_warm_open', query: '继续', isWarmSession: true });
      assert.ok(warmOpen && warmOpen.includes('补齐压测报告'));
    } finally {
      storage.close();
    }
  });
});

test('(6) Real ModelProviderEngine 4 turns ("面试" -> "谢谢" -> "面试" -> "你好") keep memory marker counts [1, 0, 1, 0]', async () => {
  const marker = 'MEM_MARKER_INTERVIEW_XY99';
  const outboundCounts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const count = bodyStr.split(marker).length - 1;
      outboundCounts.push(count);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ id: `chatcmpl-${outboundCounts.length}`, object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: `chatcmpl-${outboundCounts.length}`, object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  await withTempWs(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const engine = new ModelProviderEngine(
      { provider: 'openai-compatible', model: 'mock-model', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeySecretName: 'MOCK_KEY' },
      { get: (k) => (k === 'MOCK_KEY' ? 'sk-test-mock' : undefined) },
      [],
    );
    const bridge = makeBridge({
      recall: async ({ query }) => (query.includes('面试')
        ? { items: [{ targetKind: 'memory', id: 'mem_int', kind: 'fact', text: `记录 ${marker}`, basis: 'user_explicit', occurredAt: daysAgo(2) }], recentUnextractedEvents: [], suppressedStaleMemoryIds: [] }
        : { items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [] }),
    });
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
      memoryRecall: bridge,
    });
    try {
      await lane.sendMessage('面试', { scopeId: 'main' });
      await lane.sendMessage('谢谢', { scopeId: 'main' });
      await lane.sendMessage('面试', { scopeId: 'main' });
      await lane.sendMessage('你好', { scopeId: 'main' });
      assert.deepEqual(outboundCounts, [1, 0, 1, 0]);
    } finally {
      await lane.dispose();
      await engine.dispose();
      storage.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('(7) Compaction with 16 older constraints + latest anonymization rule keeps latest rule in fresh session prompt', async () => {
  await withTempWs(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    try {
      const ctxMgr = new ChatContextManager({
        messageRepo: storage.messages,
        maintenance: storage.maintenance,
        slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 240, compactTriggerChars: 300 },
      });
      const recentBaseMs = Date.now() - 10 * 60_000;
      for (let i = 1; i <= 16; i += 1) {
        storage.messages.append({
          id: `old_c_${i}`, sessionId: 's_comp', scopeId: 'main', role: 'user',
          content: `第${i}条历史规则：导出周报${i}时禁止省略数据来源说明、版本编号、校对签名和详细审计追踪备注字段`,
          createdAt: new Date(recentBaseMs - (30 - i) * 60_000).toISOString(),
        });
      }
      storage.messages.append({
        id: 'latest_anon', sessionId: 's_comp', scopeId: 'main', role: 'user',
        content: '后续所有招聘纪要必须匿名处理候选人姓名',
        createdAt: new Date(recentBaseMs - 5 * 60_000).toISOString(),
      });
      for (let i = 1; i <= 6; i += 1) {
        storage.messages.append({
          id: `pad_${i}`, sessionId: 's_comp', scopeId: 'main', role: 'user',
          content: `日常进度同步第${i}轮`,
          createdAt: new Date(recentBaseMs + i * 10_000).toISOString(),
        });
      }
      ctxMgr.compactScope('main', true);

      const prompts = [];
      const lane = new ChatLane({
        chatRoDir: ws,
        engine: {
          name: 'mock:fresh',
          createSession: async () => ({
            sessionId: 'sess_fresh_comp',
            prompt: async (text) => { prompts.push(text); return { text: '已按匿名要求整理', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 }; },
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
        contextManager: ctxMgr,
      });

      await lane.sendMessage('整理招聘纪要', { scopeId: 'main' });
      await lane.dispose();

      assert.ok(prompts[0].includes('## Active Scope Constraints (Highest Priority)'));
      assert.ok(prompts[0].includes('后续所有招聘纪要必须匿名处理候选人姓名'));
    } finally {
      storage.close();
    }
  });
});
