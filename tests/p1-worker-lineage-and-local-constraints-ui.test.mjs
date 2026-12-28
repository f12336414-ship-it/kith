import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createLocalConstraintRoutes } from '../dist/adapters/channels/web-routes-local-constraints.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { sanitizeSyncEventForWire } from '../dist/adapters/memory/memory-lineage-http.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { DEFAULT_APPROVALS } from '../dist/contracts/permissions.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { LocalConstraintStore } from '../dist/runtime/memory/local-constraint-store.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { MemoryDelegationManager } from '../dist/runtime/memory/memory-delegation-manager.js';
import { PermissionReview } from '../dist/runtime/permissions/permission-review.js';
import { PermissionSession } from '../dist/runtime/permissions/permission-session.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { executeWorkerTask } from '../dist/runtime/tasks/task-executors.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { until } from './wait-for.mjs';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');

function makeTmpDir(prefix = 'kith-p1-b3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const permOptions = ['allow_once', 'reject_once'].map((kind) => ({ kind, name: kind, optionId: kind }));
const toolReq = (toolName, rawInput = {}) => ({ toolName, rawInput, title: toolName, kind: 'other', options: permOptions });

function rawHttpRequest({ port, method, path: reqPath, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('P1 #9: SQLite v24 migration persists sanitized Worker execution lineage across reopen, retries, receipt outbox, and backfill reconstruction', async (t) => {
  const dir = makeTmpDir('kith-p1-9-');
  const dbPath = path.join(dir, 'kith.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Verify v23 -> v24 migration cleanly adds execution_lineage_json.
  const raw = new DatabaseSync(dbPath);
  assert.equal(runSqliteMigrations(raw, { projectSlug: (s) => s.toLowerCase() }, 23), 23);
  const colsBefore = raw.prepare('PRAGMA table_info(tasks);').all().map((c) => String(c.name));
  assert.equal(colsBefore.includes('execution_lineage_json'), false);
  raw.close();

  const store = createSqliteStorage(dbPath, dir);
  assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
  assert.ok(LATEST_SCHEMA_VERSION >= 24);

  // 2. Fake delegation backend returning distinct Supervisor root vs Worker fork invocations + secret tokens.
  let forkSeq = 0;
  const delegationClient = {
    openContext: async () => ({
      context: { contextId: 'ctx_sup_root', rootSessionId: 'rsess_shared_1', mode: 'root', compartment: 'main' },
      invocation: { invocationId: 'inv_sup_root', contextId: 'ctx_sup_root', rootSessionId: 'rsess_shared_1', mode: 'root', captureRole: 'owner' },
      grant: {
        grantId: 'grt_sup_root', token: 'kms_g_secret_root_token_DO_NOT_PERSIST', mode: 'root',
        datasetId: 'ds_1', epoch: 1, generationId: 'gen_1', rootSessionId: 'rsess_shared_1',
        contextId: 'ctx_sup_root', invocationId: 'inv_sup_root', parentGrantId: null, role: 'supervisor-reader',
        allowedScopes: ['*'], allowedSensitivities: ['public', 'private'], allowedTools: ['memory_recall', 'memory_record_event'],
        canWrite: true, canDelegate: true, maxDepth: 2, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        audience: 'kith-memory-service',
      },
    }),
    attachContext: async () => ({
      context: { contextId: 'ctx_sup_root', rootSessionId: 'rsess_shared_1', mode: 'root', compartment: 'main' },
      invocation: { invocationId: 'inv_sup_attach', contextId: 'ctx_sup_root', rootSessionId: 'rsess_shared_1', parentInvocationId: 'inv_sup_root', mode: 'attached', captureRole: 'delegate' },
      grant: {
        grantId: 'grt_sup_attach', token: 'kms_g_secret_attach_token', mode: 'attached',
        datasetId: 'ds_1', epoch: 1, generationId: 'gen_1', rootSessionId: 'rsess_shared_1',
        contextId: 'ctx_sup_root', invocationId: 'inv_sup_attach', parentGrantId: 'grt_sup_root', role: 'supervisor-reader',
        allowedScopes: ['*'], allowedSensitivities: ['public', 'private'], allowedTools: ['memory_recall'],
        canWrite: false, canDelegate: true, maxDepth: 1, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        audience: 'kith-memory-service',
      },
    }),
    forkContext: async (req) => {
      forkSeq += 1;
      return {
        context: {
          contextId: `ctx_worker_${forkSeq}`, rootSessionId: 'rsess_shared_1',
          parentContextId: req.parentContextId ?? 'ctx_sup_root', mode: 'delegated', compartment: 'ws:alpha',
        },
        invocation: {
          invocationId: `inv_worker_${forkSeq}`, contextId: `ctx_worker_${forkSeq}`, rootSessionId: 'rsess_shared_1',
          parentInvocationId: req.parentInvocationId ?? 'inv_sup_root', mode: 'delegated', captureRole: 'delegate',
        },
        grant: {
          grantId: `grt_worker_${forkSeq}`, token: `kms_g_secret_worker_${forkSeq}_NEVER_STORE`, mode: 'delegated',
          datasetId: 'ds_1', epoch: 1, generationId: 'gen_1', rootSessionId: 'rsess_shared_1',
          contextId: `ctx_worker_${forkSeq}`, invocationId: `inv_worker_${forkSeq}`, parentGrantId: req.parentGrantId ?? 'grt_sup_root',
          role: 'work-scoped-reader', allowedScopes: ['ws:alpha'], allowedSensitivities: ['public', 'private'],
          allowedTools: ['memory_recall', 'memory_record_event'], canWrite: true, canDelegate: false, maxDepth: 0,
          expiresAt: new Date(Date.now() + 1800_000).toISOString(), audience: 'kith-memory-service',
        },
      };
    },
    revokeGrant: async (grantId) => ({ ok: true, grantId, revokedAt: new Date().toISOString() }),
  };

  const delegationManager = new MemoryDelegationManager({
    client: delegationClient,
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, baseUrl: 'http://127.0.0.1:3195' }),
  });
  const chatLease = await delegationManager.openForChatSession({ scopeId: 'main', agentLabel: 'supervisor-chat' });
  assert.equal(chatLease.active, true);
  assert.equal(chatLease.lineage?.invocationId, 'inv_sup_root');

  const bus = new EventBus();
  const tasks = new TaskStoreService(store.tasks, bus);
  const { task } = tasks.dispatchTask(
    { kind: 'agent-job', project: 'alpha', title: 'worker lineage check', payload: { objective: 'run step' } },
    undefined,
    { origin: 'user_chat', originMessageId: 'msg_sup_1', memoryLineage: chatLease.lineage },
  );
  assert.equal(store.tasks.claim(task), true);

  const workerServices = {
    workspaceDir: dir,
    billing: { record: () => {} },
    maintenance: store.maintenance,
    taskRepo: store.tasks,
    eventBus: bus,
    engine: {
      name: 'fake-worker',
      createSession: async () => ({
        sessionId: 'sess_w1',
        prompt: async () => ({ text: 'worker done', stopReason: 'end_turn', toolCalls: 0, durationMs: 5 }),
        cancel: async () => {},
        close: async () => {},
      }),
      dispose: async () => {},
    },
    capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', command: 'noop', args: [], env: [] }) },
    externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
    skills: { readSkill: () => null },
    memory: { readCore: () => '', listLessons: () => [] },
    memoryDelegation: delegationManager,
    gate: { requestPermission: async () => ({ outcome: 'selected', optionId: 'allow_once' }), extendBudget: async () => false },
  };

  // Attempt 1 executes -> persists inv_worker_1.
  const outcome1 = await executeWorkerTask(
    workerServices,
    { task, servers: [], resourceKeys: [], traceEvents: [], controller: new AbortController(), onLocksReleased: () => {} },
    { objective: 'attempt 1', project: 'alpha' },
  );
  assert.equal(outcome1.ok, true);
  assert.equal(store.tasks.getById(task.id)?.executionLineage?.invocationId, 'inv_worker_1');

  // Attempt 2 (retry) executes -> updates persisted executionLineage to inv_worker_2 while keeping originator parentInvocationId = inv_sup_root!
  const outcome2 = await executeWorkerTask(
    workerServices,
    { task, servers: [], resourceKeys: [], traceEvents: [], controller: new AbortController(), onLocksReleased: () => {} },
    { objective: 'attempt 2 retry', project: 'alpha' },
  );
  assert.equal(outcome2.ok, true);

  // Explicit sanitization defense check: even if someone passes grantId/token into updateExecutionLineage, DB never stores them.
  store.tasks.updateExecutionLineage(task.id, {
    ...store.tasks.getById(task.id).executionLineage,
    grantId: 'grt_secret_leak',
    token: 'kms_g_secret_leak',
  });

  // 3. Close and reopen SQLite to prove survival across process restart!
  await delegationManager.dispose();
  store.close();

  const rawInspect = new DatabaseSync(dbPath, { readOnly: true });
  const rawExecJson = rawInspect.prepare('SELECT execution_lineage_json FROM tasks WHERE id = ?').get(task.id)?.execution_lineage_json;
  rawInspect.close();
  assert.ok(typeof rawExecJson === 'string' && rawExecJson.length > 0);
  assert.equal(rawExecJson.includes('kms_g_'), false, 'raw grant tokens must NEVER be persisted');
  assert.equal(rawExecJson.includes('grantId'), false, 'grantId must NEVER be persisted');
  assert.deepEqual(JSON.parse(rawExecJson), {
    rootSessionId: 'rsess_shared_1',
    contextId: 'ctx_worker_2',
    invocationId: 'inv_worker_2',
    parentContextId: 'ctx_sup_root',
    parentInvocationId: 'inv_sup_root',
    captureRole: 'delegate',
  });

  const reopened = createSqliteStorage(dbPath, dir);
  t.after(() => reopened.close());

  const reloadedTask = reopened.tasks.getById(task.id);
  assert.deepEqual(reloadedTask?.executionLineage, {
    rootSessionId: 'rsess_shared_1',
    contextId: 'ctx_worker_2',
    invocationId: 'inv_worker_2',
    parentContextId: 'ctx_sup_root',
    parentInvocationId: 'inv_sup_root',
    captureRole: 'delegate',
  });

  // 4. Finish task on reopened store -> receipt outbox event carries Worker's actual invocationId & captureRole='delegate' distinct from Supervisor!
  reopened.tasks.finish({
    taskId: task.id, scopeId: 'ws:alpha', status: 'done',
    summary: 'Completed step cleanly', finishedAt: new Date().toISOString(),
  }, 'Completed step cleanly');

  const outboxItems = reopened.outbox.claimPending(10);
  const createdEvt = outboxItems.find((i) => i.sourceEventId === `task:${task.id}:created`);
  const receiptEvt = outboxItems.find((i) => i.sourceEventId === `task:${task.id}:receipt`);
  assert.ok(createdEvt && receiptEvt);

  // task.created retains originator (Supervisor) lineage.
  assert.equal(createdEvt.payload.context?.invocationId, 'inv_sup_root');
  assert.equal(createdEvt.payload.context?.captureRole, 'owner');

  // task.receipt carries Worker execution lineage AND preserves Supervisor originator lineage!
  assert.equal(receiptEvt.payload.context?.rootSessionId, 'rsess_shared_1');
  assert.equal(receiptEvt.payload.context?.contextId, 'ctx_worker_2');
  assert.equal(receiptEvt.payload.context?.invocationId, 'inv_worker_2');
  assert.notEqual(receiptEvt.payload.context?.invocationId, 'inv_sup_root');
  assert.equal(receiptEvt.payload.context?.parentContextId, 'ctx_sup_root');
  assert.equal(receiptEvt.payload.context?.parentInvocationId, 'inv_sup_root');
  assert.equal(receiptEvt.payload.context?.captureRole, 'delegate');
  assert.equal(receiptEvt.payload.metadata?.originatorInvocationId, 'inv_sup_root');
  assert.equal(receiptEvt.payload.metadata?.originatorContextId, 'ctx_sup_root');
  assert.equal(receiptEvt.payload.metadata?.executorInvocationId, 'inv_worker_2');
  assert.equal(receiptEvt.payload.metadata?.originatorCaptureRole, 'owner');

  // Wire sanitizer preserves parent lineage and strips secrets.
  const wire = sanitizeSyncEventForWire({
    ...receiptEvt.payload,
    context: { ...receiptEvt.payload.context, grantId: 'grt_no', token: 'kms_g_no' },
  });
  assert.equal(wire.context?.invocationId, 'inv_worker_2');
  assert.equal(wire.context?.parentInvocationId, 'inv_sup_root');
  assert.equal('grantId' in (wire.context ?? {}), false);
  assert.equal('token' in (wire.context ?? {}), false);

  // Ack & reconstruct (P1 #8 catch-up path) also preserves Worker execution lineage!
  reopened.outbox.markAcked([receiptEvt.id]);
  const requeued = reopened.outbox.requeueBackfillEvents([receiptEvt.sourceEventId]);
  assert.deepEqual(requeued.requeued, [receiptEvt.sourceEventId]);
  const rebuilt = reopened.outbox.claimBySourceIds([receiptEvt.sourceEventId])[0];
  assert.equal(rebuilt.payload.context?.invocationId, 'inv_worker_2');
  assert.equal(rebuilt.payload.context?.parentInvocationId, 'inv_sup_root');
  assert.equal(rebuilt.payload.context?.captureRole, 'delegate');
  assert.equal(rebuilt.payload.metadata?.originatorInvocationId, 'inv_sup_root');
});

test('P1 #10: Authenticated Local Constraints Web API enforces loopback/Origin/auth, revokes with audit + ticket invalidation, stays unreachable via MCP, and wires Web UI', async (t) => {
  const dir = makeTmpDir('kith-p1-10-');
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  const tasks = new TaskStoreService(store.tasks, bus);
  const sessions = new WebSessions(dir, path.join(dir, 'web-state'));

  let clearGrantsCalls = 0;
  let permSession;
  let gate;
  let defaultGate;
  const localConstraints = new LocalConstraintStore(store.localConstraints, {
    listKnownWorkstreams: () => store.workstreams.list(),
    onTightened: () => {
      gate?.clearGrants();
      permSession?.clear();
    },
  });
  const guard = new MemoryConstraintGuard({ localConstraints });
  const review = new PermissionReview(store, dir);

  const allowAllPolicy = { ...DEFAULT_APPROVALS, allowAll: true };
  gate = new TaskApprovalGate(
    store.tasks, store.approvals, new ResourceLockManager(store.locks),
    { notify: async () => {} }, bus, dir, undefined,
    {
      getPolicy: () => allowAllPolicy,
      journal: store.journal,
      checkMemoryConstraint: (i) => guard.checkAction(i),
    },
  );
  permSession = new PermissionSession({
    getPolicy: () => DEFAULT_APPROVALS,
    checkMemoryConstraint: (i) => guard.checkAction(i),
  });

  const webChannel = new WebChannel(
    WEB_DIR,
    [
      createLocalConstraintRoutes({
        localConstraints,
        journal: store.journal,
        clearPermissionGrants: () => {
          clearGrantsCalls += 1;
          gate.clearGrants();
          defaultGate?.clearGrants();
          permSession.clear();
        },
      }),
    ],
    bus,
    { port: 0, sessions },
  );
  await webChannel.start();
  const port = webChannel.getPort();
  const apiToken = webChannel.getAuthToken();

  // Also spin up real KithMcpServer to prove MCP has zero access to local constraint revocation.
  const specs = createInternalToolSpecs({
    memorySearch: async () => ({ memories: [], lessons: [] }),
    memorySave: async () => ({ ok: true, detail: '' }),
    dispatchTask: async () => { throw new Error('unused'); },
    inspectTask: async () => null,
    cancelTask: async () => ({ cancelled: false, task: null, cleanupPending: false }),
  });
  const mcpServer = new KithMcpServer(specs);
  await mcpServer.start();

  t.after(async () => {
    gate.dispose();
    await mcpServer.stop();
    await webChannel.stop();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Seed two local constraints from verified human chat turn.
  const added = localConstraints.captureFromVerifiedUserTurn('以后 CSDN 不要自动发布；严禁在 X 发帖', { scopeId: 'main' });
  assert.equal(added.length, 2);
  const csdnConstraint = added.find((c) => c.scopeKey === 'csdn');
  const xConstraint = added.find((c) => c.scopeKey === 'x');
  assert.ok(csdnConstraint && xConstraint);

  // 2. Verify security controls: unauthenticated, bad Host, cross-origin, and missing Origin on cookie POST are all rejected.
  const unauthGet = await rawHttpRequest({ port, method: 'GET', path: '/api/memory/local-constraints', headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(unauthGet.status, 401);

  const unauthPost = await rawHttpRequest({
    port, method: 'POST', path: `/api/memory/local-constraints/${csdnConstraint.id}/revoke`,
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'unauthorized' }),
  });
  assert.equal(unauthPost.status, 401);

  const badHost = await rawHttpRequest({
    port, method: 'GET', path: '/api/memory/local-constraints',
    headers: { Host: 'evil.example.com', Authorization: `Bearer ${apiToken}` },
  });
  assert.equal(badHost.status, 403);

  const badOrigin = await rawHttpRequest({
    port, method: 'POST', path: `/api/memory/local-constraints/${csdnConstraint.id}/revoke`,
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${apiToken}`,
      Origin: 'http://evil.example.com',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reason: 'csrf' }),
  });
  assert.equal(badOrigin.status, 403);

  // Obtain a real browser session cookie via /api/session/pair.
  const pairCode = sessions.issue();
  const pairRes = await rawHttpRequest({
    port, method: 'POST', path: '/api/session/pair',
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: `http://127.0.0.1:${port}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ code: pairCode }),
  });
  assert.equal(pairRes.status, 200);
  const setCookie = Array.isArray(pairRes.headers['set-cookie']) ? pairRes.headers['set-cookie'][0] : String(pairRes.headers['set-cookie'] ?? '');
  const cookieHeader = setCookie.split(';', 1)[0];
  assert.ok(cookieHeader.startsWith('kith_session='));

  // Cookie-authenticated POST without Origin header MUST fail with 403 (CSRF protection).
  const noOriginPost = await rawHttpRequest({
    port, method: 'POST', path: `/api/memory/local-constraints/${csdnConstraint.id}/revoke`,
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: 'missing origin' }),
  });
  assert.equal(noOriginPost.status, 403);

  // Verify MCP server exposes ZERO local-constraint revoke tools and rejects the HTTP route.
  assert.equal(specs.some((s) => /local.?constraint|revoke.?constraint/i.test(s.name)), false);
  const mcpChatCfg = mcpServer.getMcpServerConfig('chat');
  const mcpUrl = new URL(mcpChatCfg.url);
  const mcpProbe = await rawHttpRequest({
    port: Number(mcpUrl.port),
    method: 'POST',
    path: `/api/memory/local-constraints/${csdnConstraint.id}/revoke`,
    headers: { Host: `127.0.0.1:${mcpUrl.port}`, Authorization: mcpChatCfg.headers[0].value },
  });
  assert.equal(mcpProbe.status, 404);

  // 3. Authenticated GET /api/memory/local-constraints lists both active constraints with required fields.
  const listRes = await rawHttpRequest({
    port, method: 'GET', path: '/api/memory/local-constraints',
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookieHeader },
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.constraints.length, 2);
  const listedCsdn = listRes.json.constraints.find((c) => c.id === csdnConstraint.id);
  assert.equal(listedCsdn.scopeKey, 'csdn');
  assert.equal(listedCsdn.actionKey, 'publish');
  assert.equal(listedCsdn.effect, 'ask');
  assert.ok(listedCsdn.sourceText.includes('CSDN'));
  assert.ok(listedCsdn.createdAt);
  assert.equal(listedCsdn.revokedAt, undefined);

  // Unknown ID -> 404.
  const unknownRes = await rawHttpRequest({
    port, method: 'POST', path: '/api/memory/local-constraints/lec_does_not_exist/revoke',
    headers: {
      Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: cookieHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reason: 'not found' }),
  });
  assert.equal(unknownRes.status, 404);

  // 4. Seed BOTH a reusable PermissionSession task grant AND a TaskApprovalGate provider ticket (on a default-policy gate) to prove revoke clears BOTH!
  defaultGate = new TaskApprovalGate(
    store.tasks, store.approvals, new ResourceLockManager(store.locks),
    { notify: async () => {} }, bus, dir, undefined,
    {
      getPolicy: () => DEFAULT_APPROVALS,
      journal: store.journal,
      checkMemoryConstraint: (i) => guard.checkAction(i),
    },
  );
  t.after(() => defaultGate.dispose());
  const mainTask = tasks.dispatchTask({ kind: 'agent-job', scopeId: 'main', title: 'main-juejin', payload: {} }).task;
  store.tasks.claim(mainTask);
  const activeMain = { task: mainTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} };
  defaultGate.bindActiveTaskLookup((id) => (id === mainTask.id ? activeMain : undefined));
  const juejinReq = toolReq('kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'publish', content: 'hi' });
  const vBefore = permSession.evaluate(mainTask, juejinReq, { workspaceDir: dir });
  assert.equal(vBefore.decision, 'ask');
  permSession.grantCallback(mainTask, vBefore, () => true)('task');
  assert.equal(permSession.evaluate(mainTask, juejinReq, { workspaceDir: dir }).decision, 'allow');

  // Issue a real provider approval ticket on defaultGate (approving once in provider phase issues ticket for execute phase).
  const providerWait = defaultGate.requestPermission(mainTask, [], juejinReq, [], () => {});
  await until(() => defaultGate.listPending().length === 1);
  defaultGate.resolve(defaultGate.listPending()[0].id, 'approved', undefined, 'once');
  assert.equal((await providerWait).optionId, 'allow_once');

  // Verify CSDN publish is currently blocked ('ask') by local constraint even under allowAll.
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' })?.decision, 'ask');

  // 5. Authenticated POST /api/memory/local-constraints/:id/revoke succeeds, audits, clears grants/tickets, and unblocks CSDN publish!
  const revokeRes = await rawHttpRequest({
    port, method: 'POST', path: `/api/memory/local-constraints/${csdnConstraint.id}/revoke`,
    headers: {
      Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: cookieHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ reason: '误识别撤销测试' }),
  });
  assert.equal(revokeRes.status, 200);
  assert.equal(revokeRes.json.ok, true);
  assert.equal(revokeRes.json.constraint.id, csdnConstraint.id);
  assert.ok(typeof revokeRes.json.constraint.revokedAt === 'string');
  assert.equal(clearGrantsCalls, 1);

  // Cached task grant in PermissionSession was immediately invalidated!
  assert.equal(permSession.evaluate(mainTask, juejinReq, { workspaceDir: dir }).decision, 'ask');
  // And the issued provider approval ticket on defaultGate was also invalidated -> authorizeToolCall must re-prompt!
  const execAuth = defaultGate.authorizeToolCall(mainTask.id, 'kith_action_reserve', juejinReq.rawInput);
  await until(() => defaultGate.listPending().length === 1);
  defaultGate.resolve(defaultGate.listPending()[0].id, 'denied', 'old ticket invalidated');
  assert.equal((await execAuth).approved, false);

  // CSDN publish constraint is lifted; X hard-forbid stays intact!
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' }), null);
  assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:x-ops', platform: 'x' })?.decision, 'deny');

  // Second revoke on already-revoked constraint returns 409.
  const secondRevoke = await rawHttpRequest({
    port, method: 'POST', path: `/api/memory/local-constraints/${csdnConstraint.id}/revoke`,
    headers: {
      Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: cookieHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  assert.equal(secondRevoke.status, 409);

  // Active list now has only X; ?includeRevoked=1 returns both with CSDN revokedAt populated.
  const activeAfter = await rawHttpRequest({
    port, method: 'GET', path: '/api/memory/local-constraints',
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookieHeader },
  });
  assert.deepEqual(activeAfter.json.constraints.map((c) => c.id), [xConstraint.id]);

  const allAfter = await rawHttpRequest({
    port, method: 'GET', path: '/api/memory/local-constraints?includeRevoked=1',
    headers: { Host: `127.0.0.1:${port}`, Cookie: cookieHeader },
  });
  assert.equal(allAfter.json.constraints.length, 2);
  assert.ok(allAfter.json.constraints.find((c) => c.id === csdnConstraint.id)?.revokedAt);

  // PermissionJournal recorded structured audit entry AND PermissionReview.preview() remains healthy.
  const auditEntries = store.journal.recent(10);
  const revokeAudit = auditEntries.find((e) => e.outcome === 'local_constraint_revoked');
  assert.ok(revokeAudit);
  assert.equal(revokeAudit.actor, 'human_web');
  assert.equal(revokeAudit.constraintId, csdnConstraint.id);
  assert.equal(revokeAudit.scopeKey, 'csdn');
  assert.equal(revokeAudit.actionKey, 'publish');
  assert.ok(revokeAudit.sourceText?.includes('CSDN'));
  assert.equal(revokeAudit.reason, '误识别撤销测试');
  const preview = review.preview(DEFAULT_APPROVALS, { scopeId: 'main' }, DEFAULT_APPROVALS);
  assert.ok(preview && typeof preview.total.reviewed === 'number');

  // 6. The memory library links to the single permissions editor; it cannot revoke itself.
  const indexHtml = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const memoryViewJs = fs.readFileSync(path.join(WEB_DIR, 'memory-view.js'), 'utf8');
  const memoryLibraryJs = fs.readFileSync(path.join(WEB_DIR, 'memory-library.js'), 'utf8');
  const restrictionsJs = fs.readFileSync(path.join(WEB_DIR, 'permission-restrictions.js'), 'utf8');
  assert.ok(indexHtml.includes('id="mem-open-restrictions"') && memoryViewJs.includes('openRestrictions'));
  assert.ok(!memoryLibraryJs.includes('/api/memory/local-constraints/'));
  assert.ok(restrictionsJs.includes('data-lift') && restrictionsJs.includes('/api/memory/local-constraints') && restrictionsJs.includes('/revoke'));
});

test('CLI symlink guard: scripts/check-architecture.mjs executes cleanly when invoked through a symlink', (t) => {
  const dir = makeTmpDir('kith-cli-symlink-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const linkPath = path.join(dir, 'check-arch-link.mjs');
  fs.symlinkSync(path.join(ROOT_DIR, 'scripts', 'check-architecture.mjs'), linkPath);
  const stdout = execFileSync(process.execPath, [linkPath], { cwd: ROOT_DIR, encoding: 'utf8' });
  assert.match(stdout, /Architecture check passed/);
});
