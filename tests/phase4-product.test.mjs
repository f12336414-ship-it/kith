import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInternalToolSpecs, toCapabilityDescriptors } from '../dist/adapters/capabilities/internal-tools.js';
import { buildBrowserLaunchArgs, resolveBrowserProxyUrl } from '../dist/adapters/browser/local-browser-launcher.js';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { createOpsRoutes } from '../dist/adapters/channels/web-routes-ops.js';
import { inspectAuthStatus } from '../dist/adapters/config/auth-inspector.js';
import { extractAuthorizationCode, OAuthManager } from '../dist/adapters/config/oauth-manager.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { resolveEffortModelId } from '../dist/adapters/engines/acp/acp-launch.js';
import { AcpEngine } from '../dist/adapters/engines/acp/acp-engine.js';
import { ModelProviderEngine } from '../dist/adapters/engines/llm/model-provider-engine.js';
import { ModelRouter } from '../dist/runtime/model-routing.js';
import { ModelService } from '../dist/runtime/model-service.js';
import { createModelRoutes } from '../dist/adapters/channels/web-routes-models.js';
import { LangfuseObserver } from '../dist/adapters/observability/langfuse-observer.js';
import { LangfuseUiAuth } from '../dist/adapters/observability/langfuse-ui-auth.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { SignalWatcher } from '../dist/adapters/signals/signal-watcher.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { WorkspaceBackup } from '../dist/adapters/storage/workspace-backup.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { buildPartnerBootstrapPrompt, buildTurnEnvelope } from '../dist/kernel/context-budget.js';
import { classifyChatEffort, classifyTaskEffort } from '../dist/kernel/effort-router.js';
import { AuthService } from '../dist/runtime/auth-service.js';
import { DoctorService } from '../dist/runtime/doctor.js';
import { formatBoundSitesSummary, LoginPromptManager } from '../dist/runtime/sessions/login-prompt-manager.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';

function makeWritableTree(target) {
  if (!fs.existsSync(target)) return;
  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(target)) makeWritableTree(path.join(target, entry));
  }
  try { fs.chmodSync(target, 0o777); } catch {}
}

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-p4-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      makeWritableTree(dir);
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

test('SettingsStore, SecretsStore (masked), ExternalMcpManager, and ModelProviderEngine integrate cleanly', async () => {
  await withTempWs(async (ws) => {
    const settings = new SettingsStore(ws);
    assert.deepEqual(settings.get().models.connections, []);
    const cfg = { provider: 'openai-compatible', model: 'qwen-test', baseUrl: 'http://127.0.0.1:1/v1', apiKeySecretName: 'CUSTOM_KEY' };
    const updated = settings.update({ models: { ...settings.get().models, revision: 2 } });
    assert.equal(new SettingsStore(ws).get().models.revision, updated.models.revision);

    const clis = settings.detectAcpClis();
    assert.ok(Array.isArray(clis) && clis.length >= 4);

    const secrets = new SecretsStore(ws);
    secrets.set('CUSTOM_KEY', 'sk-super-secret-value-999');
    const masked = secrets.listMasked(['CUSTOM_KEY', 'MISSING_KEY']);
    const customEntry = masked.find((m) => m.key === 'CUSTOM_KEY');
    assert.equal(customEntry.configured, true);
    assert.doesNotMatch(customEntry.masked, /super-secret/);
    secrets.remove('CUSTOM_KEY');
    assert.equal(secrets.listMasked(['CUSTOM_KEY']).find((m) => m.key === 'CUSTOM_KEY').configured, false);

    const mcps = new ExternalMcpManager(ws, secrets);
    secrets.set('MCP_TOKEN', 'tok-xyz');
    mcps.saveConfigs([
      { name: 'my-mcp', transport: 'http', url: 'http://127.0.0.1:9999/mcp', allowedLanes: ['task'], tags: [], riskLevel: 'low', enabled: true },
      { name: 'browser-use', transport: 'stdio', command: '/usr/bin/browser-use', args: ['--mcp'], env: { FOO: 'bar' }, envSecrets: { API_TOKEN: 'MCP_TOKEN' }, allowedLanes: ['chat', 'task'], tags: ['browser'], riskLevel: 'medium', enabled: true },
    ]);
    assert.equal(mcps.listConfigs().length, 2);
    const chatMcps = mcps.getServersForLane('chat');
    assert.equal(chatMcps.length, 1);
    assert.equal(chatMcps[0].name, 'browser-use');
    assert.deepEqual(chatMcps[0].env, [{ name: 'FOO', value: 'bar' }, { name: 'API_TOKEN', value: 'tok-xyz' }]);
    assert.equal(mcps.getServersForLane('task', []).length, 0);
    assert.equal(mcps.getServersForLane('task', ['browser']).length, 2);
    secrets.remove('MCP_TOKEN');

    const dummyHandlers = {
      memorySearch: async () => ({ memories: [], lessons: [] }),
      memorySave: async () => ({ ok: true, detail: 'ok' }),
      dispatchTask: async () => { throw new Error('unused'); },
      inspectTask: async () => null,
      cancelTask: async () => ({ cancelled: false, task: null }),
    };
    const specs = createInternalToolSpecs({
      ...dummyHandlers,
      sandboxExec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
      requestLogin: async () => ({ status: 'cancelled', method: 'credentials' }),
    });
    const chatCaps = toCapabilityDescriptors(specs);
    assert.ok(chatCaps.some((c) => c.id === 'kith_request_login'));
    assert.ok(!chatCaps.some((c) => c.id === 'kith_sandbox_exec'));

    const mp = new ModelProviderEngine(cfg, secrets, specs);
    const probe = await mp.testConnection();
    assert.equal(probe.ok, false);
    assert.match(probe.detail, /密钥/);
    await mp.dispose();

    const acp = new AcpEngine({ preset: 'custom', customCommand: 'nonexistent-kith-cli-xyz' });
    const acpProbe = await acp.testConnection();
    assert.equal(acpProbe.ok, false);
    assert.match(acpProbe.detail, /ENOENT|nonexistent-kith-cli-xyz|exited/i);
    await acp.dispose();
  });
});

test('Memory Git Time Machine lists history, shows diff, reverts commit, and manages projects/lessons', async () => {
  await withTempWs((ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, true);
    mem.init();

    mem.writeCore('# Core\n\nVersion 1', 'v1');
    mem.writeCore('# Core\n\nVersion 2 mistake', 'v2');
    mem.writeProject('kith-mvp', '# Kith MVP\nGoals');
    assert.deepEqual(mem.listProjects(), ['kith-mvp.md']);
    assert.match(mem.readProject('kith-mvp.md'), /Kith MVP/);

    const history = mem.listHistory(10);
    const badCommit = history.find((h) => h.message.includes('v2'));
    assert.ok(badCommit);
    const diff = mem.getDiff(badCommit.hash);
    assert.match(diff, /Version 2 mistake/);

    assert.equal(mem.revertCommit(badCommit.hash), true);
    assert.match(mem.readCore(), /Version 1/);
    assert.doesNotMatch(mem.readCore(), /Version 2 mistake/);

    const l = mem.upsertLesson({ scope: 'git', summary: 'Check diff', detail: 'Always inspect' });
    assert.equal(mem.deleteLesson(l.id), true);
    assert.equal(mem.listLessons('git').length, 0);
    store.close();
  });
});

test('WorkspaceBackup excludes secrets.env, SignalWatcher detects new files, and SqliteStorage protects artifact reads', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();

    const secrets = new SecretsStore(ws);
    secrets.set('TOP_SECRET', 'never-export-this');
    new SettingsStore(ws);

    const artPath = store.artifacts.offloadArtifact('task_1', 'trace.json', '{"ok":true}');
    assert.equal(store.artifacts.readArtifact(artPath), null);
    assert.equal(store.artifacts.readArtifact(artPath, {includeDiagnostics:true}), '{"ok":true}');
    assert.equal(store.artifacts.readArtifact('../config/secrets.env'), null);
    assert.ok(store.maintenance.getDbStats().dbSizeBytes >= 0);

    const backup = new WorkspaceBackup(ws);
    const archive = await backup.exportWorkspaceArchive();
    assert.match(archive.filename, /\.tar\.gz$/);
    const tgzPath = path.join(ws, 'out.tar.gz');
    fs.writeFileSync(tgzPath, archive.buffer);
    const listing = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' });
    assert.match(listing, /memory\/core\.md/);
    assert.match(listing, /config\/settings\.json/);
    assert.doesNotMatch(listing, /secrets\.env/);

    const inboxWatch = path.join(ws, 'watch-inbox');
    fs.mkdirSync(inboxWatch, { recursive: true });
    fs.writeFileSync(path.join(inboxWatch, 'clip1.mp4'), 'video-bytes', 'utf8');

    const pro = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const watcher = new SignalWatcher(
      { pollIntervalMs: 60_000, watchDirs: [{ id: 'vid', path: inboxWatch, topicKey: 'video', enabled: true }], feeds: [] },
      async (sig) => { await pro.ingestSignal(sig); }
    );
    assert.equal(await watcher.pollOnce(), 1);
    assert.equal(await watcher.pollOnce(), 0);
    assert.ok(pro.listState().items.length >= 1);

    watcher.stop();
    pro.dispose();
    store.close();
  });
});

test('WebChannel exposes mature settings, doctor, memory history, and backup endpoints', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, true);
    mem.init();
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const oauthMgr = new OAuthManager(ws, settings);
    const locks = new ResourceLockManager(store.locks);
    const backup = new WorkspaceBackup(ws);
    const stubEngine = { name: 'stub', async createSession() { throw new Error('unused'); }, async testConnection() { return { ok: true, engine: 'stub', latencyMs: 1, detail: 'ok' }; }, async dispose() {} };
    const factory = () => stubEngine;
    const mcps = { listConfigs: () => [] };
    const models = new ModelService({ settings, keys: secrets.modelKeys, oauth: oauthMgr, factory, mcps,
      tasks: store.tasks, workstreams: store.workstreams, onChange() {} });
    const router = new ModelRouter('chat', settings, factory, mcps);
    const doctor = new DoctorService(settings, router, router, { name: 'stub-sbx', async exec() { return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }; } }, store.maintenance, locks);
    const authSvc = new AuthService({
      settings,
      secrets,
      oauth: oauthMgr,
      inspector: {
        inspectAuthStatus: (cfg, home) => inspectAuthStatus(cfg, secrets.modelKeys, ws, home),
        probeUpstreamNetwork: async (proxyUrl) => ({ ok: false, latencyMs: 1, detail: proxyUrl ? `tested:${proxyUrl}` : 'tested:direct' }),
      },
    });

    const routes = [
      createModelRoutes(models),
      createKnowledgeRoutes({ memory: mem, skills: { listSkills: () => [], readSkill: () => null }, artifacts: store.artifacts }),
      createOpsRoutes({
        proactive: { listState: () => ({ items: [], topics: store.proactive.listTopics() }), ingestSignal: async () => ({ accepted: false, delivered: false }), recordFeedback: () => {} },
        evolution: { listRuns: () => [], applyL1Skill: () => ({}), approveAndMergeL3: () => ({}), rejectL3Run: () => ({}) },
        billing: store.usage,
        getStatus: () => ({ engine: router.name, activeSessionId: null, busy: false, activeLocks: [] }),
        maintenance: store.maintenance,
        archive: store.archive,
        doctor,
        backup,
        observability: { testConnection: async () => ({ ok: true, engine: 'langfuse', latencyMs: 2, detail: 'mock langfuse ok' }) },
      }),
      createAuthSettingsRoutes({
        settings,
        updateSettings: async (p) => settings.update(p),
        auth: authSvc,
        externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
      }),
    ];

    const sessions=new WebSessions(ws,ws);
    const web = new WebChannel(path.resolve('web'), routes, bus, { port: 0,sessions });
    await web.start();
    const base = `http://127.0.0.1:${web.getPort()}`;
    const auth = { Authorization: `Bearer ${web.getAuthToken()}` };

    const paired=await fetch(base+'/api/session/pair',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({code:sessions.issue()})});
    assert.equal(paired.status,200);
    const owner={Cookie:paired.headers.get('set-cookie').split(';')[0],Origin:base};
    assert.equal((await fetch(base+'/api/settings',{headers:auth})).status,403);
    assert.equal((await fetch(base+'/api/settings',{method:'PUT',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({network:{proxyUrl:'http://127.0.0.1:7897'}})})).status,403);
    const proxyFixture='http://fixture:dummy-secret@127.0.0.1:7897';
    const setNetwork=proxyUrl=>fetch(base+'/api/settings',{method:'PUT',headers:{...owner,'Content-Type':'application/json'},body:JSON.stringify({network:{proxyUrl}})});
    const redacted=await (await setNetwork(proxyFixture)).json();
    assert.equal(redacted.settings.network.proxyUrl,'[已隐藏]');assert.doesNotMatch(JSON.stringify(redacted),/dummy-secret/);
    assert.equal((await setNetwork('[已隐藏]')).status,200);assert.equal(settings.get().network.proxyUrl,new URL(proxyFixture).href);
    assert.doesNotMatch(JSON.stringify(await (await fetch(base+'/api/settings',{headers:owner})).json()),/dummy-secret/);
    assert.equal((await setNetwork('socks5://[::1]:1080')).status,400);
    const setRes = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ network: { proxyUrl: 'http://127.0.0.1:7897' } }),
    });
    assert.equal(setRes.status, 200);
    assert.equal((await setRes.json()).settings.network.proxyUrl, 'http://127.0.0.1:7897/');
    const send = async (path, body, method = 'POST') => fetch(base + path, {
      method, headers: { ...(path==='/api/settings'?owner:auth), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await send('/api/settings', { models: { revision: 3 } }, 'PUT')).status, 400);
    const test = await (await send('/api/models/probe', { revision: 0, kind: 'api', name: 'test', maxTasks: 2,
      provider: 'google', model: 'sample', key: 'AIzaInlineAuth98765' })).json();
    assert.equal(test.ok, true);
    assert.doesNotMatch(JSON.stringify(test), /AIzaInlineAuth98765/);
    const saved = await (await send('/api/models/connections', { token: test.token })).json();
    const choice = { connectionId: saved.id, model: 'sample' };
    const assigned = await send('/api/models/routes', { revision: 1, defaults: { chat: choice, task: choice }, workstreams: {} }, 'PUT');
    assert.equal(assigned.status, 200);
    const authJson = await (await fetch(base + '/api/settings', { headers: owner })).json();
    assert.equal(authJson.authStatus.authorized, true);
    assert.doesNotMatch(JSON.stringify(authJson), /AIzaInlineAuth98765/);

    const secPut = await fetch(`${base}/api/secrets`, {
      method: 'PUT',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'GEMINI_API_KEY', value: 'AIzaTestSecret123456' }),
    });
    const secJson = await secPut.json();
    assert.equal(secJson.secrets[0].configured, true);
    assert.doesNotMatch(JSON.stringify(secJson), /AIzaTestSecret123456/);

    const docRes = await (await fetch(`${base}/api/doctor`, { headers: auth })).json();
    assert.equal(docRes.overallOk, true);

    const histRes = await (await fetch(`${base}/api/memory/history`, { headers: auth })).json();
    assert.ok(histRes.history.length >= 1);

    const bakRes = await fetch(`${base}/api/backup/export`, { headers: auth });
    assert.equal(bakRes.status, 200);
    assert.match(bakRes.headers.get('content-disposition'), /kith-workspace-backup-/);

    const profList = await (await fetch(`${base}/api/auth/profiles?preset=gemini`, { headers: owner })).json();
    assert.ok(Array.isArray(profList.profiles) && profList.profiles[0].id === 'default');

    const netProbe = await (await fetch(`${base}/api/network/probe`, {
      method: 'POST',
      headers: { ...owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ proxyUrl: 'http://127.0.0.1:7897' }),
    })).json();
    assert.equal(netProbe.detail, 'tested:http://127.0.0.1:7897/');

    const lfProbe = await (await fetch(`${base}/api/observability/test`, { method: 'POST', headers: auth })).json();
    assert.equal(lfProbe.ok, true);
    assert.equal(lfProbe.engine, 'langfuse');

    await web.stop();
    oauthMgr.dispose();
    store.close();
  });
});

test('inspectAuthStatus detects unconfigured state, local Gemini OAuth, and API key auth without leaking secrets', async () => {
  await withTempWs(async (fakeHome) => {
    const settings = new SettingsStore(fakeHome);
    const secrets = new SecretsStore(fakeHome);

    // Clear process env keys in-memory check by using fakeHome without oauth files
    const st0 = inspectAuthStatus(settings.get(), secrets, fakeHome);
    assert.equal(st0.localCliAuth.gemini.loggedIn, false);

    // Create fake ~/.gemini/oauth_creds.json & google_accounts.json
    const gemDir = path.join(fakeHome, '.gemini');
    fs.mkdirSync(gemDir, { recursive: true });
    fs.writeFileSync(path.join(gemDir, 'oauth_creds.json'), '{"access_token":"secret-do-not-read"}', 'utf8');
    fs.writeFileSync(path.join(gemDir, 'google_accounts.json'), '{"active":"partner@example.com"}', 'utf8');

    const stHint = inspectAuthStatus(settings.get(), secrets, fakeHome);
    assert.equal(stHint.localCliAuth.gemini.loggedIn, true);
    assert.equal(stHint.localCliAuth.gemini.account, 'partner@example.com');
    assert.doesNotMatch(JSON.stringify(stHint), /secret-do-not-read/);

    const select = connection => settings.update({ models: { revision: 1, defaults: { chat: { connectionId: 'a', model: '' } },
      connections: [{ id: 'a', name: 'test', ...connection }], workstreams: {} } });
    select({ kind: 'acp', acp: { preset: 'gemini', authMethod: 'oauth-personal' } });
    const stLegacyOauth = inspectAuthStatus(settings.get(), secrets, fakeHome);
    assert.equal(stLegacyOauth.authorized, false);
    assert.match(stLegacyOauth.summary, /停用/);

    // Antigravity CLI (agy) OAuth token + meta.json account succeeds
    const agyCliDir = path.join(gemDir, 'antigravity-cli');
    fs.mkdirSync(agyCliDir, { recursive: true });
    fs.writeFileSync(path.join(agyCliDir, 'antigravity-oauth-token'), '{"access_token":"secret-agy"}', 'utf8');
    fs.writeFileSync(path.join(fakeHome, 'meta.json'), '{"account":"agy-partner@example.com"}', 'utf8');
    select({ kind: 'acp', acp: { preset: 'agy', authMethod: '' } });
    const stAgy = inspectAuthStatus(settings.get(), secrets, fakeHome, fakeHome);
    assert.equal(stAgy.authorized, true);
    assert.equal(stAgy.account, 'agy-partner@example.com');
    assert.doesNotMatch(JSON.stringify(stAgy), /secret-agy/);

    select({ kind: 'api', provider: 'openai', secretName: 'UNIT_TEST_KEY' });
    assert.equal(inspectAuthStatus(settings.get(), secrets, fakeHome).authorized, false);
    secrets.set('UNIT_TEST_KEY', 'sk-test-token-value');
    assert.equal(inspectAuthStatus(settings.get(), secrets, fakeHome).authorized, true);
  });
});

test('extractAuthorizationCode and OAuthManager isolate multi-account profiles safely', async () => {
  assert.equal(extractAuthorizationCode('  4/0AeanS0_abc123  '), '4/0AeanS0_abc123');
  assert.equal(
    extractAuthorizationCode('https://codeassist.google.com/authcode?code=4%2F0XYZ_99&scope=email'),
    '4/0XYZ_99'
  );
  assert.equal(extractAuthorizationCode(''), '');

  await withTempWs(async (ws) => {
    const settings = new SettingsStore(ws);
    const mgr = new OAuthManager(ws, settings);
    const workDir = mgr.resolveProfileHome('gemini', 'work_acct');
    fs.mkdirSync(path.join(workDir, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'meta.json'), '{"label":"工作号"}', 'utf8');
    fs.writeFileSync(path.join(workDir, '.gemini', 'oauth_creds.json'), '{"token":"hidden"}', 'utf8');
    fs.writeFileSync(path.join(workDir, '.gemini', 'google_accounts.json'), '{"active":"work@example.com"}', 'utf8');

    // Also create an un-logged-in directory; listProfiles must hide it
    const incompleteDir = mgr.resolveProfileHome('gemini', 'incomplete_acct');
    fs.mkdirSync(path.join(incompleteDir, '.gemini'), { recursive: true });

    const list = mgr.listProfiles('gemini');
    const work = list.find((p) => p.id === 'work_acct');
    assert.ok(work);
    assert.equal(work.label, 'work@example.com');
    assert.equal(work.account, 'work@example.com');
    assert.equal(work.loggedIn, true);
    assert.equal(work.active, undefined);
    assert.equal(list.some((p) => p.id === 'incomplete_acct'), false);
    assert.doesNotMatch(JSON.stringify(list), /hidden/);

    assert.equal(mgr.deleteProfile('gemini', 'default'), false);
    assert.equal(mgr.deleteProfile('gemini', 'work_acct'), true);
    assert.equal(mgr.listProfiles('gemini').some((p) => p.id === 'work_acct'), false);

    // Also verify agy profile isolation via antigravity-oauth-token + meta.json account
    const agyDir = mgr.resolveProfileHome('agy', 'acc_agy_user');
    fs.mkdirSync(path.join(agyDir, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(path.join(agyDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), '{"token":"secret"}', 'utf8');
    fs.writeFileSync(path.join(agyDir, 'meta.json'), '{"label":"agy@example.com","account":"agy@example.com"}', 'utf8');
    const agyList = mgr.listProfiles('agy');
    const agyProf = agyList.find((p) => p.id === 'acc_agy_user');
    assert.ok(agyProf);
    assert.equal(agyProf.loggedIn, true);
    assert.equal(agyProf.account, 'agy@example.com');
    assert.equal(agyProf.active, undefined);
    assert.doesNotMatch(JSON.stringify(agyList), /secret/);

    mgr.dispose();
  });
});

test('LangfuseObserver verifies health/auth and exports full trace/span/generation ingestion batch', async () => {
  await withTempWs(async (ws) => {
    const received = [];
    let otelStatus = 200;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({ method: req.method, url: req.url, auth: req.headers.authorization, ver: req.headers['x-langfuse-ingestion-version'], body });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/public/health') return res.end(JSON.stringify({ status: 'OK', version: '4.56.0' }));
        if (req.url === '/api/public/projects') {
          if (req.headers.authorization !== `Basic ${Buffer.from('pk-lf-test:sk-lf-test').toString('base64')}`) {
            res.statusCode = 401;
            return res.end('Unauthorized');
          }
          return res.end(JSON.stringify({ data: [{ id: 'local-default', name: '默认项目' }] }));
        }
        if (req.url === '/api/auth/csrf') {
          res.setHeader('Set-Cookie', 'next-auth.csrf-token=csrf123; Path=/; HttpOnly; SameSite=Lax');
          return res.end(JSON.stringify({ csrfToken: 'csrf123' }));
        }
        if (req.url === '/api/auth/callback/credentials' && req.method === 'POST') {
          res.setHeader('Set-Cookie', [
            'next-auth.callback-url=http%3A%2F%2F127.0.0.1; Path=/; HttpOnly; SameSite=Lax',
            'next-auth.session-token=tok_abc; Path=/; Domain=localhost; HttpOnly; SameSite=Lax',
          ]);
          return res.end(JSON.stringify({ url: `http://127.0.0.1:${port}/` }));
        }
        if (req.url === '/api/public/otel/v1/traces') {
          res.statusCode = otelStatus;
          return res.end(otelStatus === 200 ? JSON.stringify({ partialSuccess: {} }) : '{}');
        }
        if (req.url === '/api/public/ingestion') {
          res.statusCode = 207;
          return res.end(JSON.stringify({ successes: [], errors: [] }));
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    try {
      const settings = new SettingsStore(ws);
      const secrets = new SecretsStore(ws);
      settings.update({
        observability: {
          langfuseEnabled: true,
          langfuseBaseUrl: `http://127.0.0.1:${port}`,
          langfusePublicKeySecretName: 'LANGFUSE_PUBLIC_KEY',
          langfuseSecretKeySecretName: 'LANGFUSE_SECRET_KEY',
        },
      });
      const observer = new LangfuseObserver(settings, secrets);
      const uiAuth = new LangfuseUiAuth(settings, secrets);
      const missingRes = await observer.testConnection();
      assert.equal(missingRes.ok, false);
      assert.match(missingRes.detail, /v4\.56\.0/);

      secrets.set('LANGFUSE_PUBLIC_KEY', 'pk-lf-test');
      secrets.set('LANGFUSE_SECRET_KEY', 'sk-lf-test');
      const okRes = await observer.testConnection();
      assert.ok(okRes.ok);
      assert.match(okRes.detail, /默认项目/);
      assert.match(observer.getTraceUrl('trace_123'), /\/trace\/[0-9a-f]{32}$/);

      const noCreds = await uiAuth.createAutoLoginRedirect('127.0.0.1:3190', '/trace/trace_123');
      assert.equal(noCreds.location, `http://127.0.0.1:${port}/trace/trace_123`);
      assert.deepEqual(noCreds.setCookies, []);

      secrets.set('LANGFUSE_UI_EMAIL', 'admin@local.invalid');
      secrets.set('LANGFUSE_UI_PASSWORD', 'pass-123');
      const autoLogin = await uiAuth.createAutoLoginRedirect('localhost:3190', '/trace/trace_123');
      assert.equal(autoLogin.location, `http://localhost:${port}/trace/trace_123`);
      assert.equal(autoLogin.setCookies.length, 1);
      assert.match(autoLogin.setCookies[0], /^next-auth\.session-token=tok_abc/);
      assert.doesNotMatch(autoLogin.setCookies[0], /Domain=/i);

      const safeSanitized = await uiAuth.createAutoLoginRedirect('127.0.0.1:3190', '//evil.example');
      assert.equal(safeSanitized.location, `http://127.0.0.1:${port}/`);

      const exp = await observer.recordTurnTrace({
        traceId: 'trace_123',
        sessionId: 'sess_1',
        name: 'Kith Chat · ws:demo',
        scopeId: 'ws:demo',
        lane: 'chat',
        engine: 'acp:agy',
        model: 'gemini-4-neon-low',
        input: 'hello',
        promptInput: 'Full system + context prompt\n\nhello',
        output: 'world',
        thoughts: 'thinking step',
        startedAt: '2026-12-09T11:00:00.000Z',
        endedAt: '2026-12-09T11:00:02.000Z',
        durationMs: 2000,
        ttftMs: 400,
        inputTokens: 120,
        outputTokens: 30,
        thoughtTokens: 15,
        toolCalls: [{ id: 'tc_1', title: 'kith_memory_search', status: 'completed', timestamp: '2026-12-09T11:00:01.000Z' }],
        steps: [{ stage: 'inference', label: '引擎推理完成', status: 'done', startedAt: '2026-12-09T11:00:00.100Z', endedAt: '2026-12-09T11:00:02.000Z', durationMs: 1900 }],
      });
      assert.equal(exp.exported, true);
      const otelReq = received.find((r) => r.url === '/api/public/otel/v1/traces');
      assert.ok(otelReq);
      assert.equal(otelReq.ver, '4');
      const otelBody = JSON.parse(otelReq.body);
      const spans = otelBody.resourceSpans[0].scopeSpans[0].spans;
      assert.equal(spans.length, 4);
      const attrMap = (sp) => Object.fromEntries(sp.attributes.map((a) => [a.key, a.value]));
      for (const sp of spans) {
        assert.equal(attrMap(sp)['langfuse.trace.name'].stringValue, 'Kith Chat · ws:demo');
        assert.equal(attrMap(sp)['session.id'].stringValue, 'ws:demo');
      }
      const rootSpan = spans.find((s) => !s.parentSpanId);
      assert.equal(attrMap(rootSpan)['langfuse.observation.type'].stringValue, 'agent');
      assert.equal(attrMap(rootSpan)['session.id'].stringValue, 'ws:demo');
      const genSpan = spans.find((s) => attrMap(s)['langfuse.observation.type']?.stringValue === 'generation');
      assert.equal(attrMap(genSpan)['langfuse.observation.input'].stringValue, 'Full system + context prompt\n\nhello');
      assert.equal(attrMap(genSpan)['gen_ai.usage.input_tokens'].intValue, 120);
      assert.equal(attrMap(genSpan)['gen_ai.usage.output_tokens'].intValue, 30);

      // Legacy 404 fallback -> POST /api/public/ingestion
      otelStatus = 404;
      const expFallback = await observer.recordTurnTrace({
        traceId: 'trace_fallback',
        sessionId: 'sess_1',
        lane: 'chat',
        engine: 'acp:agy',
        input: 'hello',
        output: 'world',
        startedAt: '2026-12-09T11:00:00.000Z',
        endedAt: '2026-12-09T11:00:01.000Z',
        durationMs: 1000,
        toolCalls: [],
        steps: [],
      });
      assert.equal(expFallback.exported, true);
      const ing = received.find((r) => r.url === '/api/public/ingestion');
      assert.ok(ing);
      const parsed = JSON.parse(ing.body);
      const types = parsed.batch.map((b) => b.type);
      assert.ok(types.includes('trace-create'));
      assert.ok(types.includes('generation-create'));
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});

test('createInternalToolSpecs exposes and runs self-autonomy tools (project memory, skills, L2 tools, wakeup, task dispatch)', async () => {
  const calls = [];
  const specs = createInternalToolSpecs({
    memorySearch: async () => ({ memories: [], lessons: [] }),
    memorySave: async (input) => { calls.push(['memorySave', input]); return { ok: true, detail: 'saved' }; },
    dispatchTask: async (input) => { calls.push(['dispatchTask', input]); return { task: { id: 'task_1' }, deduplicated: false }; },
    inspectTask: async () => null,
    cancelTask: async () => ({ cancelled: false, task: null }),
    skillSave: async (input) => { calls.push(['skillSave', input]); return { id: 'evo_1', tier: 'L1', summary: input.name, checksPassed: true, status: 'applied', createdAt: '', updatedAt: '' }; },
    registerL2Tool: async (input) => { calls.push(['registerL2Tool', input]); return { id: 'evo_2', tier: 'L2', summary: input.toolName, checksPassed: true, status: 'applied', createdAt: '', updatedAt: '' }; },
    scheduleWakeup: async (input) => { calls.push(['scheduleWakeup', input]); return { ok: true, topicKey: input.topicKey, wakeAtIso: input.wakeAtIso }; },
  }, { workspaceDir: os.tmpdir(), run: (id, name, input, execute) => execute(new AbortController().signal) });

  const byName = new Map(specs.map((s) => [s.name, s]));
  const ctx = { lane:'task', taskId:'tool-test' };
  await byName.get('kith_memory_save').execute({ target: 'project', projectName: 'growth-plan', content: '# Plan' }, {lane:'chat'});
  await byName.get('kith_save_skill').execute({ name: 'workflow-ops', description: 'Run ops', scope: 'ops', content: '# Steps' }, ctx);
  await byName.get('kith_register_l2_tool').execute({ toolName: 'check', scriptFilename: 'run.py', scriptContent: 'print(1)', testCommand: 'python3 run.py' }, { lane: 'task', taskId: 'tool-test' });
  await byName.get('kith_schedule_wakeup').execute({ topicKey: 'weekly-review', note: 'Review stats', wakeAtIso: '2026-12-10T08:00:00.000Z' }, {lane:'chat'});
  await byName.get('kith_dispatch_task').execute({ kind: 'social-ops', title: 'Draft post', payload: { topic: 'ai' }, skillIds: ['workflow-ops'], resourceKeys: ['browser:default'], sideEffect: true });

  assert.equal(calls.length, 5);
  assert.equal(calls[0][1].projectName, 'growth-plan');
  assert.deepEqual(calls[4][1].skillIds, ['workflow-ops']);
  assert.deepEqual(calls[4][1].resourceKeys, ['browser:default']);
});

test('TaskLaneManager forwards enabled task-lane external MCPs to any task kind unless payload.mcpTags filters them', async () => {
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus);
    mem.init();
    const billing = new BillingService(store.usage);
    const secrets = new SecretsStore(ws);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus);
    const mcps = new ExternalMcpManager(ws, secrets);
    mcps.saveConfigs([
      { name: 'browser-use', transport: 'stdio', command: 'browser-use', args: ['--mcp'], allowedLanes: ['chat', 'task'], tags: ['browser', 'web'], riskLevel: 'medium', enabled: true },
    ]);

    const seenMcpNames = [];
    const mockEngine = {
      name: 'mock',
      async createSession(opts) {
        seenMcpNames.push(opts.mcpServers.map((s) => s.name));
        return {
          sessionId: `s_${seenMcpNames.length}`,
          async prompt() { return { text: 'done', stopReason: 'end_turn', toolCalls: 0, durationMs: 2 }; },
          async cancel() {},
          async close() {},
        };
      },
      async dispose() {},
    };

    const manager = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine: mockEngine,
      sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }; } },
      capabilityServer: { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; } },
      externalMcps: mcps,
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
    });

    const doneEvents = [];
    bus.on('task.completed', (ev) => doneEvents.push(ev));

    tasks.dispatchTask({ kind: 'social-ops', title: 'Operate workflow', skillIds: ['custom-skill'], payload: { target: 'feed' } });
    tasks.dispatchTask({ kind: 'social-ops', title: 'Filtered workflow', payload: { mcpTags: ['github'] } });

    await new Promise((resolve) => {
      const check = () => (doneEvents.length >= 2 ? resolve() : setTimeout(check, 20));
      check();
    });

    assert.ok(seenMcpNames[0].includes('browser-use'), `Expected browser-use in ${JSON.stringify(seenMcpNames[0])}`);
    assert.equal(seenMcpNames[1].includes('browser-use'), false, `Expected payload.mcpTags to filter browser-use out in ${JSON.stringify(seenMcpNames[1])}`);

    await manager.dispose();
    store.close();
  });
});

test('adaptive effort router and resolveEffortModelId scale thinking tier by difficulty', () => {
  assert.equal(classifyChatEffort('A').tier, 'low');
  assert.equal(classifyChatEffort('继续，下一步怎么弄？').tier, 'low');
  assert.equal(classifyChatEffort('帮我把 X 和 CSDN 的日常内容策略和互动节奏规划一下。').tier, 'medium');
  assert.equal(classifyChatEffort('请对这个多并发分布式系统做架构根因分析与并发死锁排查').tier, 'high');

  assert.equal(classifyTaskEffort('ping', 'Check health', 'fast', 32).tier, 'low');
  assert.equal(classifyTaskEffort('browser-check', 'Open CSDN dashboard', 'workspace', 120).tier, 'medium');
  assert.equal(classifyTaskEffort('workstream-step', '[双邮箱监控] 发现 1 封新邮件', 'workspace', 240).tier, 'low');
  assert.equal(classifyTaskEffort('code-edit', '重构认证模块并写单测', 'workspace', 180).tier, 'high');
  assert.equal(classifyTaskEffort('video-render', 'Render clip', 'heavy', 80).tier, 'high');

  const available = ['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high'];
  assert.equal(resolveEffortModelId('gemini-4-neon-high', available, 'low'), 'gemini-4-neon-low');
  assert.equal(resolveEffortModelId('gemini-4-neon-low', available, 'high', 'gemini-4-neon'), 'gemini-4-neon');
  assert.equal(resolveEffortModelId('gemini-4-neon-low', available, 'high', 'gemini-4-neon-medium'), 'gemini-4-neon-medium');
  assert.equal(resolveEffortModelId('claude-opus-5-5-high', ['claude-opus-5-5-low', 'claude-opus-5-5-high'], 'medium'), 'claude-opus-5-5-low');
});

test('LoginPromptManager, kith_request_login, and WebChannel login endpoints handle popup flow without leaking secrets', async () => {
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const secrets = new SecretsStore(ws);
    const emitted = [];
    bus.on('login.requested', (p) => emitted.push(['requested', p]));
    bus.on('login.resolved', (p) => emitted.push(['resolved', p]));

    let browserCalls = 0;
    const browserStub = {
      cdpUrl: 'http://127.0.0.1:9222',
      async isRunning() { return true; },
      async openUrl(url) {
        browserCalls += 1;
        return { launched: true, alreadyRunning: browserCalls > 1, cdpUrl: this.cdpUrl, message: `opened:${url}` };
      },
    };
    const manager = new LoginPromptManager(browserStub, secrets, { async notify() {} }, bus);

    await assert.rejects(() => manager.request({ site: 'Bad', url: 'javascript:alert(1)', reason: 'xss' }), /Unsupported login URL/);
    await assert.rejects(() => manager.request({ site: 'BadFile', url: 'file:///etc/passwd', reason: 'lfi' }), /Unsupported login URL/);

    const waiter = manager.request({ site: 'CSDN', url: 'https://mp.csdn.net/', reason: 'Need login', waitForCompletion: true, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 20));
    const pending = manager.listPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].secretPrefix, 'CSDN');

    // Deduplicate concurrent request to same origin
    const dup = await manager.request({ site: 'CSDN2', url: 'https://mp.csdn.net/mp_blog', reason: 'Same origin', waitForCompletion: false });
    assert.equal(dup.requestId, pending[0].id);

    const completed = await manager.complete(pending[0].id, {
      username: 'author@example.com',
      password: 'super-secret-pw-99',
      cookie: 'SESSION=secret_cookie_val',
    });
    const waited = await waiter;
    assert.equal(completed.status, 'completed');
    assert.equal(waited.status, 'completed');
    assert.deepEqual(completed.savedSecretKeys, ['CSDN_USERNAME', 'CSDN_PASSWORD', 'CSDN_COOKIE']);
    assert.equal(secrets.get('CSDN_PASSWORD'), 'super-secret-pw-99');
    assert.doesNotMatch(JSON.stringify({ emitted, completed, waited }), /super-secret-pw-99|secret_cookie_val|author@example\.com/);

    // Cancel path
    const cancelWait = manager.request({ site: 'GitHub', url: 'https://github.com/login', reason: 'Push auth', waitForCompletion: true, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 20));
    const gh = manager.listPending()[0];
    manager.cancel(gh.id);
    assert.equal((await cancelWait).status, 'cancelled');

    // kith_request_login internal tool spec
    const specs = createInternalToolSpecs({
      memorySearch: async () => ({ memories: [], lessons: [] }),
      memorySave: async () => ({ ok: true, detail: 'ok' }),
      dispatchTask: async () => { throw new Error('unused'); },
      inspectTask: async () => null,
      cancelTask: async () => ({ cancelled: false, task: null }),
      requestLogin: (input) => manager.request(input),
    });
    const loginSpec = specs.find((s) => s.name === 'kith_request_login');
    assert.ok(loginSpec);
    const toolRes = await loginSpec.execute({ site: 'CSDN', url: 'https://mp.csdn.net/', reason: 'Draft', waitForCompletion: false });
    assert.equal(toolRes.status, 'pending');

    // WebChannel endpoints
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const web = new WebChannel(
      path.resolve('web'),
      [
        createChatTaskRoutes({
          chat: { getHistory: () => [], sendMessage: async () => ({ messageId: 'm1' }), stopActive: async () => ({ stopped: false }) },
          tasks: { listTasks: () => [], dispatchTask: async () => { throw new Error('unused'); }, cancelTask: async () => ({ cancelled: false, task: null }) },
          approvals: { listPending: () => [], resolve: async () => null },
          emergencyStopAll: async () => ({ stoppedChat: false, cancelledTasks: 0 }),
          loginPrompts: manager,
        }),
      ],
      bus,
      { port: 0 }
    );
    await web.start();
    const base = `http://127.0.0.1:${web.getPort()}`;
    const auth = { Authorization: `Bearer ${web.getAuthToken()}` };
    const listRes = await (await fetch(`${base}/api/login-requests`, { headers: auth })).json();
    assert.equal(listRes.requests.length, 1);

    const createRes = await fetch(`${base}/api/login-requests`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: 'X', url: 'https://x.com/i/flow/login', reason: 'Post', autoLaunch: false }),
    });
    assert.equal(createRes.status, 200);
    const createdJson = await createRes.json();
    assert.equal(createdJson.result.status, 'pending');

    await web.stop();
    manager.dispose();
    store.close();
  });
});

test('SettingsStore seeds default sites, sanitizes updates, tracks lastVerifiedAt, and formats bound sites summary', async () => {
  await withTempWs(async (ws) => {
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const bus = new EventBus();

    const initialSites = settings.get().sites ?? [];
    assert.deepEqual(initialSites.map((s) => s.id), ['github', 'gitee', 'csdn', 'x']);

    // Sanitize strips invalid protocols and normalizes custom entries
    const updated = settings.update({
      sites: [
        ...initialSites,
        { id: '', name: '知乎', url: 'https://www.zhihu.com/creator', authMode: 'browser', secretPrefix: '' },
        { id: 'bad', name: 'XSS', url: 'javascript:alert(1)', authMode: 'browser', secretPrefix: 'BAD' },
      ],
    });
    assert.equal(updated.sites.length, 5);
    assert.equal(updated.sites[4].name, '知乎');
    assert.equal(updated.sites[4].secretPrefix, 'ZHIHU');

    // LoginPromptManager updates lastVerifiedAt on matching site when complete() runs
    const browserStub = {
      cdpUrl: 'http://127.0.0.1:9222',
      async isRunning() { return true; },
      async openUrl() { return { launched: true, alreadyRunning: true, cdpUrl: this.cdpUrl, message: 'ok' }; },
    };
    const mgr = new LoginPromptManager(browserStub, secrets, { async notify() {} }, bus, undefined, settings);
    await mgr.request({ site: 'CSDN', url: 'https://mp.csdn.net/', reason: 'Draft', waitForCompletion: false });
    const csdnReq = mgr.listPending()[0];
    await mgr.complete(csdnReq.id, {});
    const afterSites = settings.get().sites ?? [];
    assert.ok(afterSites.find((s) => s.id === 'csdn')?.lastVerifiedAt);

    secrets.set('GITHUB_TOKEN', 'ghp_secret_value_should_not_appear');
    const summary = formatBoundSitesSummary(afterSites, (k) => Boolean(secrets.get(k)));
    assert.match(summary, /GitHub\[token\]=https:\/\/github\.com\/\(已存凭据\)/);
    assert.match(summary, /CSDN\[browser\]=https:\/\/mp\.csdn\.net\/\(已浏览器登录\)/);
    assert.match(summary, /X\[browser\]=https:\/\/x\.com\/\(待登录\)/);
    assert.match(summary, /知乎\[browser\]=https:\/\/www\.zhihu\.com\/creator\(待登录\)/);
    assert.doesNotMatch(summary, /ghp_secret_value_should_not_appear/);

    // Explicit empty array clears sites
    assert.deepEqual(settings.update({ sites: [] }).sites, []);
    mgr.dispose();
  });
});

test('LocalBrowserLauncher resolves configured or env proxy and injects Chromium proxy flags safely', () => {
  assert.equal(resolveBrowserProxyUrl('http://127.0.0.1:17897', { HTTPS_PROXY: 'http://10.0.0.1:8080' }), 'http://127.0.0.1:17897');
  assert.equal(resolveBrowserProxyUrl('', { https_proxy: 'socks5h://127.0.0.1:1080' }), 'socks5h://127.0.0.1:1080');
  assert.throws(()=>resolveBrowserProxyUrl('javascript:alert(1)', {}),/Invalid proxy URL/);

  const withProxy = buildBrowserLaunchArgs({ cdpPort: 9222, profileDir: '/tmp/prof', url: 'https://x.com/', proxyUrl: 'http://127.0.0.1:17897' });
  assert.equal(withProxy.includes('--proxy-server=http://127.0.0.1:17897'), true);
  assert.equal(withProxy.includes('--proxy-bypass-list=127.0.0.1;localhost'), true);
  assert.equal(withProxy.at(-1), 'https://x.com/');

  const plain = buildBrowserLaunchArgs({ cdpPort: 9222, profileDir: '/tmp/prof', url: 'https://x.com/' });
  assert.equal(plain.some((a) => a.startsWith('--proxy-server=')), false);
});

test('SettingsStore persists persona and context-budget injects partner voice without truncating by identity slot', async () => {
  await withTempWs((ws) => {
    const settings = new SettingsStore(ws);
    assert.equal(settings.get().persona?.tonePreset, 'default');
    const style = '用《海绵宝宝》里派大星的语气与我对话，称呼我为「蟹老板」，核心技术判断保持准确靠谱。';
    const updated = settings.update({
      persona: { assistantName: '派大星Kith', userName: '  蟹老板  ', tonePreset: 'patrick', stylePrompt: style },
    });
    assert.equal(updated.persona?.userName, '蟹老板');
    assert.equal(updated.persona?.tonePreset, 'patrick');

    const reloaded = new SettingsStore(ws).get();
    assert.equal(reloaded.persona?.assistantName, '派大星Kith');
    assert.equal(reloaded.persona?.userName, '蟹老板');

    const boot = buildPartnerBootstrapPrompt({
      coreMemory: '# Core',
      activeTasks: [],
      capabilities: [],
      persona: reloaded.persona,
    });
    assert.match(boot, /## Partner Voice & Addressing/);
    assert.match(boot, /Always address the user as "蟹老板"/);
    assert.match(boot, /派大星的语气/);

    const env = buildTurnEnvelope('检查一下任务', [], reloaded.persona);
    assert.match(env, /\[Voice cue: address user as "蟹老板"/);
    assert.match(env, /检查一下任务$/);
  });
});

test('TaskLaneManager exports full Task Lane traces with assembled prompt and tool calls to observability', async () => {
  await withTempWs(async (ws) => {
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const bus = new EventBus();
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus);
    const exportedTraces = [];
    const stubObs = {
      getTraceUrl: () => undefined,
      async testConnection() { return { ok: true, engine: 'langfuse', latencyMs: 1, detail: 'ok' }; },
      async recordTurnTrace(trace) { exportedTraces.push(trace); return { exported: true }; },
    };
    const mgr = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine: {
        name: 'acp:worker',
        async createSession() {
          return {
            sessionId: 'sess_t1',
            async prompt(promptStr, cb) {
              cb?.onThoughtDelta?.('Checking demo state...');
              cb?.onToolUpdate?.('t_call_1', 'browser_navigate', 'completed');
              return { text: 'Posted demo update', stopReason: 'end_turn', model: 'gemini-3-flash', toolCalls: 1, durationMs: 45, inputTokens: 200, outputTokens: 20 };
            },
            async cancel() {},
            async close() {},
          };
        },
        async dispose() {},
      },
      sandbox: { name: 'stub', async exec() { return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } },
      capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', url: 'http://127.0.0.1:1/mcp' }), start: async () => {}, stop: async () => {}, releaseTaskToken() {} },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
      observability: stubObs,
      workstreams: {
        getWorkContext: slug => ({ slug, title: slug, autonomy: 'full', status: 'active', platforms: [], progress: [], recentRuns: [] }),
      },
    });

    const doneP = new Promise((resolve) => bus.on('task.completed', resolve));
    tasks.dispatchTask({
      kind: 'workstream-step',
      title: 'Export trace test',
      project: 'demo',
      payload: { project: 'demo', autonomy: 'full', objective: 'verify trace' },
    });
    await doneP;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(exportedTraces.length, 1);
    assert.equal(exportedTraces[0].lane, 'task');
    assert.equal(exportedTraces[0].scopeId, 'ws:demo');
    assert.equal(exportedTraces[0].output, 'Posted demo update');
    assert.match(exportedTraces[0].promptInput, /Execute Task/);
    assert.equal(exportedTraces[0].toolCalls[0].title, 'browser_navigate');
    await mgr.dispose();
    store.close();
  });
});

test('retired OAuth launch rejects SOCKS and classifies a synthetic CLI network error without reflecting proxy credentials',{skip:process.platform==='win32'},async()=>{
  await withTempWs(async ws=>{
    const settings=new SettingsStore(ws),mgr=new OAuthManager(ws,settings);
    const prior=process.env.PATH;
    fs.writeFileSync(path.join(ws,'claude'),'#!/bin/sh\nprintf "%s\\n" "ECONNREFUSED http://fixture:dummy-never-return@127.0.0.1:9" >&2\nexit 41\n',{mode:0o700});
    process.env.PATH=ws;
    try{
      await assert.rejects(mgr.startFlow({preset:'claude',proxyUrl:'socks5h://127.0.0.1:1080'}),/未核实 SOCKS/);
      const info=await mgr.startFlow({preset:'claude',proxyUrl:'http://fixture:dummy-never-return@127.0.0.1:9'});
      assert.equal(info.status,'failed');
      assert.match(info.detail,/网络或代理连接失败.*41/);
      assert.doesNotMatch(JSON.stringify(info),/dummy-never-return|fixture|127.0.0.1/);
    }finally{if(prior===undefined)delete process.env.PATH;else process.env.PATH=prior;mgr.dispose();}
  });
});
