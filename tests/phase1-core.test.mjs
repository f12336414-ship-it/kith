import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { createOpsRoutes } from '../dist/adapters/channels/web-routes-ops.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { DEFAULT_IDENTITY_PROMPT, DEFAULT_WORKFLOWS_PROMPT, PromptLoader } from '../dist/domain/memory/prompt-loader.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { CircuitBreaker, CircuitBreakerError } from '../dist/kernel/circuit-breaker.js';
import { buildPartnerBootstrapPrompt, shouldRotateSession } from '../dist/kernel/context-budget.js';
import { redactSecrets, shouldOffloadArtifact } from '../dist/kernel/dlp.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';

function makeWritableTree(target) {
  if (!fs.existsSync(target)) return;
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) {
      makeWritableTree(path.join(target, entry));
    }
  }
  try {
    fs.chmodSync(target, 0o777);
  } catch {
    // Ignore permission errors on transient files.
  }
}

function withTempWorkspace(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p1-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      makeWritableTree(dir);
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      } catch {
        // Best-effort OS temp cleanup on Windows file handles.
      }
    });
}

test('SqliteStorage configures WAL + incremental vacuum, dedupes tasks, offloads >4KB, and maintains DB', async () => {
  await withTempWorkspace((ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus);

    assert.equal(String(store.getPragma('journal_mode')).toLowerCase(), 'wal');
    assert.equal(Number(store.getPragma('auto_vacuum')), 2);
    assert.ok(store.getSchemaVersion() >= 1);

    const first = tasks.dispatchTask({ kind: 'research', title: 'Check A', payload: { url: 'https://a.test' } });
    const second = tasks.dispatchTask({ kind: 'research', title: 'Check A', payload: { url: 'https://a.test' } });
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(second.task.id, first.task.id);

    const forced = tasks.dispatchTask({
      kind: 'research',
      title: 'Check A rerun',
      payload: { url: 'https://a.test' },
      forceRerun: true,
    });
    assert.equal(forced.deduplicated, false);
    assert.notEqual(forced.task.id, first.task.id);

    const large = 'x'.repeat(5000);
    assert.equal(shouldOffloadArtifact(large), true);
    const rel = store.artifacts.offloadArtifact(first.task.id, 'output.txt', large);
    assert.ok(fs.existsSync(path.join(ws, rel)));

    const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();
    const nowIso = new Date().toISOString();
    store.workstreams.upsert({ slug: 'blog-ops', title: 'Blog', status: 'active', autonomy: 'full', monitorIntervalSec: 300, monitorNetwork: false, maxTurnsPerBurst: 8, platforms: [], cadence: '', skillIds: [], keywords: [], updatedAt: oldIso });
    const seedSys = (id, status, updatedAt) => store.tasks.create({
      id, kind: 'system-sandbox', title: id, queueProfile: 'fast', status,
      idempotencyKey: id, scopeId: 'ws:blog-ops', sideEffect: false, payloadJson: '{}',
      createdAt: updatedAt, updatedAt,
    });
    seedSys('sys_old_clean', 'done', oldIso);
    seedSys('sys_old_appr', 'done', oldIso);
    store.approvals.create({ id: 'appr_keep', taskId: 'sys_old_appr', toolName: 'kith_sandbox_exec', title: 'keep', status: 'approved', createdAt: oldIso });
    seedSys('sys_old_fail', 'failed', oldIso);
    seedSys('sys_fresh', 'done', nowIso);
    const wsOld = tasks.dispatchTask({ kind: 'workstream-step', project: 'blog-ops', title: 'ws old', payload: { project: 'blog-ops' } }).task;
    const lifecycle = new TaskLifecycleService(store.tasks);
    const wsClaim = lifecycle.claim(wsOld);
    lifecycle.complete(wsOld.id, wsClaim.attempt.id, { taskId: wsOld.id, scopeId: 'ws:blog-ops', status: 'done', summary: 'ok', finishedAt: oldIso });

    const maint0 = store.maintenance.runMaintenance();
    assert.deepEqual(maint0, { checkpointed: true, vacuumed: true, optimized: true, prunedSystemTasks: 1 });
    assert.equal(store.tasks.getById('sys_old_clean'), null);
    assert.ok(store.tasks.getById('sys_old_appr'), 'Approval-referenced system-sandbox kept');
    assert.ok(store.tasks.getById('sys_old_fail'), 'Failed system-sandbox kept');
    assert.ok(store.tasks.getById('sys_fresh'), 'Recent system-sandbox kept');
    assert.ok(store.tasks.getById(wsOld.id), 'Workstream task kept');
    const rawDb = new DatabaseSync(path.join(ws, 'kith.db'));
    assert.equal(rawDb.prepare('SELECT COUNT(*) as c FROM workstream_runs WHERE task_id = ?').get('sys_old_clean').c, 0);
    rawDb.close();
    store.close();
  });
});

test('MemoryService writes atomically, commits to dedicated workspace git, upserts lessons, and forgets topics', async () => {
  await withTempWorkspace((ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, true);
    mem.init();

    mem.writeCore('# Core\n\n- Build Kith cleanly\n- Keep secret token: sk-1234567890abcdef1234', 'add focus');
    const coreText = mem.readCore();
    assert.match(coreText, /Build Kith cleanly/);
    assert.doesNotMatch(coreText, /sk-1234567890abcdef1234/);
    assert.match(coreText, /\[REDACTED_API_KEY\]/);

    const l1 = mem.upsertLesson({ scope: 'tool:playwright', summary: 'Reuse profile', detail: 'Use separate userDataDir' });
    const l2 = mem.upsertLesson({ scope: 'tool:playwright', summary: 'Reuse profile', detail: 'Updated detail' });
    assert.equal(l1.id, l2.id);
    assert.equal(l2.hitCount, 2);

    const hits = mem.search('Build Kith');
    assert.equal(hits.memories.length, 0);
    assert.equal(mem.search('Reuse profile').lessons.length, 1);

    const log = execFileSync('git', ['log', '--oneline'], { cwd: ws, encoding: 'utf8' });
    assert.match(log, /memory\(core\): add focus/);

    const forgotten = mem.forget('Reuse profile');
    assert.ok(forgotten.removedCount >= 1);
    assert.equal(mem.search('Reuse profile').lessons.length, 0);
    store.close();
  });
});

test('Kernel DLP, 4-slot context budget, and circuit breaker enforce hard limits', () => {
  const masked = redactSecrets('key=AIzaSyDummyKeyValue123456789012 Bearer abcdefghijklmnop1234');
  assert.doesNotMatch(masked, /AIzaSyDummyKeyValue/);
  assert.doesNotMatch(masked, /abcdefghijklmnop1234/);

  const prompt = buildPartnerBootstrapPrompt({
    coreMemory: 'a'.repeat(12000),
    activeTasks: [],
    capabilities: [{ id: 'kith_dispatch_task', lane: 'chat', summary: 'delegate work' }],
  });
  assert.ok(prompt.includes('...[truncated]'));
  assert.equal(shouldRotateSession(24, 100), true);
  assert.equal(shouldRotateSession(2, 50000), true);

  const breaker = new CircuitBreaker({ maxToolCallsPerTurn: 5, maxRepeatedCalls: 2, maxTasksPerHour: 2 });
  const guard = breaker.createTurnGuard();
  guard.recordToolCall('kith_memory_search:a');
  guard.recordToolCall('kith_memory_search:a');
  assert.throws(() => guard.recordToolCall('kith_memory_search:a'), (e) => e instanceof CircuitBreakerError && e.code === 'LOOP_DETECTED');

  breaker.checkTaskDispatchQuota(1000);
  breaker.checkTaskDispatchQuota(2000);
  assert.throws(() => breaker.checkTaskDispatchQuota(3000), (e) => e instanceof CircuitBreakerError && e.code === 'HOURLY_TASK_QUOTA');

  const tmpPrompts = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-prompts-'));
  try {
    const loader = new PromptLoader(tmpPrompts);
    loader.init();
    const bundle = loader.load();
    assert.ok(bundle.identity.length < 500, 'default identity prompt must stay under 500 chars');
    const fullBoot = buildPartnerBootstrapPrompt({
      identity: bundle.identity,
      workflows: bundle.workflows,
      coreMemory: '# Core',
      activeTasks: [],
      capabilities: [{ id: 'kith_dispatch_task', lane: 'chat', summary: 'delegate' }],
    });
    const identityPart = fullBoot.split('\n\n## Core Memory')[0] ?? '';
    assert.ok(!identityPart.includes('...[truncated]'), 'identity prompt slot must never be truncated');
    assert.ok(identityPart.includes('do not expose internal tool names or architecture jargon unless asked.'));
    assert.match(fullBoot, /## Operating Guardrails/);
    assert.match(fullBoot, /kith_request_login/);
    const guardrailsPart = fullBoot.split('## Operating Guardrails')[1]?.split('\n\n## ')[0] ?? '';
    assert.ok(!guardrailsPart.includes('...[truncated]'), 'Operating Guardrails slot must not be truncated');
    assert.match(DEFAULT_WORKFLOWS_PROMPT, /sideEffect:\s*false/);
    assert.match(DEFAULT_WORKFLOWS_PROMPT, /never claim you changed `autonomy` via Markdown or `kith_memory_save`/i);
    assert.ok(!/YAML frontmatter/i.test(DEFAULT_WORKFLOWS_PROMPT), 'DEFAULT_WORKFLOWS_PROMPT must not contain obsolete YAML frontmatter instructions');
    assert.ok(DEFAULT_IDENTITY_PROMPT.length < 500 && DEFAULT_WORKFLOWS_PROMPT.length > 0 && DEFAULT_WORKFLOWS_PROMPT.length <= 2200);

    // Layered PromptLoader upgrades stale stock files to live defaults while merging optional *.override.md customizations.
    fs.writeFileSync(
      path.join(tmpPrompts, 'prompts', 'workflows.md'),
      'The user only states high-level goals in plain language.\nLegacy YAML frontmatter clause.',
      'utf8',
    );
    fs.writeFileSync(path.join(tmpPrompts, 'prompts', 'workflows.override.md'), 'User custom rule: always cite figures.', 'utf8');
    const upgraded = loader.load();
    assert.ok(!/YAML frontmatter/i.test(upgraded.workflows));
    assert.match(upgraded.workflows, /sideEffect:\s*false/);
    assert.match(upgraded.workflows, /User custom rule: always cite figures\./);
  } finally {
    fs.rmSync(tmpPrompts, { recursive: true, force: true });
  }
});

test('ChatLane enforces L0 permissions, streams deltas, and rotates warm session at watermark', async () => {
  await withTempWorkspace(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const tasks = new TaskStoreService(store.tasks, bus);

    const permissionsSeen = [];
    let sessionSeq = 0;
    let cancelled = false;
    const mockEngine = {
      name: 'mock-acp',
      async createSession(opts) {
        sessionSeq += 1;
        const sid = `sess_${sessionSeq}`;
        return {
          sessionId: sid,
          async prompt(_text, cb) {
            const pAllow = await opts.onPermission({
              sessionId: sid,
              toolName: 'kith_memory_search',
              title: 'kith_memory_search',
              options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
            });
            const pDeny = await opts.onPermission({
              sessionId: sid,
              toolName: 'run_shell',
              title: 'Execute rm -rf',
              kind: 'execute',
              options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
            });
            permissionsSeen.push({ pAllow, pDeny });
            cb?.onThoughtDelta?.('Checking memory before reply');
            cb?.onTextDelta?.('Hello ');
            cb?.onTextDelta?.('Partner!');
            return { text: 'Hello Partner!', stopReason: 'end_turn', toolCalls: 1, durationMs: 12, ttftMs: 4, inputTokens: 100, outputTokens: 20, model: 'test-m' };
          },
          async cancel() { cancelled = true; },
          async close() {},
        };
      },
      async dispose() {},
    };

    const mcpStub = {
      async start() {},
      async stop() {},
      getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0/mcp', headers: [] }; },
    };

    const rotated = [];
    const routes = [];
    const thoughts = [];
    bus.on('chat.rotated', (e) => rotated.push(e));
    bus.on('chat.route', (e) => routes.push(e));
    bus.on('chat.thought', (e) => thoughts.push(e));

    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const chat = new ChatLane({
      chatRoDir,
      engine: mockEngine,
      capabilityServer: mcpStub,
      memory: mem,
      tasks,
      billing,
      messageRepo: store.messages,
      maintenance: store.maintenance,
      eventBus: bus,
      slots: {
        identityTokens: 500,
        coreMemoryTokens: 1500,
        dynamicScopeTokens: 2000,
        maxSessionTurns: 2,
        maxSessionChars: 48000,
      },
    });

    await chat.sendMessage('First turn');
    assert.deepEqual(permissionsSeen[0].pAllow, { outcome: 'selected', optionId: 'allow' });
    assert.deepEqual(permissionsSeen[0].pDeny, { outcome: 'selected', optionId: 'deny' });
    assert.equal(rotated.length, 0);
    assert.ok(thoughts.length >= 1 && Boolean(thoughts[0].messageId));
    assert.ok(routes.some((r) => r.stage === 'session' && r.status === 'done'));
    assert.ok(routes.some((r) => r.stage === 'context' && r.status === 'done'));
    assert.ok(routes.some((r) => r.stage === 'inference' && r.status === 'done'));

    await chat.sendMessage('Second turn');
    assert.equal(rotated.length, 1);
    assert.equal(rotated[0].oldSessionId, 'sess_1');
    assert.equal(rotated[0].newSessionId, 'sess_2');

    const stopRes = await chat.stopActive();
    assert.equal(stopRes.stopped, true);
    assert.equal(cancelled, true);

    await chat.dispose();
    store.close();
  });
});

test('ChatLane auto-recovers with non-empty reply when L0 permission denial yields empty output', async () => {
  await withTempWorkspace(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const tasks = new TaskStoreService(store.tasks, bus);

    let callNum = 0;
    const mockEngine = {
      name: 'mock-recovery',
      async createSession(opts) {
        return {
          sessionId: 'sess_rec',
          async prompt(_text, cb) {
            callNum += 1;
            if (callNum === 1) {
              await opts.onPermission({
                sessionId: 'sess_rec',
                toolName: 'run_shell',
                title: 'ls -la',
                kind: 'execute',
                options: [{ optionId: 'deny', kind: 'reject_once', name: 'Deny' }],
              });
              return { text: '', stopReason: 'end_turn', toolCalls: 1, durationMs: 10 };
            }
            cb?.onTextDelta?.('当前暂未接入 browser-use 外部 MCP。');
            return { text: '当前暂未接入 browser-use 外部 MCP。', stopReason: 'end_turn', toolCalls: 0, durationMs: 8 };
          },
          async cancel() {},
          async close() {},
        };
      },
      async dispose() {},
    };

    const mcpStub = {
      async start() {},
      async stop() {},
      getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0/mcp', headers: [] }; },
    };

    const routes = [];
    const doneEvents = [];
    bus.on('chat.route', (e) => routes.push(e));
    bus.on('chat.done', (e) => doneEvents.push(e));

    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const chat = new ChatLane({
      chatRoDir,
      engine: mockEngine,
      capabilityServer: mcpStub,
      memory: mem,
      tasks,
      billing,
      messageRepo: store.messages,
      maintenance: store.maintenance,
      eventBus: bus,
      getDynamicCapabilities: () => [{ id: 'external_mcp_status', lane: 'task', summary: '外部 MCP: 暂未配置' }],
    });
    await chat.sendMessage('目前 browser use 用了吗');
    assert.equal(callNum, 2);
    assert.ok(routes.some((r) => r.stage === 'recovery' && r.status === 'done'));
    assert.match(doneEvents[0].content, /browser-use/);

    await chat.dispose();
    store.close();
  });
});

test('KithMcpServer and WebChannel bind 127.0.0.1, enforce auth, and serve API + static UI', async () => {
  await withTempWorkspace(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const tasks = new TaskStoreService(store.tasks, bus);

    const mcp = new KithMcpServer(createInternalToolSpecs({
      memorySearch: async (q, l) => mem.search(q, l),
      memorySave: async () => ({ ok: true, detail: 'ok' }),
      dispatchTask: async (i) => tasks.dispatchTask(i),
      inspectTask: async (id) => tasks.inspectTask(id),
      cancelTask: async () => { throw Error('unexpected cancellation'); },
    }));
    await mcp.start();
    const cfg = mcp.getMcpServerConfig('chat');
    const unauth = await fetch(cfg.url, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    const routes = [
      createChatTaskRoutes({
        chat: { getHistory: (l) => store.messages.listRecent(l ?? 20), sendMessage: async () => ({ messageId: 'm1' }), stopActive: async () => ({ stopped: false }) },
        tasks: { listTasks: (l) => tasks.listTasks(l), dispatchTask: (i) => tasks.dispatchTask(i), cancelTask: async () => { throw Error('unexpected cancellation'); } },
        approvals: { listPending: () => [], resolve: async () => null },
        emergencyStopAll: async () => ({ stoppedChat: false, cancelledTasks: 0 }),
      }),
      createKnowledgeRoutes({
        memory: mem,
        skills: { listSkills: () => [], readSkill: () => null },
        artifacts: store.artifacts,
      }),
      createOpsRoutes({
        proactive: { listState: () => ({ items: [], topics: [] }), ingestSignal: async () => ({ accepted: false, delivered: false }), recordFeedback: () => {} },
        evolution: { listRuns: () => [], applyL1Skill: () => ({}), approveAndMergeL3: () => ({}), rejectL3Run: () => ({}) },
        billing,
        getStatus: () => ({ engine: 'acp:gemini', activeSessionId: null, busy: false, activeLocks: [] }),
        maintenance: store.maintenance,
        archive: store.archive,
        doctor: { run: async () => ({ ok: true, checks: [], generatedAt: new Date().toISOString() }) },
        backup: { exportWorkspaceArchive: async () => ({ filename: 'b.tar.gz', buffer: Buffer.alloc(0) }) },
        observability: { testConnection: async () => ({ ok: true, engine: 'obs', latencyMs: 0, detail: 'ok' }) },
      }),
    ];
    const web = new WebChannel(path.resolve('web'), routes, bus, {
      port: 0,
      getHealthStatus: () => ({ engine: 'acp:gemini', activeSessionId: null, busy: false }),
    });
    await web.start();

    const base = `http://127.0.0.1:${web.getPort()}`;
    const authHeaders = { Authorization: `Bearer ${web.getAuthToken()}` };
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.ok, true);

    const putCore = await fetch(`${base}/api/memory/core`, {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '# Core\n\nLive HTTP update test', reason: 'http test' }),
    });
    assert.equal(putCore.status, 200);
    const memSnap = await (await fetch(`${base}/api/memory`, { headers: authHeaders })).json();
    assert.match(memSnap.core, /Live HTTP update test/);

    mem.upsertLesson({ scope: 'general', summary: 'Live lesson check', detail: 'verify search fallback' });
    const searchRes = await fetch(`${base}/api/memory/search?q=Live`, { headers: authHeaders });
    const searchJson = await searchRes.json();
    assert.equal(searchJson.memories.length, 0);
    assert.ok(searchJson.lessons.some((l) => l.summary === 'Live lesson check'));

    await web.stop();
    await mcp.stop();
    store.close();
  });
});
