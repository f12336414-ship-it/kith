import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { acquireWorkspaceLease, createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EvolutionService } from '../dist/domain/evolution/evolution-service.js';
import { ChatContextManager } from '../dist/runtime/chat-context-manager.js';
import { ChatSessionPool } from '../dist/runtime/chat-session-pool.js';
import { ChatLane } from '../dist/runtime/chat-lane.js';
import { TaskStoreService } from '../dist/runtime/task-store-service.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { TaskCompletionCoordinator, deliverTaskFallback } from '../dist/runtime/task-completion-coordinator.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { AuthService } from '../dist/runtime/auth-service.js';

function harness(t) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-recovery-'));
  const db = path.join(ws, 'kith.db');
  const bus = new EventBus();
  const open = () => createSqliteStorage(db, ws);
  const store = open();
  t.after(() => {
    if (fs.existsSync(db)) {
      try { store.close(); } catch {}
    }
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals);
  return { ws, db, bus, store, tasks, open };
}

const create = (title, project = 'alpha') => ({ kind: 'research', title, project, payload: {} });
const result = (task) => ({ taskId: task.id, status: 'done', summary: 'Done', finishedAt: new Date().toISOString() });

test('A second process cannot reconcile another instance even if it selects another web port', (t) => {
  const { ws } = harness(t);
  const release = acquireWorkspaceLease(ws);
  try {
    assert.throws(() => acquireWorkspaceLease(path.join(ws, '.')), /in use/);
    execFileSync(process.execPath, ['--input-type=module', '-e', [
      "import { acquireWorkspaceLease } from './dist/adapters/storage/sqlite-database.js';",
      "import assert from 'node:assert/strict';",
      "assert.throws(() => acquireWorkspaceLease(process.argv[1]), /in use/);",
    ].join('\n'), ws], { stdio: 'pipe' });
  } finally { release(); }
  acquireWorkspaceLease(ws)();
});

test('Scoped idempotency and transactional outbox survive archive, crash, replay, and crash after append', (t) => {
  const { store, tasks, bus, open } = harness(t);
  const a = tasks.dispatchTask({ ...create('A'), idempotencyKey: 'shared' }).task;
  const b = tasks.dispatchTask({ ...create('A', 'beta'), idempotencyKey: 'shared' }).task;
  assert.notEqual(a.id, b.id);
  assert.throws(() => tasks.dispatchTask({ ...create('modified'), idempotencyKey: 'shared' }), /different instruction/);
  assert.equal(store.workstreams.findSlugByTaskId(a.id), 'alpha');
  assert.notEqual(tasks.dispatchTask(create('1')).task.id, tasks.dispatchTask(create('2')).task.id);
  assert.throws(() => tasks.dispatchTask({ ...create('x'), scopeId: 'ws:beta' }), /scope/);
  const raw = 'result '.repeat(400) + 'END_OF_ORIGINAL';
  store.tasks.markSideEffect(a.id);
  store.tasks.finish(result(a), raw);
  assert.equal(store.tasks.getById(a.id).deliveryStatus, 'pending');
  assert.ok(store.tasks.listProgressTasks().some((x) => x.id === a.id));
  const later = new Date(Date.now() + 120 * 86400000);
  assert.equal(store.archive.archiveOlderThan(90, later).archivedTasks, 0);
  store.close();
  const reopened = open();
  try {
    const deps = {
      eventBus: bus, outbox: reopened.tasks, shouldAutoFollowup: () => true,
      sendSystemFollowup: async () => assert.fail('Replay must not re-execute model tools'),
      deliverFallback: (r, text) => deliverTaskFallback({ messageRepo: reopened.messages, eventBus: bus }, r, text),
    };
    const beforeAck = new TaskCompletionCoordinator({ ...deps, outbox: {
      listPendingDeliveries: () => reopened.tasks.listPendingDeliveries(), ackDelivery() {},
    } });
    beforeAck.start();
    beforeAck.dispose();
    const coordinator = new TaskCompletionCoordinator(deps);
    coordinator.start();
    assert.equal(reopened.tasks.listPendingDeliveries().length, 0);
    assert.equal(reopened.tasks.getById(a.id).deliveryStatus, 'delivered');
    const delivered = reopened.messages.listRecent(10, 'ws:alpha');
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].content, /END_OF_ORIGINAL/);
    assert.equal(reopened.messages.listRecent(10, 'main').length, 0);
    assert.equal(reopened.archive.archiveOlderThan(90, later).archivedTasks, 1);
    assert.equal(reopened.tasks.getById(a.id), null);
    const archived = reopened.tasks.findByActiveIdempotencyKey('shared', 'ws:alpha');
    assert.equal(archived.id, a.id);
    assert.equal(archived.effectStarted, true);
    coordinator.dispose();
  } finally { reopened.close(); }
});

test('Legacy monthly archives accept scoped writes and retain their preexisting entries', (t) => {
  const { ws, store, open } = harness(t);
  store.close();
  const file = path.join(ws, 'archive', '2020-01.db');
  const cold = new DatabaseSync(file);
  cold.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,artifact_path TEXT,created_at TEXT);
    INSERT INTO messages VALUES ('old','s','user','old',NULL,'2020-01-02');`);
  cold.close();
  const reopened = open();
  try {
    reopened.messages.append({ id: 'new', sessionId: 's', scopeId: 'ws:b', role: 'assistant', content: 'hi', createdAt: '2020-01-03' });
    assert.equal(reopened.archive.archiveOlderThan().archivedMessages, 1);
  } finally { reopened.close(); }
  const inspect = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(inspect.prepare('SELECT scope_id FROM messages ORDER BY created_at').all().map(r => r.scope_id), ['main','ws:b']);
  } finally { inspect.close(); }
});

test('A failed outbox insert rolls back the terminal status and successful side effects survive restart', (t) => {
  const { store, db, tasks } = harness(t);
  const task = tasks.dispatchTask(create('side effect')).task;
  store.tasks.updateStatus(task.id, 'running');
  store.tasks.markSideEffect(task.id);
  const admin = new DatabaseSync(db);
  admin.exec("CREATE TRIGGER reject_outbox BEFORE INSERT ON pending_task_deliveries BEGIN SELECT RAISE(ABORT, 'full'); END;");
  admin.close();
  assert.throws(() => store.tasks.finish(result(task)), /full/);
  assert.equal(store.tasks.getById(task.id).status, 'running');
  assert.equal(store.tasks.listPendingDeliveries().length, 0);
  assert.deepEqual(tasks.reconcileOnStartup().needsCheckIds, [task.id]);
});

test('Final email, tool installation and sandbox handlers require live approval and release the permit on failure', async (t) => {
  const { ws } = harness(t);
  let calls = 0;
  let releases = 0;
  let approved = false;
  const run = async () => { calls++; throw new Error('failed action'); };
  const tools = createInternalToolHandlers({
    workspaceDir: ws, email: { sendEmail: run }, sandbox: { exec: run },
    evolution: { validateAndRegisterL2Tool: run },
    authorizeToolCall: async () => ({ approved, release: () => { releases++; } }),
  });
  const ctx = { lane: 'task', taskId: 't' };
  for (const fn of [tools.emailSend, tools.registerL2Tool, tools.sandboxExec]) {
    await assert.rejects(fn({}), /approval/);
    await assert.rejects(fn({}, ctx), /approval/);
  }
  assert.equal(calls, 0);
  approved = true;
  await assert.rejects(tools.emailSend({}, ctx), /failed action/);
  assert.equal(calls, 1);
  assert.equal(releases, 4);
});

test('A task token keeps its own scope when another chat is focused', async (t) => {
  const { tasks } = harness(t);
  const parent = tasks.dispatchTask(create('parent')).task;
  const tools = createInternalToolHandlers({
    tasks, getActiveWorkstreamSlug: () => 'beta', contextLookup: { searchContext: async i => i },
  });
  const ctx = { lane: 'task', taskId: parent.id };
  const child = await tools.dispatchTask({ kind: 'ops', title: 'nested', payload: {} }, ctx);
  assert.equal(child.task.scopeId, 'ws:alpha');
  assert.equal((await tools.contextSearch({ query: 'note' }, ctx)).scopeId, 'ws:alpha');
  await assert.rejects(tools.dispatchTask(create('cross', 'beta'), ctx), /scope/);
  await assert.rejects(tools.dispatchTask({ ...create('forged'), kind: 'workstream-step' }, ctx), /Reserved/);
});

test('Git memory revert removes stale index documents and restores the exact active lesson', (t) => {
  const { store, ws, bus } = harness(t);
  const memory = new MemoryService(ws, store.memory, bus);
  memory.init();
  memory.writeProject('项目甲', 'firstpoint');
  memory.writeProject('项目乙', 'secondpoint');
  assert.equal(memory.readProject('项目甲'), 'firstpoint');
  assert.equal(memory.readProject('项目乙'), 'secondpoint');
  assert.equal(memory.revertCommit(memory.listHistory()[0].hash), true);
  assert.equal(memory.search('secondpoint').memories.length, 0);
  const input = { scope: 'alpha', summary: 'learned', detail: 'one\ntwo' };
  memory.upsertLesson(input);
  memory.upsertLesson(input);
  memory.forget('learned');
  assert.equal(memory.search('').lessons.length, 0);
  assert.ok(memory.revertCommit(memory.listHistory()[0].hash));
  const [lesson] = memory.search('learned').lessons;
  assert.equal(lesson.detail, input.detail);
  assert.equal(lesson.hitCount, 2);
});

test('A late session is closed after reset and cannot displace fresh credentials', async () => {
  const pending = Promise.withResolvers();
  const closed = [];
  const handle = (sessionId) => ({ sessionId, close: async () => closed.push(sessionId) });
  let first = true;
  const pool = new ChatSessionPool({ maxWarmSessions: 1, createHandle: async () => {
    if (!first) return handle('new');
    first = false;
    return pending.promise;
  } });
  const stale = pool.acquire('main');
  await pool.resetAll();
  await pool.acquire('main');
  pending.resolve(handle('old'));
  await assert.rejects(stale, /superseded/);
  assert.equal(pool.getEntry('main').handle.sessionId, 'new');
  assert.deepEqual(closed, ['old']);
  await pool.dispose();
  let resets = 0;
  const settings = { acp: { preset: 'gemini', profileId: 'old' } };
  const auth = new AuthService({
    settings: { get: () => settings },
    oauth: { deleteProfile: () => { settings.acp.profileId = 'default'; return true; }, listProfiles: () => [] },
    onSessionReset: async () => { resets++; },
  });
  await auth.deleteAuthProfile('gemini', 'old');
  assert.equal(resets, 1);
});

test('A scoped topic reset, compaction watermark, full-text search and long artifact expansion agree', async (t) => {
  const { store } = harness(t);
  const scopeId = 'ws:alpha';
  const context = new ChatContextManager({ messageRepo: store.messages, maintenance: store.maintenance });
  const append = (id, content, artifactPath) => store.messages.append({ id, sessionId: 's', scopeId,
    role: 'assistant', content: content.slice(0, 1200), createdAt: new Date().toISOString(), artifactPath }, content);
  for (let i = 0; i < 7; ++i) append('old' + i, 'previous ' + i);
  context.compactScope(scopeId, true);
  assert.equal(context.compactScope(scopeId, true).compactedMessages, 0);
  assert.equal(context.buildScopeBootstrapData(scopeId).recentConversation.length, 2);
  context.startNewTopic(scopeId);
  assert.equal(context.buildScopeBootstrapData(scopeId).recentConversation.length, 0);
  const raw = 'a'.repeat(6400) + 'needle 针';
  append('long', raw, store.maintenance.offloadArtifact('demo', 'long.md', raw));
  for (const query of ['needle', '针']) {
    assert.equal((await context.searchContext({ scopeId, query })).hits[0].id, 'long');
  }
  const first = (await context.expandContext({ scopeId, messageId: 'long' })).target;
  const next = (await context.expandContext({ scopeId, messageId: 'long', offset: first.nextOffset })).target;
  assert.equal(first.artifactContent + next.artifactContent, raw);
});

test('Chat never resumes a stopped blank turn and emits only redacted streams and scoped lessons', async (t) => {
  const { store, tasks, bus, ws } = harness(t);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const events = [];
  for (const name of ['chat.thought', 'chat.delta']) bus.on(name, (e) => events.push(e.delta));
  const mem = new MemoryService(ws, store.memory, bus, false);
  mem.init();
  for (const scope of ['alpha','beta','general']) mem.upsertLesson({ scope, summary: 'lesson-' + scope, detail: 'ok' });
  mem.forget('lesson-general');
  tasks.dispatchTask(create('hidden-task', 'beta'));
  let prompts = 0;
  const chat = new ChatLane({
    chatRoDir: ws, eventBus: bus, memory: mem, tasks, messageRepo: store.messages, maintenance: store.maintenance,
    capabilityServer: { getMcpServerConfig: () => ({}) }, billing: { record() {} },
    engine: { name: 'fake', createSession: async () => ({
      sessionId: 's', cancel: async () => finish.resolve(), close: async () => {},
      async prompt(text, cb) {
        prompts++;
        assert.match(text, /lesson-alpha/);
        assert.doesNotMatch(text, /lesson-beta|lesson-general|hidden-task/);
        for (const fn of [cb.onTextDelta,cb.onThoughtDelta]) {
          fn('sk-abcde'); fn('fghijklmnopqrstuvwxyz\n');
        }
        started.resolve();
        await finish.promise;
        return { text: '', stopReason: 'cancelled', durationMs: 1, toolCalls: 0 };
      },
    }) },
  });
  const job = chat.sendMessage('hello', { scopeId: 'ws:alpha' });
  await Promise.race([started.promise, job]);
  await chat.stopActive();
  await assert.rejects(job, /cancelled/);
  assert.equal(prompts, 1);
  assert.equal(events.length, 2);
  assert.doesNotMatch(events.join(''), /abcdef/);
  await chat.dispose();
});

test('Wakeup callback failure, busy work and rescheduling never consume the new wakeup', async (t) => {
  const { store, bus } = harness(t);
  const engine = new ProactiveEngine(store.proactive, {}, { notify: async () => {} }, bus);
  const item = { topicKey: 'ws:a', note: 'resume', wakeAtIso: new Date(0).toISOString() };
  engine.scheduleWakeup(item);
  engine.setWakeupHandler(() => { throw new Error('busy'); });
  await assert.rejects(engine.checkTransitionWindow(), /busy/);
  engine.setWakeupHandler(() => 'defer');
  await engine.checkTransitionWindow();
  assert.equal(store.proactive.listDueWakeups(new Date().toISOString()).length, 1);
  const future = new Date(Date.now() + 60000).toISOString();
  engine.setWakeupHandler(() => { engine.scheduleWakeup({ ...item, wakeAtIso: future }); return true; });
  await engine.checkTransitionWindow();
  assert.equal(store.proactive.listDueWakeups(future)[0].wakeAtIso, future);
  engine.dispose();
});

test('L2 publication never replaces a verified script on test failure or changed test input', async (t) => {
  const { store, ws, bus } = harness(t);
  let code = 0;
  let tamper = false;
  const evo = new EvolutionService(ws, ws, store.evolution, { exec: async ({workDir}) => {
    if (tamper) fs.writeFileSync(path.join(workDir, 'run.js'), 'changed');
    return { exitCode: code, stdout: '', stderr: '', timedOut: false };
  } }, bus);
  await evo.validateAndRegisterL2Tool('example', 'run.js', 'original', 'test');
  for (const change of [false, true]) {
    code = change ? 0 : 1;
    tamper = change;
    const rejected = await evo.validateAndRegisterL2Tool('example', 'run.js', 'replacement', 'test');
    assert.equal(rejected.status, 'failed');
    assert.equal(fs.readFileSync(path.join(ws, 'tools/example/run.js'), 'utf8'), 'original');
  }
});

test('A failed credential write keeps the waiter and request intact and rolls back earlier fields', async () => {
  const { LoginPromptManager } = await import('../dist/runtime/login-prompt-manager.js');
  const secrets = new Map();
  let simulateFailure = true;
  const prompts = new LoginPromptManager({
    isRunning: async () => false, cdpUrl: 'http://127.0.0.1', openUrl: async () => ({ launched: true, targetId: 'right-tab' }),
  }, {
    get: key => secrets.get(key), remove: key => secrets.delete(key),
    set: (key, value) => {
      if (key.endsWith('PASSWORD') && simulateFailure) throw new Error('Unable to save');
      secrets.set(key, value);
    },
  }, { notify: async () => {} }, new EventBus());
  const wait = prompts.request({ site: 'demo', url: 'https://example.invalid', reason: 'demo', scopeId: 'ws:alpha', waitForCompletion: true });
  await new Promise(resolve => setImmediate(resolve));
  const [record] = prompts.listPending();
  assert.equal(record.browserTargetId, 'right-tab');
  assert.equal(record.scopeId, 'ws:alpha');
  const input = { username: 'test', password: 'synthetic' };
  await assert.rejects(prompts.complete(record.id, input), /Unable to save/);
  assert.equal(secrets.size, 0);
  assert.equal(prompts.listPending()[0].id, record.id);
  simulateFailure = false;
  await prompts.complete(record.id, input);
  assert.equal((await wait).status, 'completed');
  assert.equal(prompts.listPending().length, 0);
  prompts.dispose();
});

test('Stopping one scope preserves queued work in other scopes. A replay fetches the saved full reply without another model call', async (t) => {
  const { store, tasks, bus, ws } = harness(t);
  const memory = new MemoryService(ws, store.memory, bus, false);
  memory.init();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const full = '完整回复'.repeat(650);
  let calls = 0;
  const make = () => new ChatLane({
    chatRoDir: ws, eventBus: bus, memory, tasks, messageRepo: store.messages, maintenance: store.maintenance,
    capabilityServer: { getMcpServerConfig: () => ({}) }, billing: { record() {} },
    engine: { name: 'fake', createSession: async () => ({
      sessionId: 'mock', cancel: async () => release.resolve(), close: async () => {},
      async prompt() {
        if (++calls === 1) {
          started.resolve();
          await release.promise;
        }
        return { text: full, stopReason: 'end_turn', durationMs: 2, toolCalls: 0 };
      },
    }) },
  });
  const chat = make();
  const interrupted = assert.rejects(chat.sendMessage('stop me', { scopeId: 'ws:a' }), /cancelled/);
  await started.promise;
  const opts = { requestId: 'wx-example-message', scopeId: 'main' };
  const next = chat.sendMessage('incoming', opts);
  assert.equal((await chat.stopActive('main')).stopped, false);
  assert.equal((await chat.stopActive('ws:a')).stopped, true);
  await interrupted;
  assert.equal((await next).reply, full);
  await chat.dispose();
  const restarted = make();
  assert.equal((await restarted.sendMessage('incoming', opts)).reply, full);
  assert.equal(store.messages.listRecent(10, 'main').length, 2);
  assert.equal(calls, 2);
  await restarted.dispose();
});

test('Structured task data stays parseable after redaction and partial failure preserves the failure reason', (t) => {
  const { tasks, bus, store } = harness(t);
  const input = { ...create('export'), resourceKeys: [' site ', 'site'], idempotencyKey: 'job', payload: {
    key: 'ordinary', example: { clientSecret: 'private', token: 'hidden' }, note: 'password=abcdefgh\nnext line',
  } };
  const task = tasks.dispatchTask(input).task;
  const record = JSON.parse(task.payloadJson);
  assert.equal(record.key, 'ordinary');
  assert.equal(record.note, 'password=[REDACTED]\nnext line');
  assert.doesNotMatch(task.payloadJson, /private|hidden|abcdefgh/);
  assert.equal(tasks.dispatchTask({ ...input, resourceKeys: ['site'] }).deduplicated, true);
  assert.throws(() => tasks.dispatchTask({ ...input, resourceKeys: ['other'] }), /different instruction/);
  deliverTaskFallback({ eventBus: bus, messageRepo: store.messages }, {
    ...result(task), scopeId: task.scopeId, status: 'failed', summary: 'upload failed',
  }, 'partial output');
  assert.match(store.messages.listRecent(1, task.scopeId)[0].content, /upload failed[\s\S]+partial output/);
});
