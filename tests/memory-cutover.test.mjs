import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { registerWebRoutes } from '../dist/wiring/web-routes.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('fresh DB and migrated legacy v20 DB have no memory_fts or memory_docs while preserving lessons', (t) => {
  const freshDir = tmpDir('kith-cutover-fresh-');
  const migDir = tmpDir('kith-cutover-mig-');
  t.after(() => {
    fs.rmSync(freshDir, { recursive: true, force: true });
    fs.rmSync(migDir, { recursive: true, force: true });
  });

  // 1. Fresh DB via createSqliteStorage.
  const freshDbPath = path.join(freshDir, 'kith.db');
  const fresh = createSqliteStorage(freshDbPath, freshDir);
  assert.equal(fresh.getSchemaVersion(), LATEST_SCHEMA_VERSION);
  assert.equal(LATEST_SCHEMA_VERSION, 21);
  // Maintenance succeeds without deleted memory_fts.
  const maint = fresh.maintenance.runMaintenance();
  assert.equal(maint.optimized, true);
  fresh.close();

  const freshRaw = new DatabaseSync(freshDbPath, { readOnly: true });
  assert.equal(
    freshRaw.prepare("SELECT name FROM sqlite_master WHERE name IN ('memory_fts', 'memory_docs')").all().length,
    0,
  );
  freshRaw.close();

  // 2. Migrated legacy v20 DB with memory_docs + memory_fts + lessons rows.
  const migDbPath = path.join(migDir, 'kith.db');
  const legacyRaw = new DatabaseSync(migDbPath);
  assert.equal(runSqliteMigrations(legacyRaw, { projectSlug: (s) => s.toLowerCase() }, 20), 20);
  legacyRaw.exec(`
    CREATE TABLE IF NOT EXISTS memory_docs (path TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(path UNINDEXED, title, content, tokenize = 'unicode61');
    INSERT INTO memory_docs VALUES ('memory/core.md', 'Core', 'legacy doc', '2026-01-01T00:00:00.000Z');
    INSERT INTO memory_fts VALUES ('memory/core.md', 'Core', 'legacy doc');
    INSERT INTO lessons (id, scope, summary, detail, hit_count, created_at, updated_at)
      VALUES ('lesson_keep_1', 'general', 'Keep me', 'Preserved across v21', 4, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  legacyRaw.close();

  const migrated = createSqliteStorage(migDbPath, migDir);
  assert.equal(migrated.getSchemaVersion(), 21);
  const kept = migrated.memory.getLessonById('lesson_keep_1');
  assert.ok(kept);
  assert.equal(kept.summary, 'Keep me');
  assert.equal(kept.hitCount, 4);
  migrated.close();

  const checkRaw = new DatabaseSync(migDbPath, { readOnly: true });
  assert.equal(
    checkRaw.prepare("SELECT name FROM sqlite_master WHERE name IN ('memory_fts', 'memory_docs')").all().length,
    0,
  );
  checkRaw.close();
});

test('cutoverLegacyCore is gone from defaults and stripped from persisted settings', (t) => {
  const dir = tmpDir('kith-cutover-cfg-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal('cutoverLegacyCore' in DEFAULT_MEMORY_SERVICE_SETTINGS, false);
  const cfgPath = path.join(dir, 'config', 'settings.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    memoryService: { enabled: true, baseUrl: 'http://127.0.0.1:3195', cutoverLegacyCore: true },
  }), 'utf8');

  const store = new SettingsStore(dir);
  assert.equal('cutoverLegacyCore' in store.get().memoryService, false);
  store.update({ memoryService: { ...store.get().memoryService, enabled: true } });
  const persisted = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal('cutoverLegacyCore' in persisted.memoryService, false);
});

test('kith_memory_search and /api/memory/search route to memoryService recall when enabled and fallback to local lessons when disabled', async (t) => {
  const dir = tmpDir('kith-cutover-search-');
  const storage = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  const memory = new MemoryService(dir, storage.memory, bus, false);
  memory.init();
  memory.upsertLesson({ scope: 'general', summary: 'Alpha strategy', detail: 'Verify outputs before publish' });

  let enabled = true;
  const recallCalls = [];
  const fakeClient = {
    recall: async (input, auth) => {
      recallCalls.push({ input, auth });
      return {
        items: [{
          targetKind: 'memory', id: 'mem_1', revision: 2, kind: 'preference',
          text: 'Alpha preference from independent memory', basis: 'user_explicit',
          historicalOnly: false, sourceEventIds: [], artifactIds: [], occurredAt: '2026-12-25T00:00:00.000Z', source: 'primary',
        }],
        recentUnextractedEvents: [], suppressedStaleMemoryIds: [],
        committedSeq: 1, indexedThrough: 1, extractedThrough: 1, indexLagSeq: 0,
        tailScanned: false, engineStatus: 'ready', degraded: false,
      };
    },
  };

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
      client: fakeClient,
      syncNow: async () => ({}),
      getOutboxStats: () => ({ pending: 0, sending: 0, acked: 0, conflict: 0, failed: 0, lastCursorSeq: 0 }),
      dispose: () => {},
    },
  });

  const web = new WebChannel(path.resolve('web'), routes, bus, { port: 0, authToken: 'cut-tok' });
  await web.start();
  t.after(async () => {
    await web.stop();
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const tools = createInternalToolHandlers({
    workspaceDir: dir,
    workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => null },
    memory,
    tasks: { dispatchTask: () => { throw new Error('unused'); }, inspectTask: () => null },
    cancelTask: async () => ({ cancelled: false, task: null }),
    sandbox: { name: 'noop', exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
    skillLoader: { listSkills: () => [], readSkill: () => null },
    evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
    proactive: { scheduleWakeup: () => {} },
    loginPrompts: { request: async () => { throw new Error('unused'); } },
    memoryServiceClient: fakeClient,
    isMemoryServiceEnabled: () => enabled,
  });

  // Enabled: routes to memoryService.client.recall + local active lessons.
  const toolResOn = await tools.memorySearch('Alpha', 5, { lane: 'chat' });
  assert.equal(toolResOn.memories.length, 1);
  assert.equal(toolResOn.memories[0].path, 'memory:mem_1');
  assert.match(toolResOn.memories[0].snippet, /Alpha preference/);
  assert.equal(toolResOn.lessons.length, 1);
  assert.equal(recallCalls.at(-1).auth.role, 'supervisor');

  const httpResOn = await fetch(`http://127.0.0.1:${web.getPort()}/api/memory/search?q=Alpha`, {
    headers: { Authorization: 'Bearer cut-tok' },
  });
  assert.equal(httpResOn.status, 200);
  const httpJsonOn = await httpResOn.json();
  assert.equal(httpJsonOn.memories.length, 1);
  assert.equal(httpJsonOn.lessons.length, 1);

  // Empty/whitespace queries short-circuit to local active lessons without calling recall.
  const callsBeforeEmpty = recallCalls.length;
  const toolEmpty = await tools.memorySearch('   ', 5, { lane: 'chat' });
  assert.equal(toolEmpty.memories.length, 0);
  assert.equal(toolEmpty.lessons.length, 1);
  const httpEmptyRes = await fetch(`http://127.0.0.1:${web.getPort()}/api/memory/search?q=`, {
    headers: { Authorization: 'Bearer cut-tok' },
  });
  assert.equal(httpEmptyRes.status, 200);
  const httpEmptyJson = await httpEmptyRes.json();
  assert.equal(httpEmptyJson.memories.length, 0);
  assert.equal(httpEmptyJson.lessons.length, 1);
  assert.equal(recallCalls.length, callsBeforeEmpty);

  // Disabled: falls back cleanly to local active lessons scan only.
  enabled = false;
  const callsBefore = recallCalls.length;
  const toolResOff = await tools.memorySearch('Alpha', 5, { lane: 'chat' });
  assert.equal(toolResOff.memories.length, 0);
  assert.equal(toolResOff.lessons.length, 1);

  const httpResOff = await fetch(`http://127.0.0.1:${web.getPort()}/api/memory/search?q=Alpha`, {
    headers: { Authorization: 'Bearer cut-tok' },
  });
  const httpJsonOff = await httpResOff.json();
  assert.equal(httpJsonOff.memories.length, 0);
  assert.equal(httpJsonOff.lessons.length, 1);
  assert.equal(recallCalls.length, callsBefore);

  // kith_memory_save(target="core") refuses when enabled, works when disabled.
  const taskTools = createInternalToolHandlers({
    workspaceDir: dir,
    workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => null },
    memory,
    tasks: { dispatchTask: () => { throw new Error('unused'); }, inspectTask: () => ({ id: 't1', scopeId: 'main' }) },
    cancelTask: async () => ({ cancelled: false, task: null }),
    sandbox: { name: 'noop', exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }) },
    skillLoader: { listSkills: () => [], readSkill: () => null },
    evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
    proactive: { scheduleWakeup: () => {} },
    loginPrompts: { request: async () => { throw new Error('unused'); } },
    memoryServiceClient: fakeClient,
    isMemoryServiceEnabled: () => enabled,
  });
  enabled = true;
  await assert.rejects(() => taskTools.memorySave({ target: 'core', content: 'fact' }, { lane: 'task', taskId: 't1' }), /kith_memory_correct/);
  enabled = false;
  const saved = await taskTools.memorySave({ target: 'core', content: '# Operational Rules\nRule 1' }, { lane: 'task', taskId: 't1' });
  assert.equal(saved.ok, true);
});

test('setup-memory-cutover.mjs backs up DB/settings, writes 0600 tokens & plist, logs zero secrets, and is idempotent', (t) => {
  const root = tmpDir('kith-cutover-script-');
  const wsDir = path.join(root, 'workspace');
  const memDir = path.join(root, 'mem-data');
  const backupDir = path.join(root, 'backup');
  const plistPath = path.join(root, 'LaunchAgents', 'com.kith.memory.plist');
  const logPath = path.join(root, 'Logs', 'kith-memory.log');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.mkdirSync(path.join(wsDir, 'config'), { recursive: true });
  const storage = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir);
  storage.workstreams.upsert({
    slug: 'x-ops', workId: 'work_x_ops_1', title: 'X Ops', status: 'active', autonomy: 'draft',
    monitorIntervalSec: 300, monitorNetwork: false, maxTurnsPerBurst: 4,
    platforms: ['x'], cadence: 'daily', skillIds: [], keywords: [], updatedAt: '2026-12-25T00:00:00.000Z',
  });
  storage.close();

  fs.writeFileSync(path.join(wsDir, 'config', 'settings.json'), JSON.stringify({
    network: { proxyUrl: 'http://127.0.0.1:7890' },
    memoryService: { enabled: false, baseUrl: 'http://127.0.0.1:9999', ownerId: 'owner_test', sourceId: 'kith_test', cutoverLegacyCore: true },
  }, null, 2), 'utf8');
  fs.writeFileSync(path.join(wsDir, 'config', 'secrets.env'), '# unrelated\nEXISTING_KEY=keep_me\n', { mode: 0o600 });

  const scriptPath = path.resolve('scripts/setup-memory-cutover.mjs');
  execFileSync(process.execPath, ['--check', scriptPath]);

  const args = [
    scriptPath,
    '--workspace', wsDir,
    '--memory-dir', memDir,
    '--port', '3295',
    '--backup-dir', backupDir,
    '--plist-path', plistPath,
    '--log-path', logPath,
    '--root-dir', path.resolve('.'),
    '--node-bin', process.execPath,
  ];

  // Run 1
  const out1 = execFileSync(process.execPath, args, { encoding: 'utf8' });
  const res1 = JSON.parse(out1);
  assert.equal(res1.ok, true);
  assert.equal(res1.tokens.issued, 4);
  assert.equal(res1.tokens.reused, 0);
  assert.equal(out1.includes('kms_'), false, 'stdout must never leak any token value');

  // Verify backups exist with 0600
  assert.ok(fs.existsSync(path.join(backupDir, 'kith.db')));
  assert.ok(fs.existsSync(path.join(backupDir, 'settings.json')));
  assert.equal(fs.statSync(path.join(backupDir, 'kith.db')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(backupDir, 'settings.json')).mode & 0o777, 0o600);

  // Verify tokens.json and secrets.env permissions & contents (without logging secrets!)
  const tokensPath = path.join(memDir, 'tokens.json');
  const secretsPath = path.join(wsDir, 'config', 'secrets.env');
  assert.equal(fs.statSync(tokensPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(secretsPath).mode & 0o777, 0o600);
  const secretsRaw = fs.readFileSync(secretsPath, 'utf8');
  assert.match(secretsRaw, /EXISTING_KEY=keep_me/);
  for (const key of ['MEMORY_SYNC_TOKEN', 'MEMORY_SUPERVISOR_TOKEN', 'MEMORY_MUTATOR_TOKEN', 'MEMORY_WORK_X_OPS_TOKEN']) {
    const m = new RegExp(`^${key}=(kms_[^\\s]+)$`, 'm').exec(secretsRaw);
    assert.ok(m, `missing ${key}`);
    assert.equal(out1.includes(m[1]), false, `stdout leaked ${key}`);
  }

  // Verify plist
  const plist = fs.readFileSync(plistPath, 'utf8');
  assert.match(plist, /<string>com\.kith\.memory<\/string>/);
  assert.match(plist, /services\/memory\/dist\/bin-server\.js/);
  assert.match(plist, /<string>3295<\/string>/);
  assert.ok(plist.includes(memDir));
  assert.ok(plist.includes(logPath));

  // Verify settings.json updated & cutoverLegacyCore removed
  const settingsAfter = JSON.parse(fs.readFileSync(path.join(wsDir, 'config', 'settings.json'), 'utf8'));
  assert.equal(settingsAfter.network.proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(settingsAfter.memoryService.enabled, true);
  assert.equal(settingsAfter.memoryService.baseUrl, 'http://127.0.0.1:3295');
  assert.equal('cutoverLegacyCore' in settingsAfter.memoryService, false);

  // Run 2 (idempotency check + sidecar options in plist)
  const out2 = execFileSync(process.execPath, [...args, '--sidecar-url', 'http://127.0.0.1:8888', '--sidecar-timeout-ms', '15000'], { encoding: 'utf8' });
  const res2 = JSON.parse(out2);
  assert.equal(res2.ok, true);
  assert.equal(res2.tokens.issued, 0);
  assert.equal(res2.tokens.reused, 4);
  assert.equal(res2.sidecarUrl, 'http://127.0.0.1:8888');
  assert.equal(res2.sidecarTimeoutMs, 15000);
  const plist2 = fs.readFileSync(plistPath, 'utf8');
  assert.match(plist2, /<string>--sidecar-url<\/string>/);
  assert.match(plist2, /<string>http:\/\/127\.0\.0\.1:8888<\/string>/);
  assert.match(plist2, /<string>--sidecar-timeout-ms<\/string>/);
  assert.match(plist2, /<string>15000<\/string>/);
  assert.equal(fs.readFileSync(secretsPath, 'utf8'), secretsRaw);
  assert.equal(out2.includes('kms_'), false);
});
