import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION } from '../dist/adapters/storage/sqlite-migrations.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import {
  DEFAULT_CONTEXT_SLOTS,
  buildDeterministicScopeSummary,
  selectRecentTailByBudget,
} from '../dist/kernel/context-budget.js';
import { projectSlug } from '../dist/kernel/project-slug.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { ChatSessionPool } from '../dist/runtime/sessions/chat-session-pool.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { DEFAULT_CHAT_INTERNAL_TOOLS, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function makeWritableTree(target) {
  if (!fs.existsSync(target)) return;
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) makeWritableTree(path.join(target, entry));
  }
  try {
    fs.chmodSync(target, 0o777);
  } catch {
    // Ignore cleanup chmod failures.
  }
}

function withTempWorkspace(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-ctx-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      makeWritableTree(dir);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore transient Windows handle delays.
      }
    });
}

function makeMockEngine() {
  let seq = 0;
  const prompts = [];
  const engine = {
    name: 'mock-acp',
    async createSession() {
      seq += 1;
      const sessionId = `ctx_sess_${seq}`;
      return {
        sessionId,
        async prompt(text, cb) {
          prompts.push({ sessionId, text });
          const reply = `ACK(${sessionId}): ok`;
          cb?.onTextDelta?.(reply);
          return {
            text: reply,
            stopReason: 'end_turn',
            toolCalls: 0,
            durationMs: 5,
            ttftMs: 2,
            inputTokens: 40,
            outputTokens: 10,
            model: 'test-model',
          };
        },
        async cancel() {},
        async close() {},
      };
    },
    async dispose() {},
  };
  return { engine, prompts, sessionCount: () => seq };
}

function makeStubServices(ws, storage, bus) {
  const memory = new MemoryService(ws, storage.memory, bus, false);
  memory.init();
  const billing = new BillingService(storage.usage);
  const tasks = new TaskStoreService(storage.tasks, bus);
  const proactive = {
    listState: () => ({ items: [], topics: [] }),
    scheduleWakeup: () => undefined,
  };
  const skills = { listSkills: () => [], getSkill: () => undefined, listMetadata: () => [] };
  const workstreams = new WorkstreamService({
    memory,
    artifacts: storage.artifacts,
    tasks,
    proactive,
    skills,
    workstreamRepo: storage.workstreams,
    eventBus: bus,
  });
  return { memory, billing, tasks, proactive, skills, workstreams };
}

test('SQLite v1 -> v4 restores scoped task links and full-text indexing atomically, and archive cleans messages_fts', async () => {
  await withTempWorkspace(async (ws) => {
    const dbPath = path.join(ws, 'kith.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        artifact_path TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        queue_profile TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        side_effect INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        resource_keys_json TEXT,
        checkpoint_json TEXT,
        receipt_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE workstream_runs (
        workstream_slug TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (workstream_slug, task_id)
      );
      INSERT INTO tasks VALUES
        ('a','research','A','workspace','queued','key-a',0,'{"project":"alpha"}',null,null,null,'2024','2024'),
        ('b','research','B','workspace','queued','key-b',0,'{}',null,null,null,'2024','2024'),
        ('c','research','C','workspace','queued','key-c',0,'{"project":"中文工作"}',null,null,null,'2024','2024');
      INSERT INTO workstream_runs VALUES ('wrong','a','2023'),('alpha','a','2024'),('beta','b','2023'),('wrong','b','2024');
      PRAGMA user_version = 1;
    `);
    const oldIso = new Date(Date.now() - 100 * 86_400_000).toISOString();
    const freshIso = new Date().toISOString();
    legacy.prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('m_old', 's1', 'user', '绝不私自发邮件，要先问老板', oldIso);
    legacy.prepare('INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('m_new', 's1', 'assistant', '收到，已记住绝不私自发邮件约束', freshIso);
    fs.mkdirSync(path.join(ws, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'artifacts', 'full.txt'), '恢复长回复内容，已记住绝不私自发邮件约束');
    legacy.exec("UPDATE messages SET artifact_path = 'artifacts/full.txt' WHERE id = 'm_new'");
    legacy.close();
    assert.throws(() => createSqliteStorage(dbPath, ws, { projectSlug, sanitize() { throw new Error('index failed'); } }), /index failed/);
    const check = new DatabaseSync(dbPath);
    assert.equal(check.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(check.prepare('SELECT COUNT(*) n FROM workstream_runs').get().n, 4);
    check.close();

    const storage = createSqliteStorage(dbPath, ws, { projectSlug });
    assert.equal(storage.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.equal(storage.tasks.getById('a').scopeId, 'ws:alpha');
    assert.equal(storage.tasks.getById('b').scopeId, 'ws:beta');
    assert.match(storage.tasks.getById('c').scopeId, /^ws:work-/);
    const links = new DatabaseSync(dbPath);
    assert.equal(links.prepare("SELECT count(*) n FROM workstream_runs WHERE workstream_slug = 'wrong'").get().n, 0);
    links.close();
    assert.equal(storage.workstreams.findSlugByTaskId('c'), storage.tasks.getById('c').scopeId.slice(3));
    assert.equal(storage.messages.searchMessages({ query: '长回复内容', scopeId: 'main' })[0].id, 'm_new');
    const hits = storage.messages.searchMessages({ query: '发邮件', scopeId: 'main' });
    assert.equal(hits.length, 2);
    assert.ok(hits.every((h) => h.scopeId === 'main'));

    const archStats = storage.archive.archiveOlderThan(90);
    assert.equal(archStats.archivedMessages, 1);

    const afterHits = storage.messages.searchMessages({ query: '发邮件', scopeId: 'main' });
    assert.equal(afterHits.length, 1);
    assert.equal(afterHits[0].id, 'm_new');
    assert.equal(storage.messages.getById('m_old'), null);

    storage.close();
  });
});

test('dispatchTask atomically links workstream_runs (rolls back on failure) and routes receipts to owning scope', async () => {
  await withTempWorkspace(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const { memory, billing, tasks, workstreams } = makeStubServices(ws, storage, bus);
    workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha Ops', focus: 'Run alpha tasks' });
    workstreams.createWorkstream({ slug: 'beta', title: 'Beta Ops', focus: 'Run beta tasks' });

    const rawDb = new DatabaseSync(path.join(ws, 'kith.db'));
    rawDb.exec(`
      CREATE TRIGGER fail_ws_link BEFORE INSERT ON workstream_runs
      BEGIN
        SELECT RAISE(ABORT, 'simulated link failure');
      END;
    `);
    assert.throws(
      () => tasks.dispatchTask(
        { idempotencyKey: 'k-atomic-1', kind: 'ops', title: 'Atomic Test', prompt: 'do work', project: 'alpha' }
      ),
      /simulated link failure/
    );
    assert.equal(tasks.listTasks(10).length, 0);

    rawDb.exec('DROP TRIGGER fail_ws_link;');
    rawDb.close();

    const created = tasks.dispatchTask(
      { idempotencyKey: 'k-atomic-1', kind: 'ops', title: 'Atomic Test', prompt: 'do work', project: 'alpha' }
    );
    assert.equal(created.deduplicated, false);
    assert.equal(storage.workstreams.findSlugByTaskId(created.task.id), 'alpha');

    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const ctxMgr = new ChatContextManager({
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      workstreams,
      findWorkstreamByTaskId: (tid) => storage.workstreams.findSlugByTaskId(tid),
    });
    const { engine } = makeMockEngine();
    const mcpStub = {
      async start() {},
      async stop() {},
      getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0/mcp/chat', headers: [] }; },
    };
    const chat = new ChatLane({
      chatRoDir,
      workspaceDir: ws,
      engine,
      capabilityServer: mcpStub,
      memory,
      tasks,
      billing,
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      eventBus: bus,
      contextManager: ctxMgr,
    });
    chat.setActiveScope('ws:beta');

    const receiptEvents = [];
    bus.on('chat.done', (e) => receiptEvents.push(e));
    const receiptScope = ctxMgr.recordTaskReceiptToScope({
      taskId: created.task.id,
      kind: 'ops',
      title: 'Atomic Test',
      status: 'completed',
      summary: 'Alpha completed cleanly',
      durationMs: 120,
      toolCalls: 2,
      artifacts: [],
      nextStep: 'Review alpha report',
    });
    assert.equal(receiptScope, 'ws:alpha');
    assert.ok(storage.messages.listRecent(10, 'ws:alpha').some((m) => m.content.includes('Alpha completed cleanly')));
    assert.equal(storage.messages.listRecent(10, 'ws:beta').length, 0);

    await chat.dispose();
    storage.close();
  });
});

test('Workstream scopes stay isolated across restarts and dynCaps hashes suppress duplicate warm boilerplate', async () => {
  await withTempWorkspace(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const { memory, billing, tasks, workstreams } = makeStubServices(ws, storage, bus);
    workstreams.createWorkstream({
      slug: 'alpha',
      title: 'Alpha Project',
      focus: 'Keep secrets safe',
      nextStep: 'Verify step two',
    });
    workstreams.createWorkstream({
      slug: 'beta',
      title: 'Beta Project',
      focus: 'Separate project',
      nextStep: 'Verify beta',
    });

    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    let dynCaps = [{ id: 'email', summary: '2 bound mailboxes' }];
    const mcpStub = {
      async start() {},
      async stop() {},
      getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0/mcp/chat', headers: [] }; },
    };

    const run1 = makeMockEngine();
    const ctx1 = new ChatContextManager({
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      workstreams,
    });
    const chat1 = new ChatLane({
      chatRoDir,
      workspaceDir: ws,
      engine: run1.engine,
      capabilityServer: mcpStub,
      memory,
      tasks,
      billing,
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      eventBus: bus,
      contextManager: ctx1,
      maxWarmSessions: 2,
      getDynamicCapabilities: () => dynCaps,
    });

    await chat1.sendMessage('主对话你好', { scopeId: 'main' });
    await chat1.sendMessage('主对话第二句', { scopeId: 'main' });
    await chat1.sendMessage('Alpha 约束测试消息', { scopeId: 'ws:alpha' });
    await chat1.sendMessage('Beta 独立隔离消息', { scopeId: 'ws:beta' });

    assert.ok(run1.prompts[0].text.includes('2 bound mailboxes'));
    assert.ok(!run1.prompts[1].text.includes('2 bound mailboxes'));
    assert.ok(!run1.prompts[1].text.includes('[Capability update:'));

    dynCaps = [{ id: 'email', summary: '3 bound mailboxes' }];
    await chat1.sendMessage('Beta 能力变更测试', { scopeId: 'ws:beta' });
    assert.ok(run1.prompts.at(-1).text.includes('3 bound mailboxes'));
    assert.ok(run1.prompts.at(-1).text.includes('[Capability update:'));
    await chat1.dispose();

    const run2 = makeMockEngine();
    const ctx2 = new ChatContextManager({
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      workstreams,
    });
    const chat2 = new ChatLane({
      chatRoDir,
      workspaceDir: ws,
      engine: run2.engine,
      capabilityServer: mcpStub,
      memory,
      tasks,
      billing,
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      eventBus: bus,
      contextManager: ctx2,
    });
    await chat2.sendMessage('重启后继续推进 Alpha', { scopeId: 'ws:alpha' });
    const coldPrompt = run2.prompts[0].text;
    assert.ok(coldPrompt.includes('Alpha Project'));
    assert.ok(coldPrompt.includes('Verify step two'));
    assert.ok(coldPrompt.includes('Alpha 约束测试消息'));
    assert.ok(!coldPrompt.includes('Beta 独立隔离消息'));
    await chat2.dispose();
    storage.close();
  });
});

test('Budget tail folds oversized messages, kith_context_expand restores + redacts secrets, and compactScope persists summary', async () => {
  await withTempWorkspace(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const baseMs = Date.now() - 10_000;
    const secretLong = `${'P'.repeat(430)} sk-abcdefghijklmnopqrstuvwxyz123456 detail ${'Z'.repeat(300)} ${'Q'.repeat(280)}`;
    storage.messages.append({
      id: 'm_1', sessionId: 's1', scopeId: 'ws:fold', role: 'user',
      content: '第一条邻近消息', createdAt: new Date(baseMs).toISOString(),
    });
    storage.messages.append({
      id: 'm_2', sessionId: 's1', scopeId: 'ws:fold', role: 'assistant',
      content: secretLong, createdAt: new Date(baseMs + 1000).toISOString(),
    });
    storage.messages.append({
      id: 'm_3', sessionId: 's1', scopeId: 'ws:fold', role: 'user',
      content: '倒数第二条短消息', createdAt: new Date(baseMs + 2000).toISOString(),
    });
    storage.messages.append({
      id: 'm_4', sessionId: 's1', scopeId: 'ws:fold', role: 'assistant',
      content: '最新一条回复', createdAt: new Date(baseMs + 3000).toISOString(),
    });

    const tail = selectRecentTailByBudget(storage.messages.listRecent(10, 'ws:fold'), 500, 4, 100);
    const foldedM2 = tail.selected.find((m) => m.id === 'm_2');
    assert.ok(foldedM2);
    assert.ok(foldedM2.content.includes('kith_context_expand'));
    assert.ok(foldedM2.content.includes('m_2'));
    assert.ok(!foldedM2.content.includes('Z'.repeat(200)));

    const detSummary = buildDeterministicScopeSummary([
      { id: 'm_1', sessionId: 's1', scopeId: 'ws:fold', role: 'user', content: '绝不自动回复客户邮件，只允许先起草再让我审', createdAt: new Date(baseMs).toISOString() },
    ], '');
    assert.ok(detSummary.includes('绝不自动回复客户邮件'));

    const ctxMgr = new ChatContextManager({
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      slots: { ...DEFAULT_CONTEXT_SLOTS, recentTailChars: 120, compactTriggerChars: 150 },
    });
    assert.equal((await ctxMgr.expandContext({ messageId: 'm_2' })).found, false);
    const expanded = await ctxMgr.expandContext({ messageId: 'm_2', scopeId: 'ws:fold', around: 1 });
    assert.equal(expanded.found, true);
    assert.ok(expanded.target);
    assert.ok(expanded.target.content.includes('Z'.repeat(200)));
    assert.ok(!expanded.target.content.includes('sk-abcdefghijklmnopqrstuvwxyz123456'));
    assert.ok((expanded.neighbors?.length ?? 0) >= 2);

    const compacted = ctxMgr.compactScope('ws:fold', true);
    assert.ok(compacted.compactedMessages >= 1);
    assert.ok(compacted.summaryText.length > 0);
    const savedCtx = ctxMgr.getScopeContext('ws:fold');
    assert.equal(savedCtx?.summaryText, compacted.summaryText);

    assert.equal(ctxMgr.clearScopeSummary('ws:fold').cleared, true);
    assert.equal(ctxMgr.getScopeContext('ws:fold')?.summaryText, '');
    assert.equal(storage.messages.listRecent(10, 'ws:fold').length, 4);
    storage.close();
  });
});

test('ChatSessionPool enforces LRU eviction when maxWarmSessions=1 vs 2', async () => {
  let seq = 0;
  const closed = [];
  const makePool = (maxWarmSessions) => new ChatSessionPool({
    maxWarmSessions,
    createHandle: async (scopeId) => {
      seq += 1;
      const sessionId = `pool_${scopeId}_${seq}`;
      return { sessionId, async prompt() { return { text: '', stopReason: 'end_turn', toolCalls: 0, durationMs: 1 }; }, async cancel() {}, async close() { closed.push(sessionId); } };
    },
  });

  const pool1 = makePool(1);
  const a1 = await pool1.acquire('main');
  assert.equal(a1.warmReused, false);
  await pool1.acquire('ws:alpha');
  assert.ok(closed.includes(a1.entry.handle.sessionId));
  await pool1.dispose();

  closed.length = 0;
  const pool2 = makePool(2);
  const pMain = await pool2.acquire('main');
  const pAlpha = await pool2.acquire('ws:alpha');
  const pBeta = await pool2.acquire('ws:beta');
  assert.equal(closed.length, 1);
  assert.equal(closed[0], pMain.entry.handle.sessionId);
  assert.equal(pool2.getEntry('ws:alpha')?.handle.sessionId, pAlpha.entry.handle.sessionId);
  assert.equal(pool2.getEntry('ws:beta')?.handle.sessionId, pBeta.entry.handle.sessionId);
  await pool2.dispose();
});

test('Chinese search uses FTS5 trigram (>=3 chars) and strictly 512-row bounded scan (<3 chars)', async () => {
  await withTempWorkspace(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const t0 = Date.now() - 700 * 1000;
    for (let i = 1; i <= 650; i += 1) {
      const content = i === 100
        ? '历史记录：徽标与绝不私自发邮件约定'
        : `常规对话批次消息编号_${i}`;
      storage.messages.append({
        id: `b_${i}`,
        sessionId: 's_big',
        scopeId: 'ws:big',
        role: i % 2 === 0 ? 'assistant' : 'user',
        content,
        createdAt: new Date(t0 + i * 1000).toISOString(),
      });
    }
    storage.messages.append({
      id: 'other_1', sessionId: 's_other', scopeId: 'ws:other', role: 'user',
      content: '徽标跨工作区测试', createdAt: new Date().toISOString(),
    });

    const trigramHits = storage.messages.searchMessages({ query: '私自发邮件', scopeId: 'ws:big' });
    assert.equal(trigramHits.length, 1);
    assert.equal(trigramHits[0].id, 'b_100');

    const defaultShort = storage.messages.searchMessages({ query: '徽', scopeId: 'ws:big' });
    assert.equal(defaultShort.length, 0);

    const cursorIso = new Date(t0 + 150 * 1000).toISOString();
    const expandedShort = storage.messages.searchMessages({
      query: '徽',
      scopeId: 'ws:big',
      beforeIso: cursorIso,
    });
    assert.equal(expandedShort.length, 1);
    assert.equal(expandedShort[0].id, 'b_100');

    const crossHits = storage.messages.searchMessages({ query: '徽', limit: 10 });
    assert.ok(crossHits.some((h) => h.scopeId === 'ws:other'));
    storage.close();
  });
});

test('Short continuation exemption keeps topic window, while >2h new topic and /new isolate LLM window without hiding UI history', async () => {
  await withTempWorkspace(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const { memory, billing, tasks } = makeStubServices(ws, storage, bus);
    const oldIso = new Date(Date.now() - 3 * 3600_000).toISOString();
    storage.messages.append({
      id: 'old_main_1', sessionId: 's_old', scopeId: 'main', role: 'user',
      content: '三个小时前聊的邮件规则', createdAt: oldIso,
    });

    const ctxMgr = new ChatContextManager({ messageRepo: storage.messages, maintenance: storage.maintenance });
    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const { engine } = makeMockEngine();
    const mcpStub = {
      async start() {},
      async stop() {},
      getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0/mcp/chat', headers: [] }; },
    };
    const chat = new ChatLane({
      chatRoDir, engine, capabilityServer: mcpStub, memory, tasks, billing,
      messageRepo: storage.messages, maintenance: storage.maintenance, eventBus: bus, contextManager: ctxMgr,
    });

    const shortTurn = ctxMgr.resolveTurnScope('main', '再试试');
    assert.equal(shortTurn.softSplit, false);
    await chat.sendMessage('再试试', { scopeId: 'main' });
    assert.ok(chat.getHistory(20, 'main').some((m) => m.id === 'old_main_1'));

    await withTempWorkspace(async (ws2) => {
      const s2 = createSqliteStorage(path.join(ws2, 'kith.db'), ws2);
      s2.messages.append({
        id: 'old_only', sessionId: 's_old', scopeId: 'main', role: 'user',
        content: '三个小时前的旧话题', createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      });
      const ctx2 = new ChatContextManager({ messageRepo: s2.messages, maintenance: s2.maintenance });
      const keepRes = ctx2.resolveTurnScope('main', '再试试');
      assert.equal(keepRes.softSplit, false);
      const splitRes = ctx2.resolveTurnScope('main', '帮我开启一个全新的项目规划并拆解任务清单');
      assert.equal(splitRes.softSplit, true);
      assert.ok(ctx2.getScopeContext('main')?.windowStartAt);
      s2.close();
    });

    const newTopicRes = await chat.startNewTopic('main');
    assert.ok(newTopicRes.windowStartAt);
    assert.ok(chat.getHistory(20, 'main').length >= 3);
    assert.equal(ctxMgr.buildScopeBootstrapData('main').recentConversation.length, 0);
    assert.ok(storage.messages.listRecent(20, 'main').length >= 3);

    await chat.dispose();
    storage.close();
  });
});

test('KithMcpServer exposes context lookup tools on /mcp/chat and WebChannel serves scoped chat routes', async () => {
  await withTempWorkspace(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const { memory, billing, tasks, proactive, skills, workstreams } = makeStubServices(ws, storage, bus);
    workstreams.createWorkstream({ slug: 'alpha', title: 'Alpha Ops', focus: 'Alpha' });

    const ctxMgr = new ChatContextManager({
      messageRepo: storage.messages,
      maintenance: storage.maintenance,
      workstreams,
    });
    const handlers = createInternalToolHandlers({
      workspaceDir: ws,
      memory,
      tasks,
      sandbox: { async exec() { return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }; } },
      skillLoader: skills,
      evolution: { listL2Tools: () => [], saveSkill: () => ({ ok: true, path: '' }), upsertTool: () => ({ ok: true, path: '' }) },
      proactive,
      loginPrompts: { async requestLogin() { return { status: 'cancelled' }; } },
      contextLookup: ctxMgr,
      getActiveWorkstreamSlug: () => 'alpha',
    });
    const specs = createInternalToolSpecs(handlers);
    const chatSpecs = specs.filter((s) => s.lane === 'both' || s.lane === 'chat').map((s) => s.name);
    assert.ok(chatSpecs.includes('kith_context_search'));
    assert.ok(chatSpecs.includes('kith_context_expand'));

    assert.equal(
      isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_context_search', title: 'kith_context_search', options: [] }, DEFAULT_CHAT_INTERNAL_TOOLS, new Set(), []),
      true
    );
    assert.equal(
      isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'kith_context_expand', title: 'kith_context_expand', options: [] }, DEFAULT_CHAT_INTERNAL_TOOLS, new Set(), []),
      true
    );
    assert.equal(
      isL0ChatPermissionAllowed({ sessionId: 's', toolName: 'run_shell', title: 'run_shell', options: [] }, DEFAULT_CHAT_INTERNAL_TOOLS, new Set(), []),
      false
    );

    const mcp = new KithMcpServer(specs);
    await mcp.start();

    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const { engine } = makeMockEngine();
    const chat = new ChatLane({
      chatRoDir, workspaceDir: ws, engine, capabilityServer: mcp, memory, tasks, billing,
      messageRepo: storage.messages, maintenance: storage.maintenance, eventBus: bus, contextManager: ctxMgr,
    });

    const webDir = path.join(ws, 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, 'index.html'), '<html></html>');
    const approvals = { listPending: () => [], resolve: async () => false };
    const routes = [createChatTaskRoutes({ chat, tasks, approvals, emergencyStopAll: async () => ({ cancelled: 0 }) })];
    const sessions=new WebSessions(ws,path.join(ws,'paired-sessions'));
    const web = new WebChannel(webDir, routes, bus, { port: 0, authToken: 'ctx-test-token',sessions });
    await web.start();
    const base = `http://127.0.0.1:${web.getPort()}`;
    const headers = { Authorization: 'Bearer ctx-test-token', 'Content-Type': 'application/json' };
    const paired=await fetch(base+'/api/session/pair',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({code:sessions.issue()})});assert.equal(paired.status,200);
    const ownerHeaders={Cookie:paired.headers.get('set-cookie').split(';')[0],Origin:base,'Content-Type':'application/json'};

    const scopesRes = await fetch(`${base}/api/chat/scopes`, { headers: { Authorization: 'Bearer ctx-test-token' } });
    assert.equal(scopesRes.status, 200);
    const scopesData = await scopesRes.json();
    assert.ok(scopesData.scopes.some((s) => s.scopeId === 'main'));
    assert.ok(scopesData.scopes.some((s) => s.scopeId === 'ws:alpha'));
    const submit = (extra) => fetch(`${base}/api/tasks`, {
      method: 'POST', headers, body: JSON.stringify({ kind: 'research', title: 'Review', ...extra }),
    });
    for (const extra of [{ resourceKeys: [123] }, { queueProfile: 'bad' }, { payload: { allowNetwork: 'false' } }, { payload: [] }]) {
      assert.equal((await submit(extra)).status, 400);
    }
    assert.equal((await submit({ kind: ' workstream-step ' })).status, 403);
    assert.equal((await submit({ scopeId: 'ws:alpha', project: 'other' })).status, 409);
    const task = await submit({ project: 'alpha', idempotencyKey: 'request' });
    assert.equal(task.status, 200);
    assert.equal((await task.json()).task.scopeId, 'ws:alpha');
    assert.equal((await submit({ scopeId: 'ws:alpha', idempotencyKey: 'request', title: 'changed' })).status, 409);

    const sendRes = await fetch(`${base}/api/chat/send`, {
      method: 'POST', headers:ownerHeaders, body: JSON.stringify({ text: 'Hello Alpha scope', scopeId: 'ws:alpha' }),
    });
    assert.equal(sendRes.status, 200);
    const sendData = await sendRes.json();
    assert.equal(sendData.scopeId, 'ws:alpha');

    await new Promise((r) => setTimeout(r, 40));
    const histRes = await fetch(`${base}/api/chat/history?scopeId=ws%3Aalpha&limit=20`, {
      headers: { Authorization: 'Bearer ctx-test-token' },
    });
    const histData = await histRes.json();
    assert.equal(histData.scopeId, 'ws:alpha');
    assert.ok(histData.messages.some((m) => m.content === 'Hello Alpha scope'));

    const compactRes = await fetch(`${base}/api/chat/compact`, {
      method: 'POST', headers:ownerHeaders, body: JSON.stringify({ scopeId: 'ws:alpha' }),
    });
    assert.equal(compactRes.status, 200);

    const clearSumRes = await fetch(`${base}/api/chat/summary/clear`, {
      method: 'POST', headers:ownerHeaders, body: JSON.stringify({ scopeId: 'ws:alpha' }),
    });
    assert.equal(clearSumRes.status, 200);
    assert.equal((await clearSumRes.json()).cleared, true);

    const newRes = await fetch(`${base}/api/chat/new`, {
      method: 'POST', headers:ownerHeaders, body: JSON.stringify({ scopeId: 'ws:alpha' }),
    });
    assert.equal(newRes.status, 200);
    assert.equal((await newRes.json()).scopeId, 'ws:alpha');

    await web.stop();
    await chat.dispose();
    await mcp.stop();
    storage.close();
  });
});

test('Multimodal chat attachments sanitize cleanly, map to ACP ContentBlocks, persist artifacts, and support >1MB chat payloads', async () => {
  const { sanitizeChatAttachments } = await import('../dist/runtime/sessions/chat-attachments.js');
  const { buildAcpPromptBlocks } = await import('../dist/adapters/engines/acp/acp-engine.js');
  const { createKnowledgeRoutes } = await import('../dist/adapters/channels/web-routes-knowledge.js');

  // 1x1 red PNG
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
  const cleaned = sanitizeChatAttachments([
    { name: 'shot 1.jpg', mimeType: 'image/jpg', dataBase64: `data:image/jpeg;base64,${pngB64}` },
    { name: 'bad.exe', mimeType: 'application/x-msdownload', dataBase64: pngB64 },
    { name: 'huge.png', mimeType: 'image/png', dataBase64: Buffer.alloc(6 * 1024 * 1024 + 8, 1).toString('base64') },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].mimeType, 'image/jpeg');
  assert.equal(cleaned[0].name, 'shot_1.jpg');
  assert.equal(cleaned[0].dataBase64, pngB64);

  const acpBlocks = buildAcpPromptBlocks('看图', [
    { name: 'a.png', mimeType: 'image/png', dataBase64: pngB64 },
    { name: 'v.mp3', mimeType: 'audio/mpeg', dataBase64: Buffer.from('mp3bytes').toString('base64') },
    { name: 'note.txt', mimeType: 'text/plain', dataBase64: Buffer.from('hello text').toString('base64') },
    { name: 'doc.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4').toString('base64') },
  ], { image: true, audio: true, embedded: true });
  assert.equal(acpBlocks[0].type, 'text');
  assert.equal(acpBlocks[1].type, 'image');
  assert.equal(acpBlocks[2].type, 'audio');
  assert.equal(acpBlocks[3].type, 'resource');
  assert.equal(acpBlocks[3].resource.text, 'hello text');
  assert.equal(acpBlocks[4].type, 'resource');
  assert.ok('blob' in acpBlocks[4].resource);

  await withTempWorkspace(async (ws) => {
    const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const { memory, billing, tasks, skills } = makeStubServices(ws, storage, bus);
    const receivedAttachments = [];
    const engine = {
      name: 'stub:mm',
      async createSession() {
        return {
          sessionId: 'sess_mm_1',
          async prompt(_text, _cb, atts) {
            receivedAttachments.push(...(atts || []));
            return { text: '这是一张红色像素图。', stopReason: 'end_turn', toolCalls: 0, durationMs: 5 };
          },
          async cancel() {},
          async close() {},
        };
      },
      async dispose() {},
    };
    const mcp = {
      async start() {},
      async stop() {},
      getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0/mcp/chat', headers: [] }; },
    };
    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const chat = new ChatLane({
      chatRoDir, engine, capabilityServer: mcp, memory, tasks, billing,
      messageRepo: storage.messages, maintenance: storage.maintenance, eventBus: bus,
    });

    const sessions=new WebSessions(ws,path.join(ws,'paired-sessions'));
    const web = new WebChannel(
      path.resolve('web'),
      [
        createChatTaskRoutes({
          chat, tasks,
          approvals: { listPending: () => [], resolve: async () => null },
          emergencyStopAll: async () => ({ stoppedChat: false, cancelledTasks: 0 }),
        }),
        createKnowledgeRoutes({ memory, skills, artifacts: storage.artifacts }),
      ],
      bus,
      { port: 0, authToken: 'mm-test-token',sessions }
    );
    await web.start();
    try {
      const base = `http://127.0.0.1:${web.getPort()}`;
      const paired=await fetch(base+'/api/session/pair',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({code:sessions.issue()})});assert.equal(paired.status,200);
      const headers={Cookie:paired.headers.get('set-cookie').split(';')[0],Origin:base,'Content-Type':'application/json'};

      // Send image attachment via /api/chat/send with empty text
      const sendRes = await fetch(`${base}/api/chat/send`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          text: '',
          scopeId: 'main',
          attachments: [{ name: 'pixel.png', mimeType: 'image/png', dataBase64: pngB64 }],
        }),
      });
      assert.equal(sendRes.status, 200);
      assert.equal(receivedAttachments.length, 1);
      assert.ok(receivedAttachments[0].savedRelPath);

      const hist = await (await fetch(`${base}/api/chat/history?scopeId=main&limit=10`, { headers: { Authorization: 'Bearer mm-test-token' } })).json();
      const userMsg = hist.messages.find((m) => m.role === 'user');
      assert.match(userMsg.content, /!\[pixel\.png\]\(\/api\/artifacts\?path=/);

      const artRes = await fetch(`${base}/api/artifacts?path=${encodeURIComponent(receivedAttachments[0].savedRelPath)}&raw=1`, {
        headers: { Authorization: 'Bearer mm-test-token' },
      });
      assert.equal(artRes.status, 200);
      assert.equal(artRes.headers.get('content-type'), 'image/png');
      assert.equal(Buffer.from(await artRes.arrayBuffer()).toString('base64'), pngB64);

      // Other endpoints still reject >1MB payloads, while /api/chat/send allows up to 16MB
      const bigPayload = JSON.stringify({ text: 'ok', pad: 'x'.repeat(1_200_000) });
      const blockedStatus = await new Promise((resolve, reject) => {
        const req = http.request(`${base}/api/chat/compact`, {
          method: 'POST',
          headers: { ...headers, 'Content-Length': String(Buffer.byteLength(bigPayload)) },
        }, (res) => {
          res.resume();
          resolve(res.statusCode);
          req.destroy();
        });
        req.on('error', reject);
        req.flushHeaders();
      });
      assert.equal(blockedStatus, 413);
      const allowedBig = await fetch(`${base}/api/chat/send`, { method: 'POST', headers, body: bigPayload });
      assert.equal(allowedBig.status, 200);
    } finally {
      await web.stop();
      await chat.dispose();
      storage.close();
    }
  });
});

test('A long recent exchange retains both ends and expansion IDs within the shared character budget', () => {
  const messages = Array.from({ length: 6 }, (_, i) => ({
    id: 'turn-' + i, role: i % 2 === 0 ? 'user' : 'assistant', artifactPath: 'archive/' + 'a'.repeat(180),
    content: 'begin-' + i + 'x'.repeat(12000) + 'end-' + i,
  }));
  const { selected, dropped, totalChars } = selectRecentTailByBudget(messages, 3600, 4, 1000);
  assert.ok(totalChars <= 3600);
  assert.equal(totalChars, selected.reduce((sum, m) => sum + m.content.length, 0));
  assert.equal(selected.length, 4);
  assert.deepEqual(dropped, messages.slice(0, 2));
  for (const [i, m] of selected.entries()) {
    assert.ok(m.content.startsWith('begin-' + (i + 2)));
    assert.ok(m.content.endsWith('end-' + (i + 2)));
    assert.ok(m.content.includes(m.id));
    assert.ok(m.content.includes('kith_context_expand'));
  }
});
