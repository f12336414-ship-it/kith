import {pinTaskForWorkerPool} from '../dist/runtime/tasks/worker-model-routing.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { modelExecutionLabel } from '../web/model-execution.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { createEngineFactory } from '../dist/adapters/engines/engine-factory.js';
import { buildMinimalChildEnv } from '../dist/adapters/engines/acp/acp-launch.js';
import { AcpEngine } from '../dist/adapters/engines/acp/acp-engine.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ModelService } from '../dist/runtime/model-service.js';
import { ModelRouter, modelAdmission, taskPin, resolveModel } from '../dist/runtime/model-routing.js';
import { ChatSessionPool } from '../dist/runtime/sessions/chat-session-pool.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { until } from './wait-for.mjs';

const choice = (connectionId, model = '') => ({ connectionId, model });
const api = (name, key, model = 'writer') => ({ kind: 'api', provider: 'openai', name, key, model, maxTasks: 1 });
const acp = profileId => ({ kind: 'acp', preset: 'agy', profileId, name: profileId, model: '', maxTasks: 1 });
const browser = { enabled: true, allowedLanes: ['task'], tags: ['browser'], name: 'web-driver', transport: 'stdio', command: 'browser' };

function setup(t) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-routing-'));
  const settings = new SettingsStore(ws), secrets = new SecretsStore(ws), keys = secrets.modelKeys;
  const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
  const bus = new EventBus(), calls = [], closed = [];
  const profiles = ['p1','p2','duplicate'].map(id => ({ id, loggedIn: true, account: (id === 'duplicate' ? 'p1' : id) + '@fake.test' }));
  const oauth = { listProfiles: () => profiles, resolveProfileHome: (preset, id) => path.join(ws, preset, id) };
  const mcps = { listConfigs: () => [browser], getServersForLane: () => [browser] };
  const factory = (item, model, proxy, key) => ({
    name: item.kind + ':' + item.name,
    testConnection: async () => ({
      ok: key !== 'fail', engine: item.kind, detail: 'checked', latencyMs: 8, httpMcp: item.kind === 'acp',
      models: item.kind === 'acp' ? ['base', 'pro'] : [],
    }),
    async createSession(options) {
      const sessionId = item.id + '#' + calls.length;
      calls.push({ item, model, options });
      return { sessionId, async close() { closed.push(sessionId); } };
    },
    async dispose() {},
  });
  const deps = { settings, factory, keys, oauth, mcps, tasks: store.tasks, onChange() {},
    workstreams: {
      list: () => [{ slug: 'mail', title: '邮件', platforms: ['email'] }, { slug: 'writer', title: '写作', platforms: ['csdn'] }],
      getBySlug(slug) { return this.list().find(row => row.slug === slug); },
    } };
  const svc = new ModelService(deps);
  const tasks = new TaskStoreService(store.tasks, bus, undefined, store.approvals, (...args) => svc.pinTask(...args));
  const revision = () => settings.get().models.revision;
  const verify = data => svc.probe({ ...data, revision: revision() });
  const add = async data => svc.save({ token: (await verify(data)).token }).id;
  const assign = (chat, task, workstreams = {}) => svc.assign({ revision: revision(), defaults: { chat, task }, workstreams });
  t.after(() => { store.close(); fs.rmSync(ws, { recursive: true, force: true }); });
  return { ws, settings, store, secrets, keys, svc, bus, factory, deps, mcps, calls, closed, profiles, tasks, verify, revision, add, assign };
}

test('two ACP profiles and two API identities coexist; assignments have independent lanes and sparse inheritance', async t => {
  const { svc, add, assign, settings, ws, verify, revision } = setup(t);
  const a = await add(acp('p1')), b = await add(acp('p2'));
  const listedConns = svc.list().connections;
  assert.equal(listedConns.find(x => x.id === a)?.account, 'p1@fake.test');
  assert.equal(listedConns.find(x => x.id === b)?.account, 'p2@fake.test');
  const c = await add(api('writing', 'keyA')), d = await add(api('coding', 'keyB'));
  assert.deepEqual(svc.list().defaults, {});
  await assert.rejects(verify(acp('duplicate')), /已绑定/);
  await assert.rejects(verify(api('copy', 'keyB')), /已绑定/);
  await add({ id: c, model: 'editor' });
  const overrides = { mail: { chat: choice(c, 'editor'), task: choice(d, 'writer') }, writer: { task: choice(a) } };
  assign(choice(a), choice(a), overrides);
  assign(choice(b, 'base'), choice(b, 'pro'), overrides);
  const current = new SettingsStore(ws).get().models;
  assert.deepEqual(current, settings.get().models);
  assert.equal(current.connections.length, 4);
  assert.equal(resolveModel(current, 'chat', 'ws:writer').source, 'default');
  assert.equal(resolveModel(current, 'task', 'ws:writer').connectionId, a);
  assert.equal(resolveModel(current, 'task', 'ws:mail').connectionId, d);
  assert.equal(resolveModel(current, 'chat', 'ws:mail').model, 'editor');
  assert.equal(resolveModel(current, 'chat', 'main').model, 'base');
  assert.equal(resolveModel(current, 'task', 'main').model, 'pro');
  assert.doesNotThrow(() => assign(choice(a), choice(c, 'writer')));
  assign(choice(b, 'base'), choice(b, 'pro'), overrides);
  const updated = settings.get().models;
  assert.throws(() => assign(choice(a), choice(b), { unknown: { chat: choice(c, 'editor') } }), /工位/);
  assert.throws(() => assign(choice(a), choice(b), { mail: { chat: choice(c, 'not-tested') } }), /未验证/);
  assert.throws(() => svc.remove({ revision: revision(), id: a }), /改派/);
  assert.equal(svc.pinTask('ws:mail', { mcpTags: ['browser'] }).connectionId, d);
  assert.equal(svc.pinTask('ws:mail', {}, choice(b)).source, 'once');
  assert.deepEqual(settings.get().models, updated);
});

test('isolated probe is single-use, revision-checked, destination-bound and rolls back an unpublished key', async t => {
  const { add, svc, secrets, keys, settings, verify, ws } = setup(t);
  const a = await add(api('alpha','fake-alpha-value'));
  const old = settings.get().models;
  const ref = old.connections[0].secretName;
  assert.equal(keys.get(ref), 'fake-alpha-value');
  assert.equal(secrets.get(ref), undefined);
  assert.throws(() => secrets.remove(ref), /Reserved/);
  assert.throws(() => secrets.set(ref, 'changed'), /Invalid/);
  assert.equal(JSON.stringify(secrets.listMasked([ref])).includes(ref), false);
  assert.doesNotMatch(JSON.stringify(svc.list()), /KITH_MODEL_|fake-alpha-value/);
  assert.doesNotMatch(JSON.stringify(old), /fake-alpha-value/);
  for (const patch of [{ baseUrl: 'https://another.test/v1' }, { provider: 'google' }, { secretName: ref }]) {
    await assert.rejects(verify({ id: a, model: 'writer', ...patch }));
  }
  const failed = await verify({ id: a, model: 'writer', key: 'fail' });
  assert.equal(failed.ok, false);
  assert.equal(failed.token, undefined);
  const unpublished = await verify({ id: a, model: 'writer', key: 'fake-beta-value' });
  assert.deepEqual(settings.get().models, old);
  const readKeys = () => fs.readFileSync(path.join(ws, 'config', 'secrets.env'), 'utf8');
  const before = readKeys();
  const change = t.mock.method(settings, 'update', () => { throw new Error('disk full'); });
  assert.throws(() => svc.save({ token: unpublished.token }), /disk full/);
  change.mock.restore();
  assert.equal(readKeys(), before);
  assert.throws(() => svc.save({ token: unpublished.token }), /过期/);
  const p = await verify({ id: a, model: 'writer', key: 'fake-beta-value' });
  await add(acp('p2'));
  assert.throws(() => svc.save({ token: p.token }), /已更新/);
  assert.equal(keys.get(ref), 'fake-alpha-value');
  await add({ id: a, model: 'writer', key: 'fake-beta-value' });
  assert.equal(keys.get(ref), undefined);
  assert.equal(settings.get().models.connections[0].version, 2);
});

test('local API requests have no ambient authorization, never redirect, and remote endpoints need HTTPS and a dedicated key', async t => {
  const { svc, deps, keys, settings, add, verify } = setup(t);
  const base = { kind: 'api', provider: 'openai-compatible', name: 'local', maxTasks: 1, model: 'qwen' };
  for (const baseUrl of ['http://remote.test', 'https://remote.test', 'https://me:pass@remote.test', 'https://remote.test/?key=hidden']) {
    await assert.rejects(verify({ ...base, baseUrl }));
  }
  const id = await add({ ...base, baseUrl: 'http://127.0.0.1:1234/v1' });
  assert.throws(() => svc.pinTask('main', {}, choice(id)), /未验证/);
  const factory = createEngineFactory(deps.oauth, keys, []);
  const engine = factory(settings.get().models.connections[0], 'qwen', 'http://127.0.0.1:59999');
  const mock = t.mock.method(globalThis, 'fetch', async (input, init) => new Response(JSON.stringify({
    id: 'ok', model: 'qwen', created: 10, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
  }), { headers: { 'Content-Type': 'application/json' } }));
  assert.equal((await engine.testConnection()).ok, true);
  assert.equal(mock.mock.calls.length, 1);
  const [url, init] = mock.mock.calls[0].arguments;
  assert.match(String(url), /^http:\/\/127\.0\.0\.1:1234\//);
  assert.equal(init.headers.has('authorization'), false);
  assert.equal(init.redirect, 'error');
  assert.equal(init.dispatcher, undefined);
  await engine.dispose();
});

test('warm sessions are keyed by scope, model and credential version; rename and unrelated changes reuse the handle', async t => {
  const { settings, svc, factory, mcps, closed, add, revision, assign } = setup(t);
  const a = await add(acp('p1')), b = await add(acp('p2'));
  assign(choice(a), choice(b), { mail: { chat: choice(b, 'base') } });
  const router = new ModelRouter('chat', settings, factory, mcps);
  const pool = new ChatSessionPool({ maxWarmSessions: 2, getSessionKey: id => router.sessionKey(id),
    createHandle: scopeId => router.createSession({ scopeId, mcpServers: [] }) });
  t.after(() => pool.dispose());
  const main = (await pool.acquire('main')).entry.handle;
  const mail = (await pool.acquire('ws:mail')).entry.handle;
  svc.edit({ revision: revision(), id: a, name: 'renamed', maxTasks: 2 });
  assert.equal((await pool.acquire('main')).entry.handle.sessionId, main.sessionId);
  assign(choice(a, 'pro'), choice(a), { mail: { chat: choice(b, 'base') } });
  assert.equal((await pool.acquire('ws:mail')).entry.handle.sessionId, mail.sessionId);
  assert.equal((await pool.acquire('main')).entry.handle.pin.model, 'pro');
  assert.deepEqual(closed, [main.sessionId]);
  await add({ id: a, model: 'pro', key: 'new-key' });
  assert.equal((await pool.acquire('main')).entry.handle.pin.version, 2);
  assert.equal(closed.length, 2);
});

test('task choices are pinned after deduplication; tool payload cannot forge credentials or select a different connection', async t => {
  const { add, assign, tasks, svc, settings, revision, factory, mcps, verify } = setup(t);
  const a = await add(acp('p1')), b = await add(acp('p2'));
  assign(choice(a), choice(b), { mail: { task: choice(a, 'pro') } });
  const input = { kind: 'email', title: 'check', scopeId: 'ws:mail', idempotencyKey: 'same', payload: { _model: choice(b) } };
  const original = tasks.dispatchTask(input).task;
  assert.equal(taskPin(original).connectionId, a);
  assert.match(modelExecutionLabel(original), /p1 · pro · 工位指定/);
  assert.doesNotMatch(original.payloadJson, /secretName|profileId|customArgs/);
  assign(choice(b), choice(b));
  assert.equal(tasks.dispatchTask(input).task.id, original.id);
  assert.equal(tasks.dispatchTask(input).deduplicated, true);
  assert.throws(() => tasks.dispatchTask(input, choice(b)), /其他模型/);
  assert.throws(() => svc.remove({ id: a, revision: revision() }), /任务/);
  const update = await verify({ id: a, model: 'pro', key: 'new-key' });
  assert.throws(() => svc.save({ token: update.token }), /任务/);
  const session = await new ModelRouter('task', settings, factory, mcps).createSession({ pin: taskPin(original), mcpServers: [] });
  assert.equal(session.pin.connectionId, a);
  assert.equal(session.pin.model, 'pro');
  await session.close();
  const sandbox = tasks.dispatchTask({ kind: 'sandbox', title: 'local', payload: { sandboxCommand: 'pwd' } }).task;
  assert.equal(taskPin(sandbox), undefined);
  assert.equal(modelAdmission(settings.get().models, sandbox, []), 'ready');
  const newer = settings.get().models;
  newer.connections[0].version++;
  assert.equal(modelAdmission(newer, original, []), 'review');
  const router = new ModelRouter('task', { get: () => ({ ...settings.get(), models: newer }) }, factory, mcps);
  await assert.rejects(router.createSession({ pin: taskPin(original), mcpServers: [] }), /版本/);
  await assert.rejects(router.createSession({ mcpServers: [] }), /缺少/);
});

test('approval releases business locks but still consumes the connection limit across models', { timeout: 15000 }, async t => {
  const { add, assign, tasks, settings, store, bus, ws, mcps } = setup(t);
  const a = await add(acp('p1')), b = await add(acp('p2'));
  assign(choice(a), choice(a));
  const locks = new ResourceLockManager(store.locks), runs = [];
  const manager = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
    workspaceDir: ws, taskRepo: store.tasks, approvalRepo: store.approvals, locks, eventBus: bus, workerProfiles:store.workers,
    admission: (task, active) => modelAdmission(settings.get().models, task, active),
    engine: { name: 'acp:fake', async createSession(options) {
      return { sessionId: options.taskId, close: async () => {}, cancel: async () => {}, async prompt(text) {
        assert.doesNotMatch(text, /_model/);
        runs.push(options.taskId);
        if (text.includes('pause-me')) await options.onPermission({ sessionId: 's', toolName: 'git_push', kind: 'execute', title: 'Push', rawInput:{remote:'origin',branch:'test-branch'},
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'deny', kind: 'reject_once', name: 'Deny' }] });
        return { text: 'Done', durationMs: 1, toolCalls: 0, stopReason: 'end_turn', model: 'base' };
      } };
    } },
    capabilityServer: { getMcpServerConfig() { return { name: 'kith-core', type: 'http', url: 'http://localhost/' }; } },
    externalMcps: mcps, skills: { readSkill: () => null }, memory: { listLessons: () => [], readCore: () => '', upsertLesson() {} },
    billing: new BillingService(store.usage), maintenance: store.maintenance, notifier: { async notify() {} },
  });
  const enqueue = (title, once) => tasks.dispatchTask({ title, kind: 'job', queueProfile: 'fast', resourceKeys: ['shared'], payload: {} }, once).task;
  try {
    const first = enqueue('pause-me');
    await until(() => store.approvals.listPending().length, 'expected pending approval');
    const second = enqueue('same-connection', choice(a, 'pro'));
    assert.equal(tasks.inspectTask(second.id).status, 'queued');
    assert.equal(locks.listActive().length, 0);
    const third = enqueue('other-connection', choice(b));
    await until(() => tasks.inspectTask(third.id).receipt, 'independent connection blocked');
    assert.deepEqual(runs, [first.id, third.id]);
    await manager.resolveApproval(store.approvals.listPending()[0].id, 'approved');
    await until(() => tasks.inspectTask(second.id).receipt, 'queue did not resume');
    assert.deepEqual(runs, [first.id, third.id, second.id]);
    assert.equal(tasks.inspectTask(second.id).receipt.execution.source, 'once');
    assert.match(modelExecutionLabel(tasks.inspectTask(second.id)), /p1 · base · 单次指定/);
    assert.equal(tasks.inspectTask(second.id).receipt.execution.model, 'base');
  } finally { await manager.dispose(); }
});

test('ACP fixed models reject failed changes, and OAuth never inherits service API credentials', async t => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-fake-acp-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const script = path.join(ws, 'agent.cjs');
  fs.writeFileSync(script, `require('node:readline').createInterface({input: process.stdin}).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.id == null) return;
    const result = msg.method === 'initialize' ? {protocolVersion:1,agentCapabilities:{}} :
      {sessionId:'s',models:{currentModelId:'base',availableModels:[{modelId:'base',name:'base'},{modelId:'pro',name:'pro'}]}};
    const reply = msg.method === 'session/set_model' ? {error:{code:-32602,message:'not available'}} : {result};
    console.log(JSON.stringify({jsonrpc:'2.0',id:msg.id,...reply}));
  });`);
  const cfg = { preset: 'custom', customCommand: process.execPath, customArgs: [script] };
  assert.equal((await new AcpEngine({ ...cfg, model: 'base' }).testConnection()).ok, true);
  for (const model of ['unavailable', 'pro']) assert.equal((await new AcpEngine({ ...cfg, model }).testConnection()).ok, false);
  const old = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = 'ambient-key';
    assert.equal(buildMinimalChildEnv({ preset: 'agy' }, undefined, ws).GEMINI_API_KEY, undefined);
    assert.equal(buildMinimalChildEnv({ preset: 'agy' }, 'dedicated', ws).GEMINI_API_KEY, 'dedicated');
    assert.equal(buildMinimalChildEnv(cfg).GEMINI_API_KEY, undefined);
    const openCode = buildMinimalChildEnv({ preset: 'opencode', apiKeyEnv: 'ANTHROPIC_API_KEY' }, 'selected');
    assert.equal(openCode.ANTHROPIC_API_KEY, 'selected');
    assert.equal(openCode.OPENAI_API_KEY, undefined);
  } finally {
    if (old === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = old;
  }
});

test('OpenCode key targets stay within the preset and cannot override runtime variables', async t => {
  const { verify, add, settings, svc, revision } = setup(t);
  const req = { kind: 'acp', preset: 'opencode', name: 'CLI', key: 'scoped-key', maxTasks: 1, model: '' };
  await assert.rejects(verify({ ...req, apiKeyEnv: 'PATH' }), /不支持/);
  const id = await add({ ...req, apiKeyEnv: 'ANTHROPIC_API_KEY' });
  assert.equal(settings.get().models.connections[0].acp.apiKeyEnv, 'ANTHROPIC_API_KEY');
  await assert.rejects(verify({ id, apiKeyEnv: 'OPENAI_API_KEY', model: '' }), /重新验证/);
  assert.throws(() => svc.edit({ id, revision: revision(), name: 'cli', maxTasks: 1, secretName: 'fake' }));
});

test('incompatible HTTP browser transport blocks the original target without fallback', async t => {
  const { svc, settings, factory, mcps, calls, assign, add, closed } = setup(t);
  mcps.listConfigs = () => [{ ...browser, transport: 'http', url: 'http://localhost/' }];
  const a = await add(acp('p1'));
  assign(choice(a), choice(a));
  const pin = svc.pinTask('ws:writer', { mcpTags: ['browser'] });
  assert.equal(pin.requiresBrowser, true);
  const router = new ModelRouter('task', settings, factory, mcps);
  await assert.rejects(router.createSession({ pin, mcpServers: [] }), /浏览器/);
  assert.equal(calls.length, 0);
  await assert.rejects(router.createSession({ pin, mcpServers: mcps.listConfigs() }), /HTTP MCP/);
  assert.equal(calls.length, 1);
  assert.equal(closed.length, 1);
});

test('Chat-delegated jobs inherit the workstream browser profile even without explicit tags', async t => {
  const { deps, mcps, add, assign, tasks, svc } = setup(t);
  const id = await add(acp('p1'));
  deps.workstreams.list = () => [
    { slug: 'writer', title: 'Writing', platforms: ['掘金'], browserProfile: 'editor' },
    { slug: 'mail', title: 'Mail', platforms: ['email'], browserProfile: 'none' },
  ];
  mcps.listConfigs = () => [{ ...browser, tags: ['browser:editor'] }];
  assign(choice(id), choice(id));
  const task = tasks.dispatchTask({ kind: 'ops', project: 'writer', title: 'Inspect page' }).task;
  assert.equal(taskPin(task).browserProfile, 'editor');
  assert.throws(() => svc.pinTask('ws:writer', { mcpTags: ['browser:other'] }), /浏览器档案/);
  assert.throws(() => svc.pinTask('ws:mail', { mcpTags: ['web'] }), /浏览器档案/);
});


test('owner-opted Worker model is chosen only when no explicit goal/one-time choice, and remains pinned across profile edits', async t=>{
  const {add,assign,svc,store,bus,settings,ws}=setup(t);
  const a=await add(acp('p1')),b=await add(acp('p2'));assign(choice(a),choice(a),{mail:{task:choice(a)}});
  const worker=store.workers.create({name:'Offer B',role:'General',mode:'general',enabled:true,maxConcurrency:1,model:choice(b),offerModel:true});
  const tasks=new TaskStoreService(store.tasks,bus,undefined,store.approvals,(s,p,o,r)=>pinTaskForWorkerPool(settings.get().models,store.workers,svc.pinTask.bind(svc),s,p,o,r));
  const dispatch=(title,scopeId='main',once)=>tasks.dispatchTask({kind:'agent-job',title,scopeId,payload:{}},once).task;
  const offered=dispatch('offer-compatible');assert.equal(taskPin(offered).connectionId,b);assert.equal(taskPin(offered).source,'worker');
  assert.equal(pinTaskForWorkerPool(settings.get().models,store.workers,svc.pinTask.bind(svc),'main',{},undefined,{kind:'agent-job',sideEffect:false},id=>id!==b).connectionId,a);
  const explicit=dispatch('explicit','main',choice(a));assert.equal(taskPin(explicit).connectionId,a);assert.equal(taskPin(explicit).source,'once');
  const goal=dispatch('goal-specific','ws:mail');assert.equal(taskPin(goal).connectionId,a);assert.equal(taskPin(goal).source,'workstream');
  store.workers.update(worker.id,worker.revision,{offerModel:false});
  assert.equal(taskPin(dispatch('fallback')).connectionId,a);assert.equal(taskPin(store.tasks.getById(offered.id)).connectionId,b);
  const narrow=store.workers.create({name:'Readonly offer',role:'viewer',mode:'read_only',enabled:true,maxConcurrency:1,model:choice(b),offerModel:true});
  assert.equal(taskPin(dispatch('not readonly')).connectionId,a);
  const read=tasks.dispatchTask({kind:'agent-job',title:'trusted readonly',payload:{}},undefined,{origin:'system',readOnly:true}).task;
  assert.equal(taskPin(read).connectionId,b);assert.equal(taskPin(read).source,'worker');
  assert.equal(store.workers.get(narrow.id).offerModel,true);
  // Execute the actual frozen pins via TaskLane rather than verifying metadata only.
  const seen=new Map(), manager=new TaskLaneManager({workspaceDir:ws,taskRepo:store.tasks,approvalRepo:store.approvals,
    workerProfiles:store.workers,locks:new ResourceLockManager(store.locks),eventBus:bus,
    admission:(task,active)=>modelAdmission(settings.get().models,task,active),
    engine:{name:'synthetic',async createSession(o){seen.set(o.taskId,o.pin);return {sessionId:o.taskId,async prompt(){return {text:'local fixture',toolCalls:0,durationMs:1,stopReason:'end_turn'};},async cancel(){},async close(){}};}},
    capabilityServer:{getMcpServerConfig:()=>({name:'kith-core'})},externalMcps:{listConfigs:()=>[],getServersForLane:()=>[]},skills:{readSkill:()=>null},memory:{listLessons:()=>[],readCore:()=>'',upsertLesson(){}},billing:{record(){}},maintenance:store.maintenance,notifier:{async notify(){}},sandbox:{name:'noop'}});
  try{manager.kick();await until(()=>store.tasks.listActive().length===0);
    assert.equal(seen.get(offered.id).connectionId,b);assert.equal(store.tasks.getById(offered.id).workerAssignment.workerId,worker.id);
    assert.equal(seen.get(explicit.id).connectionId,a);assert.equal(seen.get(goal.id).connectionId,a);
    assert.equal(store.tasks.getById(read.id).workerAssignment.workerId,narrow.id);
  }finally{await manager.dispose();}
});
