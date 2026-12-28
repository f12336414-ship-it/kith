import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  MemoryEpochMismatchError,
  MemoryHttpClient,
} from '../dist/adapters/memory/memory-http-client.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { DEFAULT_APPROVALS } from '../dist/contracts/permissions.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { parseLocalTighteningDirectives } from '../dist/domain/permissions/local-tightening-parser.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { LocalConstraintStore } from '../dist/runtime/memory/local-constraint-store.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { PermissionSession } from '../dist/runtime/permissions/permission-session.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { createMemoryServiceWiring } from '../dist/wiring/memory-wiring.js';
import { until } from './wait-for.mjs';

function makeTmpDir(prefix = 'kith-p0-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const permOptions = ['allow_once', 'reject_once'].map((kind) => ({ kind, name: kind, optionId: kind }));
const toolReq = (toolName, rawInput = {}) => ({ toolName, rawInput, title: toolName, kind: 'other', options: permOptions });

function makeRemoteConstraint(overrides = {}) {
  return {
    constraintId: 'cst_remote_1',
    ownerId: 'owner_1',
    sourceEventId: 'evt_1',
    originWorkId: 'main',
    appliesTo: 'ws:csdn-ops',
    actionKey: 'publish',
    actionCategory: 'publish',
    polarity: 'allow',
    enforcement: 'allow',
    excludedScopes: [],
    summary: '允许 CSDN 自动发布',
    status: 'active',
    version: 1,
    seq: 100,
    occurredAt: '2026-12-26T00:00:00.000Z',
    recordedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

test('P0-1: SQLite v21 -> v22 migration adds sensitivity, lineage cursor columns, and local_execution_constraints', (t) => {
  const dir = makeTmpDir('kith-p0-mig-');
  const dbPath = path.join(dir, 'kith.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(dbPath);
  assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }, 21), 21);
  raw.prepare(
    `INSERT INTO memory_outbox (source_event_id, entity_kind, entity_id, payload_json, attachments_json, status, attempts, created_at)
     VALUES ('message:old_1', 'message', 'old_1', '{"sourceEventId":"message:old_1","kind":"chat.user","actor":"user","body":"hi","occurredAt":"2026-01-01T00:00:00.000Z"}', '[]', 'pending', 0, '2026-01-01T00:00:00.000Z')`,
  ).run();
  raw.prepare("INSERT INTO memory_sync_state (key, value) VALUES ('changes_seq', '42')").run();
  raw.close();

  const store = createSqliteStorage(dbPath, dir);
  assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
  assert.ok(LATEST_SCHEMA_VERSION >= 22);

  const items = store.outbox.claimPending(10);
  assert.equal(items.length, 1);
  assert.equal(items[0].sensitivity, 'private');
  assert.equal(items[0].payload.sensitivity, 'private');

  assert.deepEqual(store.outbox.getLineageState(), { cursorSeq: 42 });
  store.outbox.setLineageState({ datasetId: 'ds_alpha', epoch: 2, generationId: 'gen_abc', cursorSeq: 77 });
  store.close();

  const reopened = createSqliteStorage(dbPath, dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.outbox.getLineageState(), {
    datasetId: 'ds_alpha',
    epoch: 2,
    generationId: 'gen_abc',
    cursorSeq: 77,
  });
  const saved = reopened.localConstraints.upsert({
    scopeKey: 'csdn',
    actionKey: 'publish',
    effect: 'ask',
    sourceText: '以后 CSDN 不要自动发布',
  });
  assert.equal(reopened.localConstraints.listActive().length, 1);
  assert.equal(reopened.localConstraints.revoke(saved.id), true);
  assert.equal(reopened.localConstraints.listActive().length, 0);
  assert.ok(reopened.localConstraints.listAll(true)[0].revokedAt);
});

test('P0-2: Outbox propagates sensitivity field (public/private/sensitive) end-to-end to syncEvents', async (t) => {
  const dir = makeTmpDir('kith-p0-sens-');
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  store.messages.append({
    id: 'm_pub', sessionId: 's1', scopeId: 'main', role: 'user',
    content: 'public note', sensitivity: 'public', createdAt: '2026-12-26T00:00:00.000Z',
  });
  store.messages.append({
    id: 'm_def', sessionId: 's1', scopeId: 'main', role: 'user',
    content: 'default private note', createdAt: '2026-12-26T00:01:00.000Z',
  });
  store.messages.append({
    id: 'm_sens', sessionId: 's1', scopeId: 'main', role: 'user',
    content: 'secret medical note', sensitivity: 'sensitive', createdAt: '2026-12-26T00:02:00.000Z',
  });

  const sentBatches = [];
  const client = {
    uploadBlob: async () => ({ digest: '', bytes: 0 }),
    syncEvents: async (req) => {
      sentBatches.push(req);
      return {
        ok: true,
        datasetId: 'ds_1',
        epoch: 1,
        generationId: 'gen_1',
        committedSeq: 3,
        results: req.events.map((e, i) => ({ sourceEventId: e.sourceEventId, status: 'inserted', seq: i + 1 })),
      };
    },
    listChanges: async () => ({ committedSeq: 3, changes: [] }),
  };

  const worker = new MemorySyncWorker({
    outbox: store.outbox,
    client,
    artifacts: store.artifacts,
    sourceId: 'kith_local',
  });

  const res = await worker.drainOnce();
  assert.equal(res.acked, 3);
  assert.equal(sentBatches.length, 1);
  const byId = new Map(sentBatches[0].events.map((e) => [e.sourceEventId, e]));
  assert.equal(byId.get('message:m_pub')?.sensitivity, 'public');
  assert.equal(byId.get('message:m_def')?.sensitivity, 'private');
  assert.equal(byId.get('message:m_sens')?.sensitivity, 'sensitive');

  const raw = new DatabaseSync(path.join(dir, 'kith.db'), { readOnly: true });
  t.after(() => raw.close());
  const rows = raw.prepare('SELECT entity_id, sensitivity, payload_json FROM memory_outbox ORDER BY id ASC').all();
  assert.deepEqual(
    rows.map((r) => [r.entity_id, r.sensitivity]),
    [['m_pub', 'public'], ['m_def', 'private'], ['m_sens', 'sensitive']],
  );
  // Acked payloads are scrubbed of body while preserving sensitivity metadata.
  assert.equal(JSON.parse(rows[2].payload_json).sensitivity, 'sensitive');
  assert.equal(JSON.parse(rows[2].payload_json).body, undefined);
});

test('P0-3: Verified human chat tightening blocks action despite remote allow/backfill, clears PermissionSession grants, and only explicit local revoke lifts it', async (t) => {
  const dir = makeTmpDir('kith-p0-policy-');
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  const memory = new MemoryService(dir, store.memory, bus, false);
  memory.init();
  const tasks = new TaskStoreService(store.tasks, bus);
  const chatRoDir = path.join(dir, 'chat-ro');
  fs.mkdirSync(chatRoDir, { recursive: true });

  // Parser handles tightening variants (global, scoped, exclusion) and never emits relaxations or non-committed utterances.
  assert.deepEqual(parseLocalTighteningDirectives('以后 CSDN 允许自动发布'), []);
  assert.deepEqual(parseLocalTighteningDirectives('可以自动发布了吗？'), []);
  assert.deepEqual(parseLocalTighteningDirectives('如果以后不要自动发布呢'), []);
  assert.deepEqual(parseLocalTighteningDirectives('他说「禁止自动发布」'), []);
  for (const phrase of ['以后不要自动发布', '禁止自动发布', '不允许自动发布']) {
    const parsed = parseLocalTighteningDirectives(phrase);
    assert.equal(parsed.length, 1, phrase);
    assert.equal(parsed[0].scopeKey, 'global', phrase);
    assert.equal(parsed[0].actionKey, 'publish', phrase);
    assert.equal(parsed[0].effect, 'ask', phrase);
  }
  const excl = parseLocalTighteningDirectives('除了 CSDN，其他平台不要自动发布');
  assert.equal(excl.length, 1);
  assert.equal(excl[0].scopeKey, 'global!csdn');

  let gate;
  let permSession;
  const localStore = new LocalConstraintStore(store.localConstraints, {
    listKnownWorkstreams: () => store.workstreams.list(),
    onTightened: () => {
      gate?.clearGrants();
      permSession?.clear();
    },
  });
  const guard = new MemoryConstraintGuard({ localConstraints: localStore });
  const allowAllPolicy = { ...DEFAULT_APPROVALS, allowAll: true };

  gate = new TaskApprovalGate(
    store.tasks,
    store.approvals,
    new ResourceLockManager(store.locks),
    { notify: async () => {} },
    bus,
    dir,
    undefined,
    {
      getPolicy: () => allowAllPolicy,
      journal: store.journal,
      checkMemoryConstraint: (i) => guard.checkAction(i),
    },
  );

  const chatLane = new ChatLane({
    chatRoDir,
    workspaceDir: dir,
    engine: {
      name: 'fake',
      createSession: async () => ({
        sessionId: 'sess_1',
        prompt: async () => ({ text: '好的，已记住。', stopReason: 'end_turn', toolCalls: 0, durationMs: 2 }),
        cancel: async () => {},
        close: async () => {},
      }),
      dispose: async () => {},
    },
    capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', command: 'noop', args: [], env: [] }) },
    memory,
    tasks,
    billing: { record: () => {} },
    messageRepo: store.messages,
    maintenance: store.maintenance,
    eventBus: bus,
    onVerifiedUserMessage: ({ text, scopeId, messageId }) => localStore.captureFromVerifiedUserTurn(text, { scopeId, sourceMessageId: messageId }),
  });

  t.after(async () => {
    gate.dispose();
    await chatLane.dispose();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const makeTask = (slug) => {
    const task = tasks.dispatchTask({ kind: 'workstream-step', project: slug, title: `run-${slug}`, payload: { autonomy: 'full' } }).task;
    store.tasks.claim(task);
    return task;
  };
  const csdnTask = makeTask('csdn-ops');
  const xTask = makeTask('x-ops');
  const activeMap = new Map([
    [csdnTask.id, { task: csdnTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} }],
    [xTask.id, { task: xTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} }],
  ]);
  gate.bindActiveTaskLookup((id) => activeMap.get(id));

  const csdnReserve = toolReq('kith_action_reserve', { platform: 'csdn', account: 'acct_1', actionType: 'publish', content: 'post' });
  const xReserve = toolReq('kith_action_reserve', { platform: 'x', account: '@me', actionType: 'publish', content: 'tweet' });

  // Before tightening: allowAll permits CSDN publish.
  assert.equal((await gate.requestPermission(csdnTask, [], csdnReserve, [], () => {})).optionId, 'allow_once');

  // Seed a reusable task grant in PermissionSession (main-scope task where base policy is 'ask' and canReuse is true).
  const mainCsdnTask = tasks.dispatchTask({
    kind: 'agent-job', scopeId: 'main', title: 'main-csdn', payload: {},
  }).task;
  store.tasks.claim(mainCsdnTask);
  permSession = new PermissionSession({
    getPolicy: () => DEFAULT_APPROVALS,
    checkMemoryConstraint: (i) => guard.checkAction(i),
  });
  const baseVerdict = permSession.evaluate(mainCsdnTask, csdnReserve, { workspaceDir: dir });
  assert.equal(baseVerdict.decision, 'ask');
  permSession.grantCallback(mainCsdnTask, baseVerdict, () => true)('task');
  assert.equal(permSession.evaluate(mainCsdnTask, csdnReserve, { workspaceDir: dir }).decision, 'allow');

  // Verified user chat turn expresses tightening directives -> immediately persists AND clears PermissionSession grants!
  const pendingTurn = chatLane.sendMessage('以后 CSDN 不要自动发布；严禁在 X 发帖', {
    scopeId: 'main', ownerInput: true, requestId: 'synthetic-owner-stop',
  });
  // Deliberately inspect before the async lane/model even starts.
  assert.deepEqual(localStore.listActive().map(row => row.sourceMessageId), ['synthetic-owner-stop', 'synthetic-owner-stop']);
  await pendingTurn;
  assert.equal(localStore.listActive().length, 2);
  assert.equal(permSession.evaluate(mainCsdnTask, csdnReserve, { workspaceDir: dir }).decision, 'ask');
  assert.equal(permSession.evaluate(mainCsdnTask, csdnReserve, { workspaceDir: dir }).source, '本地执行策略');

  // System-triggered turn must NOT mint local execution constraints.
  await chatLane.sendMessage('严禁在 Juejin 发帖', { scopeId: 'main', systemTrigger: true });
  assert.equal(localStore.listActive().length, 2);

  // Natural-language relaxing message in chat must NOT remove or weaken local constraints.
  await chatLane.sendMessage('以后 CSDN 允许自动发布；允许在 X 发帖', { scopeId: 'main', ownerInput: true });
  assert.equal(localStore.listActive().length, 2);

  const quoted = await chatLane.sendMessage('朋友说“别发邮件”', {scopeId:'main',ownerInput:true});
  assert.equal(localStore.listActive().length,2);
  assert.doesNotMatch(quoted.reply,/已禁止受控邮件/);
  for(const text of ['先别给小王发邮件','以后别给对方发邮件']){
    const narrow=await chatLane.sendMessage(text,{scopeId:'main',ownerInput:true});
    assert.match(narrow.reply,/没有改变/);assert.equal(localStore.listActive().length,2);
  }
  for(const text of ['如果我说先别发邮件会怎样？','禁止发送邮件吗？']){
    await chatLane.sendMessage(text,{scopeId:'main',ownerInput:true});
    assert.equal(localStore.listActive().length,2);
  }
  for(const text of ['别发邮件','先别发邮件','暂停发邮件']){
    const receipt=await chatLane.sendMessage(text,{scopeId:'main',ownerInput:true});
    assert.match(receipt.reply,/已禁止受控邮件发送/);
    const mail=localStore.listActive().find(c=>c.actionKey==='mail');assert.ok(mail);
    assert.equal(localStore.revokeConstraint(mail.id),true);
  }

  // Remote Memory sync later sends 'allow' + historical backfill -> local tightenings MUST STILL HOLD!
  guard.update(
    [
      makeRemoteConstraint({ appliesTo: 'ws:csdn-ops', polarity: 'allow', enforcement: 'allow', seq: 200 }),
      makeRemoteConstraint({ constraintId: 'cst_r_x', appliesTo: 'ws:x-ops', polarity: 'allow', enforcement: 'allow', seq: 201 }),
    ],
    201,
    { datasetId: 'ds_1', epoch: 1, generationId: 'gen_1' },
  );

  // X is hard-denied locally despite remote 'allow' and allowAll.
  assert.equal((await gate.requestPermission(xTask, [], xReserve, [], () => {})).optionId, 'reject_once');

  // CSDN requires human approval locally despite remote 'allow' and allowAll, and scope grant is blocked.
  const csdnPrompt = gate.requestPermission(csdnTask, [], csdnReserve, [], () => {});
  await until(() => gate.listPending().length === 1);
  const appr = gate.listPending()[0];
  assert.equal(appr.explanation.source, '本地执行策略');
  assert.equal(appr.explanation.reusable, false);
  assert.throws(() => gate.resolve(appr.id, 'approved', undefined, 'scope'), /扩大授权/);
  gate.resolve(appr.id, 'approved', undefined, 'once');
  assert.equal((await csdnPrompt).optionId, 'allow_once');

  // Remote Memory constraints (forbid, require_approval, allow, external harness/worker/backfill) MUST NEVER flip Kith execution verdicts!
  guard.update(
    [
      makeRemoteConstraint({
        constraintId: 'cst_r_forbid_csdn',
        appliesTo: 'ws:csdn-ops',
        polarity: 'forbid',
        enforcement: 'forbid',
        summary: '远端严禁 CSDN 发布',
        seq: 205,
      }),
      makeRemoteConstraint({
        constraintId: 'cst_r_ask_x',
        appliesTo: 'ws:x-ops',
        polarity: 'forbid',
        enforcement: 'require_approval',
        summary: '远端仅要求 X 确认',
        seq: 206,
      }),
      makeRemoteConstraint({
        constraintId: 'cst_r_forbid_juejin',
        appliesTo: 'ws:juejin-ops',
        polarity: 'forbid',
        enforcement: 'forbid',
        summary: '远端严禁 Juejin 发布',
        seq: 207,
      }),
    ],
    207,
    { datasetId: 'ds_1', epoch: 1, generationId: 'gen_1' },
  );
  // Local CSDN tightening ('ask') stays 'ask' (NOT flipped to 'deny' by remote forbid); local X forbid stays 'deny'.
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' })?.decision, 'ask');
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' })?.source, 'local');
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:x-ops', platform: 'x' })?.decision, 'deny');
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:x-ops', platform: 'x' })?.source, 'local');
  // Juejin has NO local constraint -> remote forbid has ZERO effect on Kith execution verdict!
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:juejin-ops', platform: 'juejin' }), null);

  // Remote 'allow' never auto-grants permission when base policy is default ('ask').
  guard.update([makeRemoteConstraint({ appliesTo: 'ws:juejin-ops', polarity: 'allow', enforcement: 'allow', seq: 210 })], 210, { datasetId: 'ds_1', epoch: 1, generationId: 'gen_1' });
  const juejinTask = tasks.dispatchTask({
    kind: 'agent-job', project: 'juejin-ops', title: 'draft-juejin', payload: { autonomy: 'draft' },
  }).task;
  store.tasks.claim(juejinTask);
  const juejinReserve = toolReq('kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'publish', content: 'hi' });
  assert.equal(permSession.evaluate(juejinTask, juejinReserve, { workspaceDir: dir }).decision, 'ask');

  // Explicit human revoke removes CSDN local constraint (and records revoked_at).
  const csdnLocal = localStore.listActive().find((c) => c.scopeKey === 'csdn' || c.scopeKey === 'ws:csdn-ops');
  assert.ok(csdnLocal);
  assert.equal(localStore.revokeConstraint(csdnLocal.id), true);
  assert.equal(localStore.revokeConstraint(csdnLocal.id), false);
  // After revoking local CSDN tightening, the previously-granted task grant stays cleared (still 'ask' under default policy)
  // while allowAll gate permits CSDN again.
  assert.equal(permSession.evaluate(mainCsdnTask, csdnReserve, { workspaceDir: dir }).decision, 'ask');
  assert.equal(permSession.evaluate(mainCsdnTask, csdnReserve, { workspaceDir: dir }).source, '系统默认');
  assert.equal((await gate.requestPermission(csdnTask, [], csdnReserve, [], () => {})).optionId, 'allow_once');
});

test('P0-4: MemoryHttpClient parses generationId across endpoints, sends lineage params/headers, and throws MemoryEpochMismatchError on 409', async (t) => {
  const seen = [];
  let mode = 'normal';

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    seen.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      expectedGen: req.headers['x-memory-expected-generation'],
      body: bodyText ? JSON.parse(bodyText) : undefined,
    });

    res.setHeader('Content-Type', 'application/json');
    if (mode === 'mismatch' && (url.pathname === '/v1/sync/changes' || url.pathname === '/v1/sync/events')) {
      res.writeHead(409);
      res.end(JSON.stringify({
        error: 'EPOCH_MISMATCH',
        code: 'EPOCH_MISMATCH',
        datasetId: 'ds_live',
        epoch: 1,
        generationId: 'gen_restored_2',
        committedSeq: 12,
      }));
      return;
    }

    res.writeHead(200);
    if (url.pathname === '/v1/health') {
      res.end(JSON.stringify({ ok: true, datasetId: 'ds_live', epoch: 1, generationId: 'gen_1', committedSeq: 50 }));
    } else if (url.pathname === '/v1/sync/events') {
      res.end(JSON.stringify({ ok: true, datasetId: 'ds_live', epoch: 1, generationId: 'gen_1', committedSeq: 51, results: [] }));
    } else if (url.pathname === '/v1/sync/changes') {
      res.end(JSON.stringify({ datasetId: 'ds_live', epoch: 1, generationId: 'gen_1', committedSeq: 51, changes: [] }));
    } else if (url.pathname === '/v1/constraints/active') {
      res.end(JSON.stringify({ datasetId: 'ds_live', epoch: 1, generationId: 'gen_1', committedSeq: 51, constraints: [] }));
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));

  const client = new MemoryHttpClient({
    baseUrl: `http://127.0.0.1:${srv.address().port}`,
    secrets: { get: () => 'tok_sync' },
  });

  const h = await client.health();
  assert.equal(h.datasetId, 'ds_live');
  assert.equal(h.epoch, 1);
  assert.equal(h.generationId, 'gen_1');

  const ev = await client.syncEvents(
    { sourceId: 'kith_local', events: [], ingestMode: 'live' },
    { role: 'sync' },
    { expectedGenerationId: 'gen_1' },
  );
  assert.equal(ev.generationId, 'gen_1');
  assert.equal(seen.at(-1).expectedGen, 'gen_1');
  assert.equal(seen.at(-1).body.ingest_mode, 'live');

  const ch = await client.listChanges(50, 20, { role: 'sync' }, { datasetId: 'ds_live', epoch: 1, generationId: 'gen_1' });
  assert.equal(ch.generationId, 'gen_1');
  assert.deepEqual(seen.at(-1).query, {
    after_seq: '50',
    limit: '20',
    dataset_id: 'ds_live',
    epoch: '1',
    generation_id: 'gen_1',
  });

  const ac = await client.listActiveConstraints();
  assert.equal(ac.generationId, 'gen_1');

  mode = 'mismatch';
  await assert.rejects(
    () => client.listChanges(50, 20, { role: 'sync' }, { datasetId: 'ds_live', epoch: 1, generationId: 'gen_1' }),
    (err) => {
      assert.ok(err instanceof MemoryEpochMismatchError);
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, 'EPOCH_MISMATCH');
      assert.equal(err.datasetId, 'ds_live');
      assert.equal(err.epoch, 1);
      assert.equal(err.generationId, 'gen_restored_2');
      assert.equal(err.committedSeq, 12);
      return true;
    },
  );
  await assert.rejects(
    () => client.syncEvents({ sourceId: 'kith_local', events: [] }, { role: 'sync' }, { expectedGenerationId: 'gen_1' }),
    (err) => err instanceof MemoryEpochMismatchError && err.generationId === 'gen_restored_2',
  );
});

test('P0-5: Lineage change (same epoch=1, new generationId, lower seq) resets cursor, clears recall & grants, and preserves local execution constraints', async (t) => {
  const dir = makeTmpDir('kith-p0-lineage-');
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let serverState = {
    datasetId: 'ds_restore',
    epoch: 1,
    generationId: 'gen_1',
    committedSeq: 50,
    constraints: [],
  };
  let constraintsGate = null;

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (url.pathname === '/v1/sync/changes') {
      const qGen = url.searchParams.get('generation_id');
      const qEpoch = url.searchParams.get('epoch');
      const qDs = url.searchParams.get('dataset_id');
      if ((qGen && qGen !== serverState.generationId) || (qEpoch && Number(qEpoch) !== serverState.epoch) || (qDs && qDs !== serverState.datasetId)) {
        res.writeHead(409);
        res.end(JSON.stringify({
          error: 'EPOCH_MISMATCH',
          code: 'EPOCH_MISMATCH',
          datasetId: serverState.datasetId,
          epoch: serverState.epoch,
          generationId: serverState.generationId,
          committedSeq: serverState.committedSeq,
        }));
        return;
      }
      const afterSeq = Number(url.searchParams.get('after_seq') ?? '0');
      const changes = afterSeq < serverState.committedSeq
        ? [{
            ownerId: 'o1', seq: serverState.committedSeq, targetKind: 'memory', targetId: 'm1',
            revision: 1, operation: 'memory_added', tombstoneKeyHash: null, recordedAt: '2026-12-26T00:00:00.000Z',
          }]
        : [];
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: serverState.datasetId,
        epoch: serverState.epoch,
        generationId: serverState.generationId,
        committedSeq: serverState.committedSeq,
        changes,
      }));
      return;
    }

    if (url.pathname === '/v1/constraints/active') {
      if (constraintsGate) await constraintsGate.promise;
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: serverState.datasetId,
        epoch: serverState.epoch,
        generationId: serverState.generationId,
        committedSeq: serverState.committedSeq,
        constraints: serverState.constraints,
      }));
      return;
    }

    if (url.pathname === '/mcp') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200);
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              items: [{
                targetKind: 'memory', id: 'm_cached', revision: 1, kind: 'fact', text: 'gen_1 cached fact',
                basis: 'user_explicit', historicalOnly: false, sourceEventIds: [], artifactIds: [],
                occurredAt: '2026-12-26T00:00:00.000Z', source: 'primary',
              }],
              recentUnextractedEvents: [],
              suppressedStaleMemoryIds: [],
              committedSeq: serverState.committedSeq,
              indexedThrough: serverState.committedSeq,
              extractedThrough: serverState.committedSeq,
              indexLagSeq: 0,
              tailScanned: false,
              engineStatus: 'ok',
              degraded: false,
            }),
          }],
        },
      }));
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));

  let grantsCleared = 0;
  const seenGenChanges = [];
  const wiring = createMemoryServiceWiring({
    getSettings: () => ({
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      baseUrl: `http://127.0.0.1:${srv.address().port}`,
    }),
    secrets: { get: () => 'tok_any' },
    outbox: store.outbox,
    artifacts: store.artifacts,
    localConstraints: store.localConstraints,
    onClearPermissionGrants: () => { grantsCleared += 1; },
    onGenerationChange: (lin) => { seenGenChanges.push(lin); },
    startWorker: false,
  });
  t.after(() => wiring.dispose());

  // 1. Sync on gen_1 (epoch=1, seq=50), populate warm recall cache.
  await wiring.syncWorker.pollChangesOnce();
  await wiring.syncWorker.syncActiveConstraintsOnce();
  assert.deepEqual(store.outbox.getLineageState(), {
    datasetId: 'ds_restore', epoch: 1, generationId: 'gen_1', cursorSeq: 50,
  });
  assert.equal(wiring.constraintGuard.getCommittedSeq(), 50);

  const recall1 = await wiring.recallBridge.recallForChatTurn({
    scopeId: 'main', sessionId: 'acp_warm_1', query: 'fact', isWarmSession: true, isAcpEngine: true,
  });
  assert.ok(recall1?.includes('gen_1 cached fact'));
  assert.equal(wiring.recallBridge.getSessionStats('acp_warm_1').injectedCount, 1);

  // Add a local forbid on mail to verify local deny still outranks resyncing 'ask'.
  wiring.localConstraints.addConstraint({
    scopeKey: 'global', actionKey: 'mail', effect: 'forbid', sourceText: '本地禁止发邮件',
  });
  grantsCleared = 0;

  // 2. Restore same backup: SAME epoch=1, NEW generationId='gen_2', LOWER committedSeq=12 with CSDN ban!
  serverState = {
    datasetId: 'ds_restore',
    epoch: 1,
    generationId: 'gen_2',
    committedSeq: 12,
    constraints: [makeRemoteConstraint({
      constraintId: 'cst_gen2_ban',
      appliesTo: 'ws:csdn-ops',
      polarity: 'forbid',
      enforcement: 'forbid',
      summary: 'gen_2 禁止 CSDN 发布',
      seq: 12,
    })],
  };
  // Hold the triggered constraint refresh so we can assert fail-closed resyncing state!
  constraintsGate = Promise.withResolvers();

  const pollRes = await wiring.syncWorker.pollChangesOnce();
  assert.equal(pollRes.generationChanged, true);
  assert.equal(pollRes.cursorSeq, 0);
  assert.deepEqual(store.outbox.getLineageState(), {
    datasetId: 'ds_restore', epoch: 1, generationId: 'gen_2', cursorSeq: 0,
  });
  assert.equal(seenGenChanges.length, 1);
  assert.equal(seenGenChanges[0].generationId, 'gen_2');
  assert.equal(grantsCleared, 1, 'PermissionSession grants must be cleared on generation change');
  assert.equal(wiring.recallBridge.getSessionStats('acp_warm_1').injectedCount, 0, 'Recall cache must be cleared on generation change');
  assert.equal(wiring.constraintGuard.isResyncing(), true);

  // Local execution constraints stay immediately active across remote generation resyncs; remote resyncing never fabricates execution verdicts.
  for (const rule of ['publish', 'budget', 'deleteFile', 'outside', 'restricted', 'reply']) {
    assert.equal(
      wiring.constraintGuard.checkAction({ rule, toolName: rule, scopeId: 'ws:csdn-ops', platform: 'csdn' }),
      null,
      `remote resyncing must not alter unconstrained execution verdict for rule=${rule}`,
    );
  }
  const mailVerdict = wiring.constraintGuard.checkAction({ rule: 'mail', toolName: 'kith_send_email', scopeId: 'ws:csdn-ops' });
  assert.equal(mailVerdict?.decision, 'deny', 'active local forbid must remain immediately enforced across remote restores');
  assert.equal(mailVerdict?.source, 'local');
  assert.equal(
    wiring.constraintGuard.checkAction({ rule: 'read', toolName: 'read_file', scopeId: 'ws:csdn-ops' }),
    null,
    'read-only actions stay unblocked',
  );

  // Late snapshot from old generation gen_1 (even with seq=99) must be ignored while resyncing!
  wiring.constraintGuard.update([], 99, { datasetId: 'ds_restore', epoch: 1, generationId: 'gen_1' });
  assert.equal(wiring.constraintGuard.isResyncing(), true);

  // 3. Release new generation's diagnostic snapshot (seq=12 < old seq=50) -> updates metadata without altering execution verdicts!
  constraintsGate.resolve();
  await until(() => !wiring.constraintGuard.isResyncing(), 1500);
  assert.equal(wiring.constraintGuard.getCommittedSeq(), 12);
  assert.equal(wiring.constraintGuard.getLineage().generationId, 'gen_2');
  assert.equal(wiring.constraintGuard.list().length, 1);
  assert.equal(
    wiring.constraintGuard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' }),
    null,
    'remote gen_2 ban must not flip Kith execution verdict without a local constraint',
  );
  assert.equal(
    wiring.constraintGuard.checkAction({ rule: 'mail', toolName: 'kith_send_email', scopeId: 'ws:csdn-ops' })?.decision,
    'deny',
    'local forbid remains active after remote restore completes',
  );

  // Same-lineage older snapshot (gen_2, seq=11) is ignored!
  wiring.constraintGuard.update([], 11, { datasetId: 'ds_restore', epoch: 1, generationId: 'gen_2' });
  assert.equal(wiring.constraintGuard.getCommittedSeq(), 12);

  // Direct update() with a new generationId (same epoch=1, even lower seq=3) replaces diagnostic metadata cleanly!
  wiring.constraintGuard.update([], 3, { datasetId: 'ds_restore', epoch: 1, generationId: 'gen_3' });
  assert.equal(wiring.constraintGuard.getCommittedSeq(), 3);
  assert.equal(wiring.constraintGuard.getLineage().generationId, 'gen_3');
  assert.equal(wiring.constraintGuard.list().length, 0);
});

test('P0-6: In-flight write-ack and change-poll generation races never corrupt the new generation cursor', async (t) => {
  const dir = makeTmpDir('kith-p0-race-');
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  t.after(() => {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Seed persisted gen_1 at cursor 40.
  store.outbox.setLineageState({ datasetId: 'ds_race', epoch: 1, generationId: 'gen_1', cursorSeq: 40 });
  store.messages.append({
    id: 'm_race_1', sessionId: 's1', scopeId: 'main', role: 'user',
    content: 'race message 1', createdAt: '2026-12-26T00:00:00.000Z',
  });

  // Case A: In-flight write-ack returns HTTP 200 with mismatched generationId='gen_2'.
  const genEvents = [];
  const mismatchClient = {
    uploadBlob: async () => ({ digest: '', bytes: 0 }),
    syncEvents: async (req) => ({
      ok: true,
      datasetId: 'ds_race',
      epoch: 1,
      generationId: 'gen_2',
      committedSeq: 5,
      results: req.events.map((e) => ({ sourceEventId: e.sourceEventId, status: 'inserted', seq: 5 })),
    }),
    listChanges: async () => ({ datasetId: 'ds_race', epoch: 1, generationId: 'gen_2', committedSeq: 5, changes: [] }),
  };

  const workerA = new MemorySyncWorker({
    outbox: store.outbox,
    client: mismatchClient,
    artifacts: store.artifacts,
    sourceId: 'kith_local',
    onGenerationChange: (lin) => { genEvents.push(lin); },
  });

  const drainA = await workerA.drainOnce();
  assert.equal(drainA.generationChanged, true);
  assert.equal(drainA.acked, 0, 'mismatched write-ack must not blindly ack item');
  assert.equal(drainA.retried, 1, 'item must be safely requeued for new generation');
  assert.deepEqual(store.outbox.getLineageState(), {
    datasetId: 'ds_race', epoch: 1, generationId: 'gen_2', cursorSeq: 0,
  });
  assert.equal(genEvents.length, 1);
  assert.equal(genEvents[0].generationId, 'gen_2');

  // Case B: Concurrent in-flight poll on gen_2 (slow, resolves with seq=88) races with 409 switching to gen_3.
  const slowPoll = Promise.withResolvers();
  const slowWrite = Promise.withResolvers();
  const remoteSeen = [];
  let pollCalls = 0;

  const raceClient = {
    uploadBlob: async () => ({ digest: '', bytes: 0 }),
    syncEvents: async () => slowWrite.promise,
    listChanges: async () => {
      pollCalls += 1;
      if (pollCalls === 1) return slowPoll.promise;
      throw new MemoryEpochMismatchError({
        datasetId: 'ds_race', epoch: 1, generationId: 'gen_3', committedSeq: 3,
      });
    },
  };

  const workerB = new MemorySyncWorker({
    outbox: store.outbox,
    client: raceClient,
    artifacts: store.artifacts,
    sourceId: 'kith_local',
    onRemoteChange: (changes) => { remoteSeen.push(...changes); },
    onGenerationChange: (lin) => { genEvents.push(lin); },
  });

  // Start slow poll & slow write while on gen_2.
  const inflightPoll = workerB.pollChangesOnce();
  const inflightWrite = workerB.drainOnce();
  await new Promise((r) => setImmediate(r));

  // Second poll hits HTTP 409 -> switches worker to gen_3 with cursorSeq=0.
  const switchPoll = await workerB.pollChangesOnce();
  assert.equal(switchPoll.generationChanged, true);
  assert.deepEqual(store.outbox.getLineageState(), {
    datasetId: 'ds_race', epoch: 1, generationId: 'gen_3', cursorSeq: 0,
  });

  // Now the stale gen_2 poll and stale gen_2 write-ack arrive late!
  slowPoll.resolve({
    datasetId: 'ds_race',
    epoch: 1,
    generationId: 'gen_2',
    committedSeq: 88,
    changes: [{
      ownerId: 'o1', seq: 88, targetKind: 'event', targetId: 'e_old',
      revision: null, operation: 'event_added', tombstoneKeyHash: null, recordedAt: '2026-12-26T00:00:00.000Z',
    }],
  });
  slowWrite.resolve({
    ok: true,
    datasetId: 'ds_race',
    epoch: 1,
    generationId: 'gen_2',
    committedSeq: 89,
    results: [{ sourceEventId: 'message:m_race_1', status: 'inserted', seq: 89 }],
  });

  const [stalePollRes, staleWriteRes] = await Promise.all([inflightPoll, inflightWrite]);
  assert.equal(stalePollRes.received, 0);
  assert.equal(staleWriteRes.acked, 0);
  assert.equal(remoteSeen.length, 0, 'stale poll changes must not fire onRemoteChange');
  assert.deepEqual(store.outbox.getLineageState(), {
    datasetId: 'ds_race', epoch: 1, generationId: 'gen_3', cursorSeq: 0,
  }, 'new generation cursor and lineage must stay untouched at 0');
});

test('P0-7: Upgraded v21->v22 cursor with empty lineage detects committedSeq < cursorSeq regression and resets cleanly', async (t) => {
  const dir = makeTmpDir('kith-p0-upgrade-regress-');
  const dbPath = path.join(dir, 'kith.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Simulate a v21 database with persisted cursorSeq=414 and no lineage columns yet.
  const raw = new DatabaseSync(dbPath);
  assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }, 21), 21);
  raw.prepare("INSERT INTO memory_sync_state (key, value) VALUES ('changes_seq', '414')").run();
  raw.close();

  const store = createSqliteStorage(dbPath, dir);
  t.after(() => store.close());
  assert.deepEqual(store.outbox.getLineageState(), { cursorSeq: 414 });

  const constraintsGate = Promise.withResolvers();
  const restoredConstraint = makeRemoteConstraint({
    constraintId: 'cst_restored_120',
    appliesTo: 'ws:csdn-ops',
    polarity: 'forbid',
    enforcement: 'forbid',
    summary: '恢复库禁止 CSDN 发布',
    seq: 120,
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/v1/sync/changes') {
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: 'ds_upgraded',
        epoch: 1,
        generationId: 'gen_restored_120',
        committedSeq: 120,
        changes: [],
      }));
      return;
    }
    if (url.pathname === '/v1/constraints/active') {
      await constraintsGate.promise;
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: 'ds_upgraded',
        epoch: 1,
        generationId: 'gen_restored_120',
        committedSeq: 120,
        constraints: [restoredConstraint],
      }));
      return;
    }
    if (url.pathname === '/mcp') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200);
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              items: [{
                targetKind: 'memory', id: 'm_pre_upgrade', revision: 1, kind: 'fact', text: 'pre-upgrade cached fact',
                basis: 'user_explicit', historicalOnly: false, sourceEventIds: [], artifactIds: [],
                occurredAt: '2026-12-26T00:00:00.000Z', source: 'primary',
              }],
              recentUnextractedEvents: [],
              suppressedStaleMemoryIds: [],
              committedSeq: 414,
              indexedThrough: 414,
              extractedThrough: 414,
              indexLagSeq: 0,
              tailScanned: false,
              engineStatus: 'ok',
              degraded: false,
            }),
          }],
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));

  let grantsCleared = 0;
  const genChanges = [];
  const wiring = createMemoryServiceWiring({
    getSettings: () => ({
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      baseUrl: `http://127.0.0.1:${srv.address().port}`,
    }),
    secrets: { get: () => 'tok_any' },
    outbox: store.outbox,
    artifacts: store.artifacts,
    localConstraints: store.localConstraints,
    onClearPermissionGrants: () => { grantsCleared += 1; },
    onGenerationChange: (lin) => { genChanges.push(lin); },
    startWorker: false,
  });
  t.after(() => wiring.dispose());

  // Seed pre-upgrade guard state at seq=414 (empty constraints, no lineage) and warm recall cache.
  wiring.constraintGuard.update([], 414);
  const warmRecall = await wiring.recallBridge.recallForChatTurn({
    scopeId: 'main', sessionId: 'acp_pre_upgrade', query: 'fact', isWarmSession: true, isAcpEngine: true,
  });
  assert.ok(warmRecall?.includes('pre-upgrade cached fact'));
  assert.equal(wiring.recallBridge.getSessionStats('acp_pre_upgrade').injectedCount, 1);

  // Poll restored DB at committedSeq=120 (< cursorSeq=414) -> must detect sequence regression!
  const poll = await wiring.syncWorker.pollChangesOnce();
  assert.equal(poll.generationChanged, true);
  assert.equal(poll.cursorSeq, 0);
  assert.equal(poll.committedSeq, 120);
  assert.deepEqual(store.outbox.getLineageState(), {
    datasetId: 'ds_upgraded',
    epoch: 1,
    generationId: 'gen_restored_120',
    cursorSeq: 0,
  });
  assert.equal(genChanges.length, 1);
  assert.equal(genChanges[0].generationId, 'gen_restored_120');
  assert.equal(grantsCleared, 1);
  assert.equal(wiring.recallBridge.getSessionStats('acp_pre_upgrade').injectedCount, 0);
  assert.equal(wiring.constraintGuard.isResyncing(), true);
  assert.equal(
    wiring.constraintGuard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' }),
    null,
  );

  // Release diagnostic snapshot refresh (seq=120 < old 414) -> updates metadata without affecting execution verdicts!
  constraintsGate.resolve();
  await until(() => !wiring.constraintGuard.isResyncing(), 1500);
  assert.equal(wiring.constraintGuard.getCommittedSeq(), 120);
  assert.equal(wiring.constraintGuard.list().length, 1);
  assert.equal(
    wiring.constraintGuard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' }),
    null,
  );

  // Also verify minimal mock outbox without lineage fields (check.mjs restore shape: cursor=3, committedSeq=2).
  let bareSeq = 3;
  const bareChanges = [];
  const bareWorker = new MemorySyncWorker({
    sourceId: 'kith_local',
    outbox: { getCursor: () => bareSeq, setCursor: (v) => { bareSeq = v; } },
    artifacts: { readArtifactBinary: () => null },
    client: {
      listChanges: async () => ({ committedSeq: 2, changes: [] }),
    },
    onGenerationChange: (lin) => { bareChanges.push(lin); },
  });
  const barePoll = await bareWorker.pollChangesOnce();
  assert.equal(barePoll.generationChanged, true);
  assert.equal(barePoll.cursorSeq, 0);
  assert.equal(bareSeq, 0);
  assert.equal(bareChanges.length, 1);
});
