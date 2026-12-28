import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MemoryDelegationClient } from '../dist/adapters/memory/memory-delegation-client.js';
import { MemoryHttpClient, MemoryHttpError } from '../dist/adapters/memory/memory-http-client.js';
import { resolveMemoryMcpEndpoint } from '../dist/adapters/memory/memory-http-telemetry.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { redactSecrets } from '../dist/kernel/dlp.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { MemoryDelegationManager } from '../dist/runtime/memory/memory-delegation-manager.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { attachTaskMemoryDelegation } from '../dist/runtime/tasks/task-resources.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { createMemoryServiceWiring } from '../dist/wiring/memory-wiring.js';
import {
  formatReconciliationWarning,
  readMemoryReconciliationState,
} from '../scripts/stack-doctor.mjs';

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startUnifiedGrantServer(t) {
  const grantsById = new Map();
  const grantsByToken = new Map();
  const requests = [];
  let seq = 0;

  function revokeTree(grantId) {
    const queue = [grantId];
    while (queue.length > 0) {
      const id = queue.shift();
      const g = grantsById.get(id);
      if (!g || g.revoked) continue;
      g.revoked = true;
      for (const child of grantsById.values()) {
        if (child.parentGrantId === id && !child.revoked) queue.push(child.grantId);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : {};
    const url = req.url || '/';
    const auth = req.headers.authorization || '';
    requests.push({ method: req.method, url, auth, body });
    res.setHeader('Content-Type', 'application/json');

    if (url === '/v1/contexts/open') {
      seq += 1;
      const grantId = `g_root_${seq}`;
      const token = `kms_g_root_${seq}_secret`;
      const grant = {
        grantId, token, revoked: false, mode: 'root', datasetId: 'ds_u', epoch: 1, generationId: 'gen_1',
        rootSessionId: `rs_${seq}`, contextId: `ctx_root_${seq}`, invocationId: `inv_root_${seq}`,
        parentGrantId: null, role: 'owner',
        allowedScopes: body.scopes ?? ['*'], allowedSensitivities: body.sensitivities ?? ['public', 'private'],
        allowedTools: body.tools ?? ['memory_recall', 'memory_timeline', 'memory_source', 'memory_reflect', 'memory_record_event'],
        canWrite: Boolean(body.canWrite), canDelegate: Boolean(body.canDelegate),
        maxDepth: body.maxDepth ?? 2,
        expiresAt: new Date(Date.now() + (body.ttlSec ?? 3600) * 1000).toISOString(),
        audience: 'kith-memory-service',
      };
      grantsById.set(grantId, grant);
      grantsByToken.set(token, grant);
      res.writeHead(201);
      res.end(JSON.stringify({
        context: { contextId: grant.contextId, rootSessionId: grant.rootSessionId, compartment: body.compartment || 'main' },
        invocation: { invocationId: grant.invocationId, contextId: grant.contextId, rootSessionId: grant.rootSessionId, mode: 'root', captureRole: 'owner' },
        grant,
      }));
      return;
    }

    if (url === '/v1/contexts/attach') {
      const parent = grantsById.get(body.parentGrantId);
      if (!parent || parent.revoked) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: 'Parent grant revoked or missing', code: 'GRANT_REVOKED' }));
        return;
      }
      seq += 1;
      const grantId = `g_att_${seq}`;
      const token = `kms_g_att_${seq}_secret`;
      const grant = {
        grantId, token, revoked: false, mode: 'attached', datasetId: 'ds_u', epoch: 1, generationId: 'gen_1',
        rootSessionId: parent.rootSessionId, contextId: parent.contextId, invocationId: `inv_att_${seq}`,
        parentGrantId: parent.grantId, role: 'attached',
        allowedScopes: body.scopes ?? parent.allowedScopes,
        allowedSensitivities: body.sensitivities ?? parent.allowedSensitivities,
        allowedTools: body.tools ?? parent.allowedTools,
        canWrite: Boolean(body.canWrite), canDelegate: Boolean(body.canDelegate),
        maxDepth: body.maxDepth ?? 0, expiresAt: parent.expiresAt, audience: 'kith-memory-service',
      };
      grantsById.set(grantId, grant);
      grantsByToken.set(token, grant);
      res.writeHead(201);
      res.end(JSON.stringify({
        context: { contextId: parent.contextId, rootSessionId: parent.rootSessionId },
        invocation: { invocationId: grant.invocationId, contextId: parent.contextId, parentInvocationId: body.parentInvocationId ?? parent.invocationId, mode: 'attached', captureRole: 'attached' },
        grant,
      }));
      return;
    }

    if (url === '/v1/contexts/fork') {
      const parent = grantsById.get(body.parentGrantId);
      if (!parent || parent.revoked) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: 'Parent grant revoked or missing', code: 'GRANT_REVOKED' }));
        return;
      }
      if (!parent.canDelegate || parent.maxDepth <= 0) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: 'Parent cannot delegate', code: 'GRANT_ESCALATION_DENIED' }));
        return;
      }
      seq += 1;
      const grantId = `g_fork_${seq}`;
      const token = `kms_g_fork_${seq}_secret`;
      const grant = {
        grantId, token, revoked: false, mode: 'delegated', datasetId: 'ds_u', epoch: 1, generationId: 'gen_1',
        rootSessionId: parent.rootSessionId, contextId: `ctx_fork_${seq}`, invocationId: `inv_fork_${seq}`,
        parentGrantId: parent.grantId, role: 'delegate',
        allowedScopes: body.scopes ?? [], allowedSensitivities: body.sensitivities ?? ['public', 'private'],
        allowedTools: body.tools ?? [],
        canWrite: Boolean(body.canWrite), canDelegate: Boolean(body.canDelegate),
        maxDepth: body.maxDepth ?? 0,
        expiresAt: new Date(Date.now() + (body.ttlSec ?? 1800) * 1000).toISOString(),
        audience: 'kith-memory-service',
      };
      grantsById.set(grantId, grant);
      grantsByToken.set(token, grant);
      res.writeHead(201);
      res.end(JSON.stringify({
        context: { contextId: grant.contextId, rootSessionId: parent.rootSessionId, parentContextId: parent.contextId, compartment: body.compartment ?? null },
        invocation: { invocationId: grant.invocationId, contextId: grant.contextId, parentInvocationId: body.parentInvocationId ?? parent.invocationId, mode: 'delegated', captureRole: 'delegate' },
        grant,
      }));
      return;
    }

    if (url === '/v1/grants/revoke') {
      revokeTree(body.grantId);
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, grantId: body.grantId, revokedAt: new Date().toISOString() }));
      return;
    }

    if (url === '/mcp' || url === '/mcp/memory/delegated') {
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const grant = grantsByToken.get(bearer);
      if (!grant) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Unknown or static token rejected on delegated endpoint', code: 'GRANT_UNKNOWN' }));
        return;
      }
      if (grant.revoked) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Grant revoked', code: 'GRANT_REVOKED' }));
        return;
      }
      const toolName = body?.params?.name;
      let payload = { items: [], committedSeq: 1 };
      if (toolName === 'memory_recall') {
        payload = {
          items: [{
            targetKind: 'memory', id: 'm_u1', revision: 1, kind: 'fact',
            text: `recalled via ${grant.grantId}`, basis: 'user_explicit',
            historicalOnly: false, sourceEventIds: [], artifactIds: [],
            occurredAt: '2026-12-27T00:00:00.000Z', source: 'primary',
          }],
          activeConstraints: [
            { targetKind: 'memory', id: 'c_unrelated', revision: 1, kind: 'constraint', text: '禁止在微博自动发帖', basis: 'user_explicit', historicalOnly: false, sourceEventIds: [], artifactIds: [], occurredAt: '2026-12-27T00:00:00.000Z', source: 'primary' },
            { targetKind: 'memory', id: 'c_related', revision: 1, kind: 'constraint', text: 'Alpha 部署前必须核验', basis: 'user_explicit', historicalOnly: false, sourceEventIds: [], artifactIds: [], occurredAt: '2026-12-27T00:00:00.000Z', source: 'primary' },
          ],
          recentUnextractedEvents: [],
          suppressedStaleMemoryIds: [],
          committedSeq: 1, indexedThrough: 1, extractedThrough: 1, indexLagSeq: 0,
          tailScanned: false, engineStatus: 'ok', degraded: false,
        };
      } else if (toolName === 'memory_timeline') {
        payload = { events: [{ eventId: 'ev_1', sourceId: 'kith_local', sourceEventId: 'm1', kind: 'chat.user', actor: 'user', body: 'hi', occurredAt: '2026-12-27T00:00:00.000Z', seq: 1 }], committedSeq: 1 };
      } else if (toolName === 'memory_source') {
        payload = { targetKind: 'memory', targetId: 'm_u1', content: 'full source' };
      } else if (toolName === 'memory_reflect') {
        payload = { summary: 'reflected', items: [], committedSeq: 1 };
      }
      res.writeHead(200);
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((r) => server.close(() => r())));
  return { baseUrl, requests, grantsById, revokeTree };
}

test('P0 #2: All three worker memory paths unify onto live MemoryGrant and immediately fail on server revoke with zero static fallback', async (t) => {
  const srv = await startUnifiedGrantServer(t);
  const ws = makeTmpDir(t, 'kith-p0-u2-');
  const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws, { sanitize: redactSecrets, projectSlug: (s) => s.toLowerCase() });
  t.after(() => storage.close());

  // Endpoint routing with and without mcpGatewayUrl.
  assert.deepEqual(
    resolveMemoryMcpEndpoint('http://127.0.0.1:3195', 'http://127.0.0.1:8788/mcp/kith/memory', { role: 'delegated', token: 'kms_g_x' }),
    { url: 'http://127.0.0.1:8788/mcp/memory/delegated', viaGateway: true },
  );
  assert.deepEqual(
    resolveMemoryMcpEndpoint('http://127.0.0.1:3195', undefined, { role: 'delegated', token: 'kms_g_x' }),
    { url: 'http://127.0.0.1:3195/mcp', viaGateway: false },
  );

  const secrets = {
    get: (k) => ({
      MEMORY_SYNC_TOKEN: 'STATIC_SYNC_TOK',
      MEMORY_SUPERVISOR_TOKEN: 'STATIC_SUP_TOK',
      MEMORY_WORK_ALPHA_TOKEN: 'STATIC_WORK_ALPHA_TOK',
      GW_KEY_KITH_MEM_SUPERVISOR: 'STATIC_GW_SUP_TOK',
    }[k]),
  };

  // Delegated role with empty token MUST fail with 401 and NEVER touch static credentials.
  const directHttp = new MemoryHttpClient({ baseUrl: srv.baseUrl, secrets });
  await assert.rejects(
    () => directHttp.recall({ query: 'test' }, { role: 'delegated', token: '' }),
    (err) => err instanceof MemoryHttpError && err.statusCode === 401 && err.code === 'MISSING_GRANT_TOKEN',
  );

  // Wire full memory service with mcpGatewayUrl pointing to the same mock server to test /mcp/memory/delegated routing.
  const wiring = createMemoryServiceWiring({
    getSettings: () => ({
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      baseUrl: srv.baseUrl,
      mcpGatewayUrl: `${srv.baseUrl}/mcp/kith/memory`,
      primaryTimeoutMs: 500,
      semanticTimeoutMs: 800,
    }),
    secrets,
    outbox: storage.outbox,
    artifacts: storage.artifacts,
    startWorker: false,
  });
  t.after(() => wiring.dispose());

  // Open Main chat session -> chat auto-recall uses active delegated chat grant!
  const chatLease = await wiring.delegationManager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  assert.equal(chatLease.active, true);
  const chatGrantAuth = wiring.delegationManager.getChatGrantAuth('main');
  assert.ok(chatGrantAuth && chatGrantAuth.role === 'delegated' && chatGrantAuth.token.startsWith('kms_g_att_'));

  const chatRecall = await wiring.recallBridge.recallForChatTurn({ scopeId: 'main', sessionId: 's_chat', query: 'Alpha' });
  assert.ok(chatRecall && chatRecall.includes('recalled via g_att_'));
  const chatMcpReq = [...srv.requests].reverse().find((r) => r.url === '/mcp/memory/delegated');
  assert.equal(chatMcpReq?.auth, `Bearer ${chatGrantAuth.token}`);

  // Create real TaskStore + InternalToolHandlers wired to delegationManager.
  const bus = new EventBus();
  const tasks = new TaskStoreService(storage.tasks, bus);
  const tools = createInternalToolHandlers({
    workspaceDir: ws,
    workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => false },
    memory: { search: () => ({ memories: [], lessons: [] }), writeCore: () => {}, appendInbox: () => {}, upsertLesson: () => { throw new Error('unused'); } },
    tasks,
    cancelTask: async () => ({ cancelled: false, task: null, cleanupPending: false }),
    sandbox: { name: 'noop', exec: async () => { throw new Error('unused'); } },
    skillLoader: { listSkills: () => [], readSkill: () => null },
    evolution: { applyL1Skill: async () => ({ ok: true }), validateAndRegisterL2Tool: async () => ({ ok: true }) },
    proactive: { scheduleWakeup: () => {} },
    loginPrompts: { request: async () => ({ ok: false }) },
    memoryServiceClient: wiring.client,
    memoryDelegation: wiring.delegationManager,
    resolveWorkId: (slug) => `work_${slug}`,
    getActiveTurnMemoryLineage: () => chatLease.lineage,
    isMemoryServiceEnabled: () => true,
  });

  // Task WITHOUT active delegated grant fails closed on auto-recall AND internal tools (0 HTTP calls!).
  const ungranted = tasks.dispatchTask(
    { scopeId: 'ws:alpha', kind: 'research', title: 'No grant yet', payload: { project: 'alpha' } },
    undefined,
    { origin: 'user_chat', memoryLineage: chatLease.lineage },
  ).task;
  const reqCountBeforeUngranted = srv.requests.length;
  assert.equal(
    await wiring.recallBridge.recallForWorkerTask({ taskId: ungranted.id, scopeId: 'ws:alpha', workId: 'work_alpha', query: 'Alpha' }),
    null,
  );
  for (const call of [
    () => tools.memorySearch('Alpha', 5, { lane: 'task', taskId: ungranted.id }),
    () => tools.memoryRecall({ query: 'Alpha' }, { lane: 'task', taskId: ungranted.id }),
    () => tools.memoryTimeline({}, { lane: 'task', taskId: ungranted.id }),
    () => tools.memorySource({ targetKind: 'memory', targetId: 'm_u1' }, { lane: 'task', taskId: ungranted.id }),
  ]) {
    await assert.rejects(call, /Forbidden: task has no active delegated memory grant/);
  }
  assert.equal(srv.requests.length, reqCountBeforeUngranted, 'ungranted task must fail closed without HTTP requests');

  // Fork live Worker task T1 -> ALL 3 paths use T1's MemoryGrant Bearer token!
  const t1 = tasks.dispatchTask(
    { scopeId: 'ws:alpha', kind: 'research', title: 'Alpha deploy check', payload: { project: 'alpha' } },
    undefined,
    { origin: 'user_chat', memoryLineage: chatLease.lineage },
  ).task;
  const lease1 = await wiring.delegationManager.forkForWorkerTask({
    taskId: t1.id, scopeId: 'ws:alpha', workId: 'work_alpha', originKind: 'user_chat',
    parentContextId: chatLease.lineage.contextId, parentInvocationId: chatLease.lineage.invocationId,
    capabilityCeiling: t1.capabilityCeiling,
  });
  assert.equal(lease1.active, true);
  const t1Auth = wiring.delegationManager.getTaskGrantAuth(t1.id);
  assert.ok(t1Auth && t1Auth.ok && t1Auth.auth.role === 'delegated' && t1Auth.auth.token.startsWith('kms_g_fork_'));

  // Path 1: Delegated MCP works with live grant token.
  const mcpOk = await fetch(lease1.mcpServer.url, {
    method: 'POST',
    headers: { Authorization: lease1.mcpServer.headers[0].value, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'Alpha' } } }),
  });
  assert.equal(mcpOk.status, 200);

  // Path 2: Kith internal tools (search, recall, timeline, source) all hit /mcp/memory/delegated with T1's grant token.
  const t1Ctx = { lane: 'task', taskId: t1.id };
  const sRes = await tools.memorySearch('Alpha', 5, t1Ctx);
  assert.ok(sRes.memories[0].snippet.includes(lease1.grantId));
  assert.ok((await tools.memoryRecall({ query: 'Alpha' }, t1Ctx)).items[0].text.includes(lease1.grantId));
  assert.equal((await tools.memoryTimeline({}, t1Ctx)).events.length, 1);
  assert.equal((await tools.memorySource({ targetKind: 'memory', targetId: 'm_u1' }, t1Ctx)).content, 'full source');
  await assert.rejects(() => tools.memoryReflect({ query: 'Alpha' }, t1Ctx), /Forbidden: work-scoped/);

  // Path 3: Worker auto-recall hits /mcp/memory/delegated with T1's grant token AND filters unrelated activeConstraints!
  const workerBlock = await wiring.recallBridge.recallForWorkerTask({
    taskId: t1.id, scopeId: 'ws:alpha', workId: 'work_alpha', query: 'Alpha 部署检查',
  });
  assert.ok(workerBlock && workerBlock.includes(lease1.grantId));
  assert.ok(workerBlock.includes('Alpha 部署前必须核验'), 'relevant constraint kept');
  assert.equal(workerBlock.includes('禁止在微博自动发帖'), false, 'unrelated constraint must NOT be injected into worker prompt');

  // Verify ZERO requests ever sent static tokens!
  for (const r of srv.requests) {
    assert.equal(r.auth.includes('STATIC_SUP_TOK'), false);
    assert.equal(r.auth.includes('STATIC_WORK_ALPHA_TOK'), false);
    assert.equal(r.auth.includes('STATIC_GW_SUP_TOK'), false);
  }

  // LIVE SERVER-SIDE REVOCATION (without notifying Kith in-process!):
  const revRes = await fetch(`${srv.baseUrl}/v1/grants/revoke`, {
    method: 'POST',
    headers: { Authorization: 'Bearer STATIC_SYNC_TOK', 'Content-Type': 'application/json' },
    body: JSON.stringify({ grantId: lease1.grantId }),
  });
  assert.equal(revRes.status, 200);

  // 1) Delegated MCP immediately gets 401 GRANT_REVOKED.
  const mcpAfterRevoke = await fetch(lease1.mcpServer.url, {
    method: 'POST',
    headers: { Authorization: lease1.mcpServer.headers[0].value, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_recall', arguments: { query: 'Alpha' } } }),
  });
  assert.equal(mcpAfterRevoke.status, 401);
  assert.equal((await mcpAfterRevoke.json()).code, 'GRANT_REVOKED');

  // 2) Kith internal tools immediately fail with 401 GRANT_REVOKED (first call hits server, fast-path marks invalid -> subsequent calls denied locally, zero fallback!).
  await assert.rejects(
    () => tools.memorySearch('Alpha', 5, t1Ctx),
    (err) => err instanceof MemoryHttpError && err.statusCode === 401 && err.code === 'GRANT_REVOKED',
  );
  await assert.rejects(() => tools.memoryRecall({ query: 'Alpha' }, t1Ctx), /Forbidden: task delegated memory access denied \(GRANT_REVOKED\)/);
  await assert.rejects(() => tools.memoryTimeline({}, t1Ctx), /Forbidden: task delegated memory access denied/);
  await assert.rejects(() => tools.memorySource({ targetKind: 'memory', targetId: 'm_u1' }, t1Ctx), /Forbidden: task delegated memory access denied/);

  // 3) Separate live task T2 revoked directly on server -> auto-recall IMMEDIATELY returns null (401 -> zero static fallback!).
  const t2 = tasks.dispatchTask(
    { scopeId: 'ws:alpha', kind: 'research', title: 'Alpha T2', payload: { project: 'alpha' } },
    undefined,
    { origin: 'user_chat', memoryLineage: chatLease.lineage },
  ).task;
  const lease2 = await wiring.delegationManager.forkForWorkerTask({
    taskId: t2.id, scopeId: 'ws:alpha', workId: 'work_alpha', originKind: 'user_chat',
    parentContextId: chatLease.lineage.contextId, parentInvocationId: chatLease.lineage.invocationId,
    capabilityCeiling: t2.capabilityCeiling,
  });
  assert.equal(lease2.active, true);
  srv.revokeTree(lease2.grantId);
  const recallAfterRevoke = await wiring.recallBridge.recallForWorkerTask({
    taskId: t2.id, scopeId: 'ws:alpha', workId: 'work_alpha', query: 'Alpha',
  });
  assert.equal(recallAfterRevoke, null, 'revoked worker auto-recall must return null with zero static fallback');
  assert.equal(wiring.delegationManager.isTaskMemoryDenied(t2.id), true);

  // Confirm ZERO static tokens were used anywhere and ZERO kms_g_* tokens leaked into telemetry or SQLite.
  for (const r of srv.requests) {
    assert.equal(r.auth.includes('STATIC_SUP_TOK'), false);
    assert.equal(r.auth.includes('STATIC_WORK_ALPHA_TOK'), false);
  }
  assert.equal(JSON.stringify(wiring.client.getTelemetry()).includes('kms_g_'), false);
  const dbBytes = fs.readFileSync(path.join(ws, 'kith.db')).toString('latin1');
  assert.equal(dbBytes.includes('kms_g_'), false);

  await lease1.release();
  await lease2.release();
  await chatLease.release();
});

test('P0 #3: Multi-level nesting Main -> A -> B enforces strict direct-parent binding and never falls back to Main', async (t) => {
  const srv = await startUnifiedGrantServer(t);
  const ws = makeTmpDir(t, 'kith-p0-u3-');
  const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws, { sanitize: redactSecrets, projectSlug: (s) => s.toLowerCase() });
  t.after(() => storage.close());
  const bus = new EventBus();
  const tasks = new TaskStoreService(storage.tasks, bus);

  const secrets = { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? 'sync_tok' : undefined) };
  const settings = {
    ...DEFAULT_MEMORY_SERVICE_SETTINGS,
    enabled: true,
    baseUrl: srv.baseUrl,
    mcpGatewayUrl: `${srv.baseUrl}/mcp/kith/memory`,
  };
  const manager = new MemoryDelegationManager({
    client: new MemoryDelegationClient({ baseUrl: srv.baseUrl, secrets }),
    getSettings: () => settings,
  });
  t.after(() => manager.dispose());

  // Main chat root is LIVE throughout!
  const mainChat = await manager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  assert.equal(mainChat.active, true);

  const tools = createInternalToolHandlers({
    workspaceDir: ws,
    workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => false },
    memory: { search: () => ({ memories: [], lessons: [] }), writeCore: () => {}, appendInbox: () => {}, upsertLesson: () => { throw new Error('unused'); } },
    tasks,
    cancelTask: async () => ({ cancelled: false, task: null, cleanupPending: false }),
    sandbox: { name: 'noop', exec: async () => { throw new Error('unused'); } },
    skillLoader: { listSkills: () => [], readSkill: () => null },
    evolution: { applyL1Skill: async () => ({ ok: true }), validateAndRegisterL2Tool: async () => ({ ok: true }) },
    proactive: { scheduleWakeup: () => {} },
    loginPrompts: { request: async () => ({ ok: false }) },
    memoryDelegation: manager,
    getActiveTurnMemoryLineage: () => mainChat.lineage,isVerifiedCoordinatorTurn:()=>true,
    isMemoryServiceEnabled: () => true,
  });

  // 1. Main dispatches A (default: canDelegate=false, maxDepth=0).
  const taskA = (await tools.dispatchTask({ kind: 'research', project: 'alpha', title: 'Task A', payload: { project: 'alpha' } }, {lane:'chat'})).task;
  const attachA = await attachTaskMemoryDelegation(
    { memoryDelegation: manager, resolveWorkId: (s) => `work_${s}`, engine: { name: 'acp:codex' } },
    taskA,
    { project: 'alpha' },
    [{ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] }],
  );
  assert.equal(attachA.memoryAccessDenied, false);
  assert.equal(attachA.lease?.active, true);
  assert.equal(attachA.lease?.canDelegate, false);
  assert.equal(attachA.lease?.maxDepth, 0);
  taskA.executionLineage = attachA.executionLineage;
  storage.tasks.updateExecutionLineage(taskA.id, attachA.executionLineage);

  // A dispatches subtask B via kith_dispatch_task -> B MUST inherit A's executionLineage (NOT Main's lineage)!
  const taskB = (await tools.dispatchTask(
    { kind: 'research', title: 'Task B from A', payload: {} },
    { lane: 'task', taskId: taskA.id },
  )).task;
  assert.equal(taskB.originKind, 'subtask');
  assert.equal(taskB.parentTaskId, taskA.id);
  assert.equal(taskB.capabilityCeiling?.memoryLineage?.contextId, attachA.executionLineage?.contextId);
  assert.equal(taskB.capabilityCeiling?.memoryLineage?.invocationId, attachA.executionLineage?.invocationId);
  assert.notEqual(taskB.capabilityCeiling?.memoryLineage?.invocationId, mainChat.lineage?.invocationId);

  // Attaching B when A has canDelegate=false MUST FAIL CLOSED with ZERO calls to /v1/contexts/fork or /v1/contexts/open (never jumps to Main!).
  const reqsBeforeB = srv.requests.length;
  const attachB = await attachTaskMemoryDelegation(
    { memoryDelegation: manager, resolveWorkId: (s) => `work_${s}`, engine: { name: 'acp:codex' } },
    taskB,
    { project: 'alpha' },
    [
      { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] },
      { type: 'http', name: 'kith-memory', url: 'http://127.0.0.1:8788/mcp/kith/memory/work/alpha', headers: [] },
    ],
  );
  assert.equal(srv.requests.length, reqsBeforeB, 'denied subtask must not call server or fall back to Main');
  assert.equal(attachB.memoryAccessDenied, true);
  assert.equal(attachB.lease?.active, false);
  assert.equal(attachB.lease?.denied, true);
  assert.equal(attachB.lease?.reason, 'parent_delegation_denied');
  assert.deepEqual(attachB.mcpServers.map((s) => s.name), ['kith-core']);
  assert.deepEqual(manager.getTaskGrantAuth(taskB.id), { ok: false, denied: true, reason: 'parent_delegation_denied' });
  await attachB.release();

  // Even if a subtask supplies Main's contextId/invocationId, subtask NEVER falls back to Main!
  const forgedB = await manager.forkForWorkerTask({
    taskId: 't_forged_subtask',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'subtask',
    parentContextId: mainChat.lineage.contextId,
    parentInvocationId: mainChat.lineage.invocationId,
    capabilityCeiling: { autonomy: 'full', origin: 'subtask' },
  });
  assert.equal(forgedB.active, false);
  assert.equal(forgedB.denied, true);
  assert.equal(forgedB.reason, 'parent_not_found');
  await forgedB.release();

  // Revoke A -> subtask with parentTaskId=A.id fails closed (never falls back to live Main!).
  await attachA.release();
  const afterARevoked = await manager.forkForWorkerTask({
    taskId: 't_b_after_a_gone',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'subtask',
    parentTaskId: taskA.id,
    capabilityCeiling: { autonomy: 'full', origin: 'subtask', parentTaskId: taskA.id },
  });
  assert.equal(afterARevoked.active, false);
  assert.equal(afterARevoked.denied, true);
  assert.equal(afterARevoked.reason, 'parent_not_found');
  await afterARevoked.release();

  // 2. Authorized multi-level nesting: Main -> A2 (canDelegate=true, maxDepth=1) -> B2 (attenuated canDelegate=false, maxDepth=0)!
  const leaseA2 = await manager.forkForWorkerTask({
    taskId: 't_a2',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'user_chat',
    parentContextId: mainChat.lineage.contextId,
    parentInvocationId: mainChat.lineage.invocationId,
    canDelegate: true,
    maxDepth: 1,
    capabilityCeiling: { autonomy: 'full', origin: 'user_chat' },
  });
  assert.equal(leaseA2.active, true);
  assert.equal(leaseA2.canDelegate, true);
  assert.equal(leaseA2.maxDepth, 1);

  const leaseB2 = await manager.forkForWorkerTask({
    taskId: 't_b2',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'subtask',
    parentTaskId: 't_a2',
    parentContextId: leaseA2.lineage.contextId,
    parentInvocationId: leaseA2.lineage.invocationId,
    canDelegate: true, // must be attenuated down to false since A2.maxDepth - 1 === 0!
    maxDepth: 1,
    capabilityCeiling: { autonomy: 'full', origin: 'subtask', parentTaskId: 't_a2' },
  });
  assert.equal(leaseB2.active, true);
  assert.equal(leaseB2.canDelegate, false);
  assert.equal(leaseB2.maxDepth, 0);
  assert.equal(leaseB2.lineage?.parentContextId, leaseA2.lineage?.contextId);
  assert.equal(leaseB2.lineage?.parentInvocationId, leaseA2.lineage?.invocationId);
  const forkB2Req = [...srv.requests].reverse().find((r) => r.url === '/v1/contexts/fork');
  assert.equal(forkB2Req?.body.parentGrantId, leaseA2.grantId, 'B2 must fork directly from A2.grantId');
  assert.equal(forkB2Req?.body.parentInvocationId, leaseA2.lineage?.invocationId);
  assert.equal(forkB2Req?.body.canDelegate, false);
  assert.equal(forkB2Req?.body.maxDepth, 0);

  // Attempting 3rd level B2 -> C fails closed (B2 has canDelegate=false, maxDepth=0)!
  const leaseC = await manager.forkForWorkerTask({
    taskId: 't_c',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'subtask',
    parentTaskId: 't_b2',
    parentContextId: leaseB2.lineage.contextId,
    parentInvocationId: leaseB2.lineage.invocationId,
    capabilityCeiling: { autonomy: 'full', origin: 'subtask', parentTaskId: 't_b2' },
  });
  assert.equal(leaseC.active, false);
  assert.equal(leaseC.denied, true);
  assert.equal(leaseC.reason, 'parent_delegation_denied');
  await leaseC.release();

  // Releasing A2 immediately cascades local revocation to B2!
  await leaseA2.release();
  assert.deepEqual(manager.getTaskGrantAuth('t_b2'), { ok: false, denied: true, reason: 'parent_grant_revoked' });
  await leaseB2.release();
  await mainChat.release();
});

test('P0 #5: 600 confirmed events paginate with items-only (0 HTTP 400), and failed check persists check_pending across full SQLite restart before recovering to gap_detected', async (t) => {
  const dir = makeTmpDir(t, 'kith-p0-u5-');
  const dbPath = path.join(dir, 'kith.db');

  // Verify v24 -> v25 migration upgrades memory_reconcile_state cleanly while preserving rows.
  const rawV24 = new DatabaseSync(dbPath);
  assert.equal(runSqliteMigrations(rawV24, { projectSlug: (s) => s.toLowerCase() }, 24), 24);
  rawV24.prepare(
    `INSERT INTO memory_reconcile_state (key, status, missing_event_ids_json) VALUES ('changes_seq', 'clean', '[]')`
  ).run();
  rawV24.close();

  const store = createSqliteStorage(dbPath, dir);
  assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
  assert.ok(LATEST_SCHEMA_VERSION >= 25);

  // Seed 600 acked events on ds_600 / gen_1.
  store.outbox.setLineageState({ datasetId: 'ds_600', epoch: 1, generationId: 'gen_1', cursorSeq: 600 });
  const presentInGen2 = new Set();
  const rawSeed = new DatabaseSync(dbPath);
  rawSeed.exec('BEGIN IMMEDIATE;');
  const insMsg = rawSeed.prepare(
    `INSERT INTO messages (id, session_id, scope_id, role, content, created_at) VALUES (?, 's1', 'main', 'user', ?, '2026-12-25T00:00:00.000Z')`
  );
  const insOut = rawSeed.prepare(
    `INSERT INTO memory_outbox (source_event_id, entity_kind, entity_id, payload_json, attachments_json, status, attempts, created_at, acked_at, sensitivity)
     VALUES (?, 'message', ?, ?, '[]', 'acked', 0, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:01.000Z', 'private')`
  );
  for (let i = 1; i <= 600; i += 1) {
    const id = `ev600_${i}`;
    insMsg.run(id, `body ${i}`);
    insOut.run(
      `message:${id}`, id,
      JSON.stringify({ sourceEventId: `message:${id}`, kind: 'chat.user', actor: 'user', occurredAt: '2026-12-25T00:00:00.000Z', scrubbed: true }),
    );
    if (i <= 595) presentInGen2.add(`message:${id}`);
  }
  rawSeed.exec('COMMIT;');
  rawSeed.close();

  // Mock server enforcing strict total-items <= 500 check (so sending BOTH sourceEventIds + items of size 500 would HTTP 400!).
  let failCheckEvents = true;
  const checkBodies = [];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    res.setHeader('Content-Type', 'application/json');

    if (req.method === 'GET' && url.pathname === '/v1/sync/changes') {
      const qGen = url.searchParams.get('generation_id');
      if (qGen && qGen !== 'gen_2') {
        res.writeHead(409);
        res.end(JSON.stringify({ error: 'EPOCH_MISMATCH', code: 'EPOCH_MISMATCH', datasetId: 'ds_600', epoch: 1, generationId: 'gen_2', committedSeq: 595 }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ datasetId: 'ds_600', epoch: 1, generationId: 'gen_2', committedSeq: 595, changes: [] }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/sync/check-events') {
      checkBodies.push(body);
      const totalRefs = (Array.isArray(body.sourceEventIds) ? body.sourceEventIds.length : 0)
        + (Array.isArray(body.items) ? body.items.length : 0);
      if (totalRefs > 500) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: `Too many event refs: ${totalRefs} > 500`, code: 'TOO_MANY_ITEMS' }));
        return;
      }
      if (failCheckEvents) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: 'Temporary check-events outage', code: 'UNAVAILABLE' }));
        return;
      }
      const items = Array.isArray(body.items) ? body.items : [];
      const present = [];
      const missing = [];
      for (const item of items) {
        if (presentInGen2.has(item.sourceEventId)) present.push(item.sourceEventId);
        else missing.push(item.sourceEventId);
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        datasetId: 'ds_600', epoch: 1, generationId: 'gen_2', committedSeq: 595,
        present, tombstoned: [], missing,
      }));
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => new Promise((r) => srv.close(() => r())));

  const client1 = new MemoryHttpClient({ baseUrl, secrets: { get: () => 'sync_tok' } });
  const worker1 = new MemorySyncWorker({ outbox: store.outbox, client: client1, artifacts: store.artifacts, sourceId: 'kith_local' });

  // 1. Same-dataset divergence triggers check-events, which fails with 503 -> MUST persist check_pending!
  const poll1 = await worker1.pollChangesOnce();
  assert.equal(poll1.generationChanged, true);
  const st1 = worker1.getStatus();
  assert.equal(st1.outboundPaused, true);
  assert.equal(st1.pauseReason, 'check_pending');
  assert.equal(st1.reconciliation.status, 'check_pending');
  assert.match(st1.reconciliation.lastError ?? '', /Temporary check-events outage/);

  // Outbound drain stays paused while check_pending, and catchup is refused with 409.
  const dPaused = await worker1.drainOnce();
  assert.equal(dPaused.paused, true);
  assert.equal(dPaused.pauseReason, 'check_pending');
  await assert.rejects(
    () => worker1.reconcile('catchup'),
    (err) => err.statusCode === 409 && err.code === 'RECONCILE_CHECK_PENDING',
  );

  // 2. Full process restart (close SQLite & worker1, reopen fresh storage + worker2)!
  store.close();
  const docPending = readMemoryReconciliationState(dir);
  assert.equal(docPending?.status, 'check_pending');
  assert.ok(formatReconciliationWarning(docPending)?.includes('check_pending'));

  const reopened = createSqliteStorage(dbPath, dir);
  t.after(() => reopened.close());
  const client2 = new MemoryHttpClient({ baseUrl, secrets: { get: () => 'sync_tok' } });
  const worker2 = new MemorySyncWorker({ outbox: reopened.outbox, client: client2, artifacts: reopened.artifacts, sourceId: 'kith_local' });

  // Immediately after restart: STILL check_pending (NEVER falsely clean!), outbound paused!
  const afterRestart = worker2.getStatus();
  assert.equal(afterRestart.reconciliation.status, 'check_pending');
  assert.equal(afterRestart.outboundPaused, true);
  assert.equal(afterRestart.pauseReason, 'check_pending');
  assert.equal(afterRestart.reconciliation.previousLineage?.generationId, 'gen_1');
  assert.equal(afterRestart.reconciliation.currentLineage?.generationId, 'gen_2');
  assert.match(afterRestart.reconciliation.lastError ?? '', /Temporary check-events outage/);

  // 3. Server recovers -> next tick/drain retries check-events in 2 chunks (500 + 100) sending items-only (0 HTTP 400!) and detects exact 5 gaps!
  failCheckEvents = false;
  checkBodies.length = 0;
  const dRecovered = await worker2.drainOnce();
  assert.equal(dRecovered.paused, true);
  assert.equal(dRecovered.pauseReason, 'gap_detected');
  assert.equal(checkBodies.length, 2, '600 events must chunk into 500 + 100');
  assert.equal(checkBodies[0].items.length, 500);
  assert.equal(checkBodies[1].items.length, 100);
  assert.equal(checkBodies[0].sourceEventIds, undefined, 'must omit redundant sourceEventIds');
  assert.equal(checkBodies[1].sourceEventIds, undefined, 'must omit redundant sourceEventIds');

  const finalStatus = worker2.getStatus();
  assert.equal(finalStatus.reconciliation.status, 'gap_detected');
  assert.equal(finalStatus.reconciliation.missingCount, 5);
  assert.equal(finalStatus.reconciliation.lastError, undefined);
  assert.deepEqual(
    new Set(finalStatus.reconciliation.missingEventIds),
    new Set(['message:ev600_596', 'message:ev600_597', 'message:ev600_598', 'message:ev600_599', 'message:ev600_600']),
  );
});
