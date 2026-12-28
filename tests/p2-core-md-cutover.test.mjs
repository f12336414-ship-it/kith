import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { CoreMemoryRetiredError, MemoryService } from '../dist/domain/memory/memory-service.js';
import { DEFAULT_CONTEXT_SLOTS } from '../dist/kernel/context-budget.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { storageName } from '../dist/kernel/project-slug.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { buildChatPrompt } from '../dist/runtime/sessions/chat-turn.js';
import { workerInstructions } from '../dist/runtime/workstreams/workstream-context.js';
import { registerWebRoutes } from '../dist/wiring/web-routes.js';
import { documents } from '../web/memory-documents.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWarmEntry(scopeId = 'main') {
  return {
    scopeId,
    handle: { sessionId: `sess_${scopeId}`, engine: 'api:mock' },
    seeded: false,
    busy: false,
    turnsInSession: 0,
    charsInSession: 0,
    lastUsedAt: Date.now(),
    lastCapSummaries: new Map(),
  };
}

test('P2: supervisor chat-turn never reads or injects core.md when memoryService.enabled === true (and preserves offline mode)', (t) => {
  const dir = tmpDir('kith-p2-chat-');
  const storage = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  t.after(() => {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sentinel = 'SENTINEL_PERSONAL_SECRET_CHAT_9911';
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'memory', 'core.md'), `# Legacy Core\n- ${sentinel}\n`, 'utf8');

  let memEnabled = true;
  const mem = new MemoryService(dir, storage.memory, bus, false, () => memEnabled);
  mem.init();
  mem.upsertLesson({ scope: 'general', summary: 'Keep lessons active under memory-service', detail: 'Lesson detail' });

  const ctxMgr = new ChatContextManager({ messageRepo: storage.messages, maintenance: storage.maintenance });
  storage.messages.append({
    id: 'msg_u1', sessionId: 's1', scopeId: 'main', role: 'user',
    content: 'Check current status', createdAt: '2026-12-26T10:00:00.000Z',
  });

  // 1a. Real MemoryService + isMemoryServiceEnabled=true -> zero core.md leak; lessons + recalledMemory preserved.
  const entryOn = makeWarmEntry('main');
  const builtOn = buildChatPrompt(
    {
      memory: mem,
      isMemoryServiceEnabled: () => true,
      prompts: { init() {}, load: () => ({ identity: 'IDENTITY_OK', workflows: 'WORKFLOWS_OK' }) },
      baseCapabilities: [{ id: 'kith_context_expand', lane: 'chat', summary: 'expand folded messages' }],
    },
    ctxMgr,
    DEFAULT_CONTEXT_SLOTS,
    entryOn,
    'msg_u2',
    'What is my focus?',
    [],
    [],
    '[Recalled Long-Term Memory]\n- User prefers concise replies',
  );
  assert.equal(builtOn.isBootstrap, true);
  assert.doesNotMatch(builtOn.payload, new RegExp(sentinel));
  assert.doesNotMatch(builtOn.payload, /## Core Memory/);
  assert.match(builtOn.payload, /IDENTITY_OK/);
  assert.match(builtOn.payload, /WORKFLOWS_OK/);
  assert.match(builtOn.payload, /Keep lessons active under memory-service/);
  assert.match(builtOn.payload, /User prefers concise replies/);
  assert.match(builtOn.payload, /Check current status/);

  // 1b. Even with a mock memory returning sentinel directly, chat-turn must NOT call readCore().
  let readCoreCalls = 0;
  const entryMock = makeWarmEntry('main');
  const builtMock = buildChatPrompt(
    {
      memory: {
        readCore: () => { readCoreCalls += 1; return sentinel; },
        listLessons: () => [],
      },
      isMemoryServiceEnabled: () => true,
    },
    ctxMgr,
    DEFAULT_CONTEXT_SLOTS,
    entryMock,
    'msg_u3',
    'Hello',
    [],
    [],
  );
  assert.equal(readCoreCalls, 0);
  assert.doesNotMatch(builtMock.payload, new RegExp(sentinel));

  // 1c. Standalone offline mode (memoryService.enabled === false) keeps backward compatibility.
  memEnabled = false;
  const entryOff = makeWarmEntry('main');
  const builtOff = buildChatPrompt(
    { memory: mem, isMemoryServiceEnabled: () => false },
    ctxMgr,
    DEFAULT_CONTEXT_SLOTS,
    entryOff,
    'msg_u4',
    'Offline check',
    [],
    [],
  );
  assert.match(builtOff.payload, /## Core Memory/);
  assert.match(builtOff.payload, new RegExp(sentinel));
});

test('P2: workstream-context never reads or injects core.md when memoryService.enabled === true (and preserves offline mode)', (t) => {
  const dir = tmpDir('kith-p2-workstream-');
  const storage = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  t.after(() => {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sentinel = 'SENTINEL_PERSONAL_SECRET_WORK_8822';
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'memory', 'core.md'), `# Legacy Core\n- ${sentinel}\n`, 'utf8');

  storage.messages.append({
    id: 'msg_ws1', sessionId: 's_ws', scopeId: 'ws:alpha', role: 'user',
    content: 'Keep draft concise and cite sources.', createdAt: '2026-12-26T10:00:00.000Z',
  });

  const wsContext = {
    slug: 'alpha',
    title: 'Alpha Editorial',
    status: 'active',
    autonomy: 'draft',
    platforms: ['csdn'],
    cadence: 'daily',
    waitFor: null,
    waitReason: null,
    artifactDir: 'alpha',
    focus: 'Draft technical analysis',
    nextStep: 'Outline section 2',
    progress: ['Collected benchmarks'],
    recentRuns: [],
  };
  const task = {
    id: 'task_ws_1',
    kind: 'workstream-step',
    title: 'Advance Alpha',
    scopeId: 'ws:alpha',
    status: 'running',
    queueProfile: 'workspace',
    payloadJson: JSON.stringify({ project: 'alpha', autonomy: 'draft' }),
  };
  const payload = { project: 'alpha', autonomy: 'draft' };

  // 2a. Enabled: readCore() is NOT called and sentinel is NOT injected, while unrelated goal plan and recent conversation are not injected into a worker.
  let readCoreCalls = 0;
  const partsOn = workerInstructions(task, payload, {
    workstreams: { getWorkContext: () => wsContext },
    memory: { readCore: () => { readCoreCalls += 1; return sentinel; } },
    messageRepo: storage.messages,
    isMemoryServiceEnabled: () => true,
  });
  const textOn = partsOn.join('\n\n');
  assert.equal(readCoreCalls, 0);
  assert.doesNotMatch(textOn, new RegExp(sentinel));
  assert.doesNotMatch(textOn, /Core memory and constraints:/);
  assert.match(textOn, /execution worker for workstream "alpha"/);
  assert.doesNotMatch(textOn, /Draft technical analysis/);
  assert.doesNotMatch(textOn, /Keep draft concise and cite sources\./);

  // 2b. Disabled: offline mode still reads and injects core.md.
  let memEnabled = false;
  const mem = new MemoryService(dir, storage.memory, bus, false, () => memEnabled);
  mem.init();
  const partsOff = workerInstructions(task, payload, {
    workstreams: { getWorkContext: () => wsContext },
    memory: mem,
    messageRepo: storage.messages,
    isMemoryServiceEnabled: () => false,
  });
  const textOff = partsOff.join('\n\n');
  assert.match(textOff, /Core memory and constraints:/);
  assert.match(textOff, new RegExp(sentinel));
});

test('P2: Web API GET/PUT /api/memory/core and GET /api/memory enforce core.md retirement when memoryService.enabled === true', async (t) => {
  const dir = tmpDir('kith-p2-web-');
  const storage = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  const corePath = path.join(dir, 'memory', 'core.md');
  const sentinelContent = '# Stale Personal Fact\n- SENTINEL_WEB_CORE_LEAK_7733\n';
  fs.mkdirSync(path.dirname(corePath), { recursive: true });
  fs.writeFileSync(corePath, sentinelContent, 'utf8');

  let enabled = true;
  const memory = new MemoryService(dir, storage.memory, bus, false, () => enabled);
  memory.init();
  memory.writeProject('alpha', '# Alpha Project\nStatus: active\n');
  memory.upsertLesson({ scope: 'general', summary: 'Visible lesson', detail: 'Keep visible' });

  const routes = [];
  registerWebRoutes({
    routes,
    storage,
    settings: new SettingsStore(dir),
    secrets: { get: () => undefined, listMasked: () => [], set: () => {}, delete: () => {} },
    memory,
    skillLoader: { listSkills: () => [], readSkill: () => null },
    localTools: {}, externalMcps: {}, billing: {}, evolution: {},
    proactive: {}, doctor: {}, backup: {}, observability: {}, observabilityUi: {},
    authService: {}, models: {}, review: {}, discovery: {},
    chatLane: { getStatus: () => ({ busy: false }) },
    taskLane: {}, tasks: {}, approvalGate: {}, locks: { listActive: () => [] },
    workstreams: { listWorkstreams: () => [] },
    workstreamActivity: {}, workstreamRuntime: {}, missions: {}, missionPromotion: {},
    loginPrompts: {}, emailService: {}, browserCoordinator: {}, browserLauncher: {},
    forScope: () => { throw new Error('unused'); },
    signalWatcher: {}, qqBotChannel: {}, qqQrBind: {}, weixinChannel: {},
    memoryService: {
      get enabled() { return enabled; },
      client: undefined,
      syncNow: async () => ({}),
      getOutboxStats: () => ({ pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: 0 }),
      dispose: () => {},
    },
  });

  const web = new WebChannel(path.resolve('web'), routes, bus, { port: 0, authToken: 'p2-tok' });
  await web.start();
  t.after(async () => {
    await web.stop();
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${web.getPort()}`;
  const headers = { Authorization: 'Bearer p2-tok', 'Content-Type': 'application/json' };

  // Enabled: PUT /api/memory/core -> 409 CORE_MD_RETIRED and file untouched on disk.
  const putResOn = await fetch(`${base}/api/memory/core`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ content: '# Overwrite attempt', reason: 'test' }),
  });
  assert.equal(putResOn.status, 409);
  assert.deepEqual(await putResOn.json(), {
    error: 'CORE_MD_RETIRED',
    message: 'Personal long-term memory is managed by kith-memory-service; local core.md writes are disabled.',
  });
  assert.equal(fs.readFileSync(corePath, 'utf8'), sentinelContent);

  // Enabled: GET /api/memory/core -> retired=true, managedBy='kith-memory-service', empty content (no sentinel leak).
  const getCoreOn = await fetch(`${base}/api/memory/core`, { headers });
  assert.equal(getCoreOn.status, 200);
  assert.deepEqual(await getCoreOn.json(), {
    content: '',
    retired: true,
    managedBy: 'kith-memory-service',
  });

  // Enabled: GET /api/memory -> core='' and coreRetired=true, never leaking stale sentinel.
  const getMemOn = await fetch(`${base}/api/memory`, { headers });
  assert.equal(getMemOn.status, 200);
  const memJsonOn = await getMemOn.json();
  assert.equal(memJsonOn.core, '');
  assert.equal(memJsonOn.coreRetired, true);
  assert.equal(memJsonOn.managedBy, 'kith-memory-service');
  assert.deepEqual(memJsonOn.projects, ['alpha.md']);
  assert.equal(memJsonOn.lessons.length, 1);

  // Also verify direct createKnowledgeRoutes with retired MemoryService (even without isMemoryServiceEnabled).
  const standaloneWeb = new WebChannel(path.resolve('web'), [
    createKnowledgeRoutes({
      memory,
      skills: { listSkills: () => [], readSkill: () => null },
      artifacts: storage.artifacts,
    }),
  ], bus, { port: 0, authToken: 'p2-tok2' });
  await standaloneWeb.start();
  t.after(async () => { await standaloneWeb.stop(); });
  const directPut = await fetch(`http://127.0.0.1:${standaloneWeb.getPort()}/api/memory/core`, {
    method: 'PUT',
    headers: { Authorization: 'Bearer p2-tok2', 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'blocked' }),
  });
  assert.equal(directPut.status, 409);
  assert.equal((await directPut.json()).error, 'CORE_MD_RETIRED');

  // Disabled: offline compatibility preserved.
  enabled = false;
  const getCoreOff = await fetch(`${base}/api/memory/core`, { headers });
  assert.equal(getCoreOff.status, 200);
  assert.deepEqual(await getCoreOff.json(), { content: sentinelContent, retired: false });

  const putResOff = await fetch(`${base}/api/memory/core`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ content: '# Offline Core Updated\nRule 1\n', reason: 'offline edit' }),
  });
  assert.equal(putResOff.status, 200);
  assert.deepEqual(await putResOff.json(), { ok: true });
  assert.equal(fs.readFileSync(corePath, 'utf8'), '# Offline Core Updated\nRule 1\n');
});

test('P2: MemoryService.writeCore refuses writes and MemoryGit stops tracking core.md when enabled (while preserving projects/lessons and offline mode)', (t) => {
  const dir = tmpDir('kith-p2-memgit-');
  const storage = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  t.after(() => {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let enabled = true;
  const mem = new MemoryService(dir, storage.memory, bus, true, () => enabled);
  mem.init();

  const corePath = path.join(dir, 'memory', 'core.md');
  assert.equal(fs.existsSync(corePath), false, 'init() must not create core.md when memoryService.enabled === true');

  // Simulate pre-existing core.md on disk with sentinel content.
  const sentinelContent = '# Pre-existing Core\n- SENTINEL_MEM_SERVICE_6644\n';
  fs.writeFileSync(corePath, sentinelContent, 'utf8');

  assert.equal(mem.readCore(), '', 'readCore() must return empty string when retired');
  assert.throws(
    () => mem.writeCore('# Attempted write', 'should fail'),
    (err) => err instanceof CoreMemoryRetiredError && err.code === 'CORE_MD_RETIRED' && err.statusCode === 409,
  );
  assert.equal(fs.readFileSync(corePath, 'utf8'), sentinelContent, 'core.md must remain untouched on disk');

  // Operational docs (projects/*.md and lessons/) still commit cleanly via MemoryGit without ever staging core.md.
  mem.writeProject('ops-doc', '# Ops Doc\nOperational note\n');
  mem.upsertLesson({ scope: 'ws:ops-doc', summary: 'Operational lesson', detail: 'SENTINEL_MEM_SERVICE_6644' });

  const trackedCore = execFileSync('git', ['ls-files', 'memory/core.md'], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(trackedCore, '', 'MemoryGit must NOT track memory/core.md when memoryService.enabled === true');
  const trackedProject = execFileSync('git', ['ls-files', 'memory/projects/ops-doc.md'], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(trackedProject, 'memory/projects/ops-doc.md');
  const expectedLessonRel = `lessons/${storageName('ws:ops-doc')}.md`;
  const trackedLesson = execFileSync('git', ['ls-files', expectedLessonRel], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(trackedLesson, expectedLessonRel);

  // forget() supersedes matching lessons without touching retired core.md.
  const forgot = mem.forget('SENTINEL_MEM_SERVICE_6644');
  assert.equal(forgot.removedCount, 1);
  assert.equal(fs.readFileSync(corePath, 'utf8'), sentinelContent);

  // Disabled (offline mode): writeCore(), readCore(), and MemoryGit tracking of core.md work normally.
  enabled = false;
  assert.equal(mem.readCore(), sentinelContent);
  mem.writeCore('# Offline Mode Core\n- Local rule active\n', 'offline update');
  assert.match(mem.readCore(), /Local rule active/);
  const trackedCoreOffline = execFileSync('git', ['ls-files', 'memory/core.md'], { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(trackedCoreOffline, 'memory/core.md');
});

test('P2: ChatLane end-to-end and Web memory-documents honor core.md retirement when memoryService.enabled === true', async (t) => {
  const dir = tmpDir('kith-p2-chatlane-');
  const storage = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  t.after(() => {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sentinel = 'SENTINEL_CHATLANE_E2E_5511';
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'memory', 'core.md'), `# Legacy\n- ${sentinel}\n`, 'utf8');

  const memory = new MemoryService(dir, storage.memory, bus, false, () => true);
  memory.init();
  const seenPrompts = [];
  const fakeEngine = {
    name: 'api:mock',
    async createSession() {
      return {
        sessionId: 'sess_p2_e2e',
        engine: 'api:mock',
        async prompt(text) {
          seenPrompts.push(text);
          return { text: 'ok', stopReason: 'end_turn', durationMs: 1 };
        },
        async cancel() {},
        async close() {},
      };
    },
    async dispose() {},
  };
  const chatLane = new ChatLane({
    chatRoDir: dir,
    workspaceDir: dir,
    engine: fakeEngine,
    capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/chat', headers: [] }) },
    memory,
    tasks: { listActiveTasks: () => [] },
    billing: { record: () => {} },
    messageRepo: storage.messages,
    maintenance: storage.maintenance,
    eventBus: bus,
    isMemoryServiceEnabled: () => true,
  });
  t.after(async () => { await chatLane.dispose(); });

  await chatLane.sendMessage('hello partner', { scopeId: 'main' });
  assert.equal(seenPrompts.length, 1);
  assert.doesNotMatch(seenPrompts[0], new RegExp(sentinel));
  assert.doesNotMatch(seenPrompts[0], /## Core Memory/);

  // Web UI document projection marks core.md read-only & empty when coreRetired is true.
  const [coreDoc] = documents({ core: sentinel, coreRetired: true, inbox: '', projects: [] }, new Map());
  assert.equal(coreDoc.content, '');
  assert.equal(coreDoc.readOnly, true);
});
