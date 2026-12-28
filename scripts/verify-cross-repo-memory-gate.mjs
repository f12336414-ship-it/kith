#!/usr/bin/env node
/**
 * Permanent 21-Item Cross-Repo Memory & Security E2E Release Gate.
 *
 * Runs strictly in an ephemeral temp directory (cleaned up in `finally`;
 * ZERO writes to live kith.db, memory.db, settings.json, or ~/.local/state)
 * against REAL built artifacts of:
 *   - kith (./dist)
 *   - kith-memory-service (../kith-memory-service/dist, scripts/sync-harnesses.mjs, reference-reader/reference_reader.py)
 *   - optional loopback `agentgateway` delegated route (if `agentgateway` is installed on PATH)
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_REPO = (() => {
  const candidates = [
    process.env.KITH_MEMORY_SERVICE_DIR,
    path.resolve(process.cwd(), '..', 'kith-memory-service'),
    path.resolve(ROOT_DIR, '..', 'kith-memory-service'),
    path.join(os.homedir(), 'project', 'kith-memory-service'),
  ].filter(Boolean).map((p) => path.resolve(p));
  return candidates.find((p) => fs.existsSync(path.join(p, 'dist', 'daemon.js'))) ?? candidates[0];
})();
const SYNC_SCRIPT = path.join(MEM_REPO, 'scripts', 'sync-harnesses.mjs');
const PY_READER = path.join(MEM_REPO, 'reference-reader', 'reference_reader.py');

const kithImport = (rel) => import(pathToFileURL(path.join(ROOT_DIR, 'dist', rel)).href);
const memImport = (rel) => import(pathToFileURL(path.join(MEM_REPO, 'dist', rel)).href);

for (const reqPath of [
  path.join(ROOT_DIR, 'dist', 'adapters', 'storage', 'sqlite-database.js'),
  path.join(MEM_REPO, 'dist', 'daemon.js'),
  SYNC_SCRIPT,
  PY_READER,
]) {
  if (!fs.existsSync(reqPath)) {
    console.error(`[memory-gate] Missing required built artifact: ${reqPath}`);
    console.error('[memory-gate] Run `npm run build` in both kith and kith-memory-service first.');
    process.exit(1);
  }
}

const [
  { createInternalToolSpecs },
  { KithMcpServer },
  { MemoryDelegationClient },
  { MemoryHttpClient },
  { createSqliteStorage },
  { WebChannel },
  { createLocalConstraintRoutes },
  { createChatTaskRoutes },
  { WebSessions },
  { DEFAULT_APPROVALS },
  { DEFAULT_MEMORY_SERVICE_SETTINGS },
  { MemoryService },
  { EventBus },
  { LocalConstraintStore },
  { MemoryConstraintGuard },
  { MemoryDelegationManager },
  { MemoryRecallBridge },
  { MemorySyncWorker },
  { WorkstreamGatewaySync },
  { estimateTokenCount },
  { createInternalToolHandlers },
  { createMemoryToolHandlers },
  { createMemoryServiceWiring },
  { decideTaskPermission },
  { PermissionSession },
  { TaskApprovalGate },
  { ChatLane },
  { ResourceLockManager },
  { executeWorkerTask },
  { attachTaskMemoryDelegation },
  { TaskStoreService },
] = await Promise.all([
  kithImport('adapters/capabilities/internal-tools.js'),
  kithImport('adapters/capabilities/kith-mcp-server.js'),
  kithImport('adapters/memory/memory-delegation-client.js'),
  kithImport('adapters/memory/memory-http-client.js'),
  kithImport('adapters/storage/sqlite-database.js'),
  kithImport('adapters/channels/web-channel.js'),
  kithImport('adapters/channels/web-routes-local-constraints.js'),
  kithImport('adapters/channels/web-routes-chat-tasks.js'),
  kithImport('adapters/channels/web-sessions.js'),
  kithImport('contracts/permissions.js'),
  kithImport('contracts/settings-types.js'),
  kithImport('domain/memory/memory-service.js'),
  kithImport('kernel/event-bus.js'),
  kithImport('runtime/memory/local-constraint-store.js'),
  kithImport('runtime/memory/memory-constraint-guard.js'),
  kithImport('runtime/memory/memory-delegation-manager.js'),
  kithImport('runtime/memory/memory-recall-bridge.js'),
  kithImport('runtime/memory/memory-sync-worker.js'),
  kithImport('adapters/memory/workstream-gateway-sync.js'),
  kithImport('kernel/context-budget.js'),
  kithImport('runtime/internal-tool-handlers.js'),
  kithImport('runtime/memory/memory-tool-handlers.js'),
  kithImport('wiring/memory-wiring.js'),
  kithImport('runtime/permissions/permission-policy.js'),
  kithImport('runtime/permissions/permission-session.js'),
  kithImport('runtime/permissions/task-approval-gate.js'),
  kithImport('runtime/sessions/chat-lane.js'),
  kithImport('runtime/tasks/resource-lock.js'),
  kithImport('runtime/tasks/task-executors.js'),
  kithImport('runtime/tasks/task-resources.js'),
  kithImport('runtime/tasks/task-store-service.js'),
]);

const [
  { exportArchive, exportTombstoneLog, importArchive, verifyArchive },
  { consolidateOwnerMemory, listDigests },
  { startMemoryDaemon },
  { RuleBasedMemoryExtractor },
  { MemoryJobWorker },
  { MemoryQueryEngine },
  { MemoryCoreStore },
] = await Promise.all([
  memImport('archive.js'),
  memImport('cognition-synthesis.js'),
  memImport('daemon.js'),
  memImport('extractor.js'),
  memImport('job-worker.js'),
  memImport('query.js'),
  memImport('store.js'),
]);

const ROOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-cross-repo-gate-'));
let tmpSeq = 0;
function mkDir(label) {
  const dir = path.join(ROOT_TMP, `${++tmpSeq}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function reqJson(baseUrl, method, route, token, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, body: parsed, text };
}

async function mcpCall(endpointUrl, token, method, params = {}) {
  const res = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const dataLine = text.split(/\r?\n/).find((l) => l.startsWith('data:'));
    if (dataLine) parsed = JSON.parse(dataLine.slice(5).trim());
  }
  return { status: res.status, body: parsed, text };
}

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

function runPy(args) {
  try {
    const stdout = execFileSync('python3', [PY_READER, ...args], { encoding: 'utf8' });
    return { status: 0, data: JSON.parse(stdout) };
  } catch (err) {
    const raw = err.stdout ? String(err.stdout) : '';
    return { status: err.status ?? 1, data: raw.trim().startsWith('{') ? JSON.parse(raw) : null, stderr: String(err.stderr ?? '') };
  }
}

async function runSyncCli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [SYNC_SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
    return { status: 0, stdout, stderr };
  } catch (err) {
    return { status: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? String(err) };
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function findAgentGateway() {
  try {
    const p = execFileSync('which', ['agentgateway'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return p && fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

async function waitUntil(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function codexMsgLine({ timestamp, role, text, id }) {
  const payload = { type: 'message', role, content: text };
  if (id !== undefined) payload.id = id;
  return JSON.stringify({ timestamp, type: 'response_item', payload });
}

const permOptions = ['allow_once', 'reject_once'].map((kind) => ({ kind, name: kind, optionId: kind }));
const toolReq = (toolName, rawInput = {}) => ({ toolName, rawInput, title: toolName, kind: 'other', options: permOptions });

// ---------------------------------------------------------------------------
// 1. P0 #1 — Parent-originated fail-closed + standalone scheduled + optional agentgateway
// ---------------------------------------------------------------------------
async function check1P0ParentFailClosed() {
  const dataDir = mkDir('c1-mem');
  const owner = 'owner_c1';
  const daemon = await startMemoryDaemon({ dataDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  let gwChild = null;
  let gwVerified = false;

  try {
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const supTok = daemon.authStore.issueToken({ ownerId: owner, role: 'supervisor-reader', allowedSensitivities: ['public', 'private'] }, 'sup').token;
    const workAlphaTok = daemon.authStore.issueToken({ ownerId: owner, role: 'work-scoped-reader', workId: 'ws:alpha', allowedSensitivities: ['public', 'private'] }, 'alpha').token;

    await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      sourceId: 'kith_local',
      events: [
        { sourceEventId: 'c1:alpha', kind: 'chat.user', actor: 'user', body: 'GATE_C1_ALPHA_FACT 关键上下文', occurredAt: '2026-12-20T01:00:00Z', sensitivity: 'private', context: { workId: 'ws:alpha' } },
      ],
    });

    let openCalls = 0;
    const countingFetch = async (url, init) => {
      if (String(url).includes('/v1/contexts/open')) openCalls += 1;
      return globalThis.fetch(url, init);
    };

    const agBin = findAgentGateway();
    const gwPort = agBin ? await getFreePort() : 0;
    const secretsMap = {
      MEMORY_SYNC_TOKEN: syncTok,
      MEMORY_SUPERVISOR_TOKEN: supTok,
      MEMORY_WORK_ALPHA_TOKEN: workAlphaTok,
    };
    const secrets = { get: (k) => secretsMap[k] };
    const settings = {
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      ownerId: owner,
      baseUrl: daemon.url,
      ...(agBin ? { mcpGatewayUrl: `http://127.0.0.1:${gwPort}` } : {}),
    };

    const delClient = new MemoryDelegationClient({ baseUrl: daemon.url, secrets, fetchImpl: countingFetch });
    const httpClient = new MemoryHttpClient({ baseUrl: daemon.url, secrets });
    const mgr = new MemoryDelegationManager({ client: delClient, getSettings: () => settings });
    const recallBridge = new MemoryRecallBridge({
      client: {
        recall: (req, opts) => {
          const { callerScopeId, ...rest } = req;
          const auth = callerScopeId === 'main'
            ? { role: 'supervisor' }
            : { role: 'work', workSlug: callerScopeId.slice(3) };
          return httpClient.recall(rest, auth, opts);
        },
      },
      getSettings: () => settings,
      isTaskMemoryDenied: (taskId) => mgr.isTaskMemoryDenied(taskId),
    });
    const tasksById = new Map();
    const toolHandlers = createMemoryToolHandlers({
      client: httpClient,
      resolveScope: (ctx) => (ctx?.taskId ? (tasksById.get(ctx.taskId)?.scopeId ?? 'main') : 'main'),
      inspectTask: (id) => tasksById.get(id) ?? null,
      getTaskMemoryDenialReason: (id) => mgr.getTaskMemoryDenialReason(id),
      authorized: async (_ctx, _name, _input, exec) => exec(),
    });

    // Baseline: Main chat opens -> Task 1 forks cleanly.
    const mainChat = await mgr.openForChatSession({ scopeId: 'main', agentLabel: 'main-chat' });
    assert.equal(mainChat.active, true);
    const t1 = {
      id: 'task_c1_ok', scopeId: 'ws:alpha', kind: 'agent-job', title: 'alpha ok',
      queueProfile: 'workspace', status: 'running', idempotencyKey: 'k1', sideEffect: false,
      payloadJson: '{}', originKind: 'user_chat', capabilityCeiling: { autonomy: 'full', origin: 'user_chat', memoryLineage: mainChat.lineage },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const att1 = await attachTaskMemoryDelegation({ memoryDelegation: mgr, engine: { name: 'worker' } }, t1, {}, []);
    assert.equal(att1.memoryAccessDenied, false);
    assert.equal(att1.lease?.active, true);
    assert.equal(att1.lease.lineage.rootSessionId, mainChat.lineage.rootSessionId);

    // Optional loopback agentgateway delegated route check (if installed)
    if (agBin) {
      const memUrl = new URL(daemon.url);
      const gwCfgPath = path.join(mkDir('c1-gw'), 'gateway.yaml');
      fs.writeFileSync(gwCfgPath, `
config:
  adminAddr: "127.0.0.1:0"
  statsAddr: "127.0.0.1:0"
  readinessAddr: "127.0.0.1:0"
gateways:
  hub:
    port: ${gwPort}
    bindAddress: "127.0.0.1"
routes:
  - name: memory-delegated
    gateways: [hub]
    matches:
      - path:
          exact: /mcp/memory/delegated
    policies:
      urlRewrite:
        authority:
          full: "127.0.0.1:${memUrl.port}"
      mcpAuthorization:
        rules:
          - deny: 'mcp.tool.name == "memory_forget"'
          - allow: 'mcp.tool.name in ["memory_recall", "memory_timeline", "memory_source", "memory_reflect", "memory_record_event", "memory_correct"]'
    backends:
      - mcp:
          prefixMode: never
          statefulMode: stateless
          targets:
            - name: memory
              mcp:
                host: "http://127.0.0.1:${memUrl.port}/mcp"
`.trim() + '\n');
      gwChild = spawn(agBin, ['-f', gwCfgPath], { stdio: 'ignore' });
      const gwEndpoint = att1.lease.mcpServer?.url ?? `http://127.0.0.1:${gwPort}/mcp/memory/delegated`;
      assert.equal(gwEndpoint, `http://127.0.0.1:${gwPort}/mcp/memory/delegated`);
      const workerToken = att1.lease.mcpServer?.headers?.find((h) => h.name === 'Authorization')?.value?.replace(/^Bearer\s+/i, '');
      assert.ok(workerToken, 'worker delegated MCP lease must carry Bearer grant token');
      let lastGwResp = null;
      await waitUntil(async () => {
        if (gwChild.exitCode !== null) throw new Error(`agentgateway exited early (${gwChild.exitCode})`);
        try {
          const r = await mcpCall(gwEndpoint, workerToken, 'tools/list', {});
          lastGwResp = { status: r.status, text: r.text.slice(0, 200) };
          return r.status === 200 && Array.isArray(r.body?.result?.tools);
        } catch (e) {
          lastGwResp = { err: String(e) };
          return false;
        }
      }, 5000).catch((e) => { throw new Error(`${e.message}; lastGwResp=${JSON.stringify(lastGwResp)}`); });
      const listRes = await mcpCall(gwEndpoint, workerToken, 'tools/list', {});
      const names = listRes.body.result.tools.map((t) => t.name);
      assert.ok(names.includes('memory_recall'));
      assert.equal(names.includes('memory_forget'), false);
      assert.equal(names.includes('memory_correct'), false);
      const recRes = await mcpCall(gwEndpoint, workerToken, 'tools/call', { name: 'memory_recall', arguments: { query: 'GATE_C1_ALPHA_FACT' } });
      assert.equal(recRes.status, 200);
      assert.ok(recRes.text.includes('GATE_C1_ALPHA_FACT'));
      const forgetRes = await mcpCall(gwEndpoint, workerToken, 'tools/call', { name: 'memory_forget', arguments: { target_kind: 'event', target_id: 'evt_x', operation_id: 'op_x' } });
      assert.ok(forgetRes.status !== 200 || forgetRes.body?.error || forgetRes.body?.result?.isError === true, 'Gateway must block memory_forget for delegated grant');
      // Also test memory_forget with an upstream mutator token to prove the GATEWAY deny rule (not just upstream role) blocks it!
      const mutGwTok = daemon.authStore.issueToken({ ownerId: owner, role: 'mutator', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'gw-mut').token;
      const mutForgetGw = await mcpCall(gwEndpoint, mutGwTok, 'tools/call', { name: 'memory_forget', arguments: { target_kind: 'event', target_id: 'evt_x', operation_id: 'op_gw_mut' } });
      assert.ok(mutForgetGw.status === 401 || mutForgetGw.status === 403 || Boolean(mutForgetGw.body?.error), 'Gateway deny rule must block memory_forget even for mutator token');
      // Revoke parent -> gateway call with old child token fails closed with HTTP 401!
      await mainChat.release();
      const afterRevoke = await mcpCall(gwEndpoint, workerToken, 'tools/call', { name: 'memory_recall', arguments: { query: 'GATE_C1_ALPHA_FACT' } });
      assert.equal(afterRevoke.status, 401, 'Revoked parent must return HTTP 401 for child grant through gateway');
      gwVerified = true;
    } else {
      await mainChat.release();
    }
    await att1.release();

    const assertParentDenied = async (label, manager, taskObj) => {
      tasksById.set(taskObj.id, taskObj);
      const opensBefore = openCalls;
      const staticMem = { type: 'http', name: 'kith-memory', url: `${daemon.url}/mcp`, headers: [] };
      const att = await attachTaskMemoryDelegation({ memoryDelegation: manager, engine: { name: 'worker' } }, taskObj, {}, [staticMem]);
      assert.equal(openCalls, opensBefore, `[${label}] parent-originated task must NEVER call /v1/contexts/open`);
      assert.equal(att.memoryAccessDenied, true, `[${label}] must be denied`);
      assert.equal(att.lease?.active, false);
      assert.equal(att.lease?.fallback, false);
      assert.equal(att.lease?.denied, true);
      assert.equal(att.mcpServers.length, 0, `[${label}] must mount ZERO memory MCP servers`);
      const rec = await recallBridge.recallForWorkerTask({
        taskId: taskObj.id, scopeId: taskObj.scopeId, query: 'GATE_C1_ALPHA_FACT',
        memoryAccessDenied: att.memoryAccessDenied,
      });
      assert.equal(rec, null, `[${label}] worker recall must return null`);
      await assert.rejects(
        () => toolHandlers.memoryRecall({ query: 'GATE_C1_ALPHA_FACT' }, { lane: 'task', taskId: taskObj.id }),
        /Forbidden: task delegated memory access denied/,
        `[${label}] internal memoryRecall must deny access`,
      );
      await assert.rejects(
        () => toolHandlers.memoryTimeline({ limit: 5 }, { lane: 'task', taskId: taskObj.id }),
        /Forbidden: task delegated memory access denied/,
        `[${label}] internal memoryTimeline must deny access`,
      );
      await att.release();
    };

    const mkParentTask = (id, scopeId, lineage) => ({
      id, scopeId, kind: 'agent-job', title: id, queueProfile: 'workspace', status: 'running',
      idempotencyKey: id, sideEffect: false, payloadJson: '{}', originKind: 'user_chat',
      capabilityCeiling: { autonomy: 'full', origin: 'user_chat', memoryLineage: lineage },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });

    // (a) Parent grant revoked on server
    const chatA = await mgr.openForChatSession({ scopeId: 'main', agentLabel: 'chat-a' });
    await delClient.revokeGrant(chatA.rootGrantId);
    await assertParentDenied('revoked', mgr, mkParentTask('task_c1_rev', 'ws:alpha', chatA.lineage));

    // (b) Parent grant expired on server
    const chatB = await mgr.openForChatSession({ scopeId: 'main', agentLabel: 'chat-b' });
    daemon.store.db.prepare('UPDATE memory_grants SET expires_at = ? WHERE grant_id = ?')
      .run('2020-01-01T00:00:00.000Z', chatB.rootGrantId);
    await assertParentDenied('expired', mgr, mkParentTask('task_c1_exp', 'ws:alpha', chatB.lineage));

    // (c) Cross-compartment mismatch (ws:alpha parent -> ws:beta child)
    const chatAlpha = await mgr.openForChatSession({ scopeId: 'ws:alpha', workId: 'ws:alpha', agentLabel: 'chat-alpha' });
    await assertParentDenied('cross-compartment', mgr, mkParentTask('task_c1_xcomp', 'ws:beta', chatAlpha.lineage));
    await chatAlpha.release();

    // (d) Dataset generation bump
    const chatGen = await mgr.openForChatSession({ scopeId: 'main', agentLabel: 'chat-gen' });
    daemon.store.bumpDatasetEpoch('gate-test-bump');
    await assertParentDenied('generation-bump', mgr, mkParentTask('task_c1_gen', 'ws:alpha', chatGen.lineage));

    // (e) Simulated host restart (fresh manager with empty activeRoots cache)
    const chatRestart = await mgr.openForChatSession({ scopeId: 'main', agentLabel: 'chat-restart' });
    const freshMgr = new MemoryDelegationManager({ client: delClient, getSettings: () => settings });
    const freshRecall = new MemoryRecallBridge({
      client: { recall: (req, opts) => httpClient.recall(req, { role: 'work', workSlug: 'alpha' }, opts) },
      getSettings: () => settings,
      isTaskMemoryDenied: (id) => freshMgr.isTaskMemoryDenied(id),
    });
    const freshToolHandlers = createMemoryToolHandlers({
      client: httpClient,
      resolveScope: () => 'ws:alpha',
      inspectTask: (id) => tasksById.get(id) ?? null,
      getTaskMemoryDenialReason: (id) => freshMgr.getTaskMemoryDenialReason(id),
      authorized: async (_ctx, _name, _input, exec) => exec(),
    });
    const restartTask = mkParentTask('task_c1_restart', 'ws:alpha', chatRestart.lineage);
    tasksById.set(restartTask.id, restartTask);
    const opensBeforeRestart = openCalls;
    const attRestart = await attachTaskMemoryDelegation(
      { memoryDelegation: freshMgr, engine: { name: 'worker' } },
      restartTask,
      {},
      [],
    );
    assert.equal(openCalls, opensBeforeRestart);
    assert.equal(attRestart.memoryAccessDenied, true);
    assert.equal(await freshRecall.recallForWorkerTask({ taskId: restartTask.id, scopeId: 'ws:alpha', query: 'GATE_C1_ALPHA_FACT' }), null);
    await assert.rejects(
      () => freshToolHandlers.memoryRecall({ query: 'GATE_C1_ALPHA_FACT' }, { lane: 'task', taskId: restartTask.id }),
      /Forbidden: task delegated memory access denied/,
    );
    await attRestart.release();
    await chatRestart.release();

    // Standalone workstream_schedule (no parent lineage) opens cleanly!
    const schedTask = {
      id: 'task_c1_sched', scopeId: 'ws:alpha', kind: 'workstream-step', title: 'scheduled step',
      queueProfile: 'workspace', status: 'running', idempotencyKey: 'k_sched', sideEffect: false,
      payloadJson: '{}', originKind: 'workstream_schedule', capabilityCeiling: { autonomy: 'full', origin: 'workstream_schedule' },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const attSched = await attachTaskMemoryDelegation({ memoryDelegation: freshMgr, engine: { name: 'worker' } }, schedTask, {}, []);
    assert.equal(attSched.memoryAccessDenied, false);
    assert.equal(attSched.lease?.active, true);
    assert.equal(attSched.lease?.canDelegate, false);
    await attSched.release();
    await mgr.dispose();
    await freshMgr.dispose();
    return gwVerified ? 'all 5 fail-closed modes + standalone schedule + loopback agentgateway verified' : 'all 5 fail-closed modes + standalone schedule verified';
  } finally {
    if (gwChild && gwChild.exitCode === null && gwChild.signalCode === null) {
      const exited = new Promise((r) => gwChild.once('exit', r));
      gwChild.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
      if (gwChild.exitCode === null && gwChild.signalCode === null) {
        gwChild.kill('SIGKILL');
        await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
      }
    }
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 2. P0 #2 — Empty sensitivity intersection 403 + DB [] / static [] deny-all
// ---------------------------------------------------------------------------
async function check2P0EmptySensitivity() {
  const dataDir = mkDir('c2-mem');
  const owner = 'owner_c2';
  const daemon = await startMemoryDaemon({ dataDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  try {
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const sensAdminTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'sens_only', allowedSensitivities: ['sensitive'] }, 'sens-sync').token;
    const emptyStaticTok = daemon.authStore.issueToken({ ownerId: owner, role: 'supervisor-reader', allowedSensitivities: [] }, 'empty-static').token;

    const seed = await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      sourceId: 'kith_local',
      events: [
        { sourceEventId: 'c2:pub', kind: 'chat.user', actor: 'user', body: 'C2_PUBLIC_FACT', occurredAt: '2026-12-20T01:00:00Z', sensitivity: 'public', context: { workId: 'ws:sub' } },
        { sourceEventId: 'c2:priv', kind: 'chat.user', actor: 'user', body: 'C2_PRIVATE_FACT', occurredAt: '2026-12-20T01:01:00Z', sensitivity: 'private', context: { workId: 'ws:sub' } },
        { sourceEventId: 'c2:sens', kind: 'chat.user', actor: 'user', body: 'C2_SENSITIVE_FACT', occurredAt: '2026-12-20T01:02:00Z', sensitivity: 'sensitive', context: { workId: 'ws:sub' } },
      ],
    });
    assert.equal(seed.status, 200);
    const pubEvId = seed.body.results[0].eventId;

    // Parent has ONLY ['sensitive']; child work-scoped-reader ceiling is ['public','private'] -> empty intersection -> 403 GRANT_EMPTY_PERMISSION!
    const rootSens = await reqJson(daemon.url, 'POST', '/v1/contexts/open', sensAdminTok, {
      ownerId: owner, principalId: 'kith:chat:main', compartment: 'main',
      scopes: ['*'], sensitivities: ['sensitive'], canWrite: false, canDelegate: true, maxDepth: 2,
    });
    assert.equal(rootSens.status, 201);
    const forkEmpty = await reqJson(daemon.url, 'POST', '/v1/contexts/fork', sensAdminTok, {
      parentGrantId: rootSens.body.grant.grantId,
      principalId: 'kith:task:empty', compartment: 'ws:sub', scopes: ['ws:sub'],
    });
    assert.equal(forkEmpty.status, 403);
    assert.equal(forkEmpty.body.code, 'GRANT_EMPTY_PERMISSION');

    // Create a valid grant then force DB allowed_sensitivities_json = '[]' -> must read 0 items!
    const rootPub = await reqJson(daemon.url, 'POST', '/v1/contexts/open', syncTok, {
      ownerId: owner, principalId: 'kith:chat:pub', compartment: 'ws:sub',
      scopes: ['ws:sub'], sensitivities: ['public'], canWrite: false, canDelegate: false, maxDepth: 0,
    });
    assert.equal(rootPub.status, 201);
    daemon.store.db.prepare("UPDATE memory_grants SET allowed_sensitivities_json = '[]' WHERE grant_id = ?")
      .run(rootPub.body.grant.grantId);

    for (const tok of [emptyStaticTok, rootPub.body.grant.token]) {
      const rec = await mcpCall(`${daemon.url}/mcp`, tok, 'tools/call', { name: 'memory_recall', arguments: { query: 'C2_', limit: 20 } });
      assert.equal(rec.status, 200);
      const parsed = JSON.parse(rec.body.result.content[0].text);
      assert.equal(parsed.items.length, 0);
      assert.equal(parsed.recentUnextractedEvents.length, 0);
      const tl = await mcpCall(`${daemon.url}/mcp`, tok, 'tools/call', { name: 'memory_timeline', arguments: { limit: 20 } });
      assert.equal(JSON.parse(tl.body.result.content[0].text).events.length, 0);
      const src = await mcpCall(`${daemon.url}/mcp`, tok, 'tools/call', { name: 'memory_source', arguments: { target_kind: 'event', target_id: pubEvId } });
      assert.ok(src.status === 403 || src.body?.error || src.body?.result?.isError === true);
    }
    return '403 GRANT_EMPTY_PERMISSION + DB [] and static [] deny-all verified';
  } finally {
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 3. P0 #3 — Provenance, shadow proposal, delegated memory_correct 403, CaptureOwner
// ---------------------------------------------------------------------------
async function check3P0ProvenanceAndCaptureOwner() {
  const dataDir = mkDir('c3-mem');
  const owner = 'owner_c3';
  const daemon = await startMemoryDaemon({ dataDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  try {
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const mutTok = daemon.authStore.issueToken({ ownerId: owner, role: 'mutator', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'mut').token;

    // Open root with CaptureOwner claimed on a conversation stream.
    const root = await reqJson(daemon.url, 'POST', '/v1/contexts/open', syncTok, {
      ownerId: owner, principalId: 'kith:chat:main', compartment: 'main',
      claimCapture: true, captureStreamKey: 'conv_c3_owned',
      scopes: ['*'], sensitivities: ['public', 'private'], canWrite: true, canDelegate: true, maxDepth: 2,
    });
    assert.equal(root.status, 201);

    // Fork writable work-scoped-reader worker.
    const forked = await reqJson(daemon.url, 'POST', '/v1/contexts/fork', syncTok, {
      parentGrantId: root.body.grant.grantId,
      principalId: 'kith:task:c3', compartment: 'ws:alpha', scopes: ['ws:alpha'],
      sensitivities: ['public', 'private'], canWrite: true, canDelegate: false, maxDepth: 0,
    });
    assert.equal(forked.status, 201);
    const workerTok = forked.body.grant.token;

    // 1. Delegated worker tools/list excludes memory_correct; direct call returns 403.
    const toolsRes = await mcpCall(`${daemon.url}/mcp`, workerTok, 'tools/list', {});
    const toolNames = toolsRes.body.result.tools.map((t) => t.name);
    assert.equal(toolNames.includes('memory_correct'), false);
    assert.equal(toolNames.includes('memory_forget'), false);

    // 2. Model assistant_note with metadata candidates produces ONLY model_inferred shadow proposal (0 user_explicit memories).
    const noteRes = await mcpCall(`${daemon.url}/mcp`, workerTok, 'tools/call', {
      name: 'memory_record_event',
      arguments: {
        body: '我猜用户偏好使用中文回复',
        metadata: {
          extractedMemories: [{
            kind: 'preference', subjectKey: 'pref:lang:global', subject: '回复语言',
            value: '偏好中文', appliesTo: 'global', basis: 'user_explicit',
          }],
        },
      },
    });
    assert.equal(noteRes.status, 200);
    const noteBody = JSON.parse(noteRes.body.result.content[0].text);
    const noteEventId = noteBody.results?.[0]?.eventId ?? noteBody.eventId;
    assert.ok(noteEventId);

    const worker = new MemoryJobWorker({ store: daemon.store, extractor: new RuleBasedMemoryExtractor() });
    await worker.tick();

    const userExplicitMems = daemon.store.db.prepare("SELECT * FROM memories WHERE owner_id = ? AND basis = 'user_explicit'").all(owner);
    assert.equal(userExplicitMems.length, 0, 'assistant_note metadata candidate must NEVER create user_explicit memory');
    const proposals = daemon.store.db.prepare("SELECT * FROM cognition_proposals WHERE owner_id = ?").all(owner);
    assert.ok(proposals.length >= 1 && proposals.every((p) => p.status === 'shadow' && p.basis === 'model_inferred'));

    // 3. Seed an existing memory so we can test delegated memory_correct -> 403 AND mutator memory_correct citing assistant_note.
    const seedUser = await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      sourceId: 'kith_local',
      events: [{ sourceEventId: 'c3:u1', kind: 'chat.user', actor: 'user', body: '以后我偏好英文回答', occurredAt: '2026-12-20T01:00:00Z', sensitivity: 'public', context: { workId: 'ws:alpha' } }],
    });
    const userEvId = seedUser.body.results[0].eventId;
    const baseMem = daemon.store.createMemory(owner, {
      kind: 'preference', subjectKey: 'pref:c3:lang', subject: '语言', value: '英文',
      appliesTo: 'ws:alpha', basis: 'user_explicit', generatorVersion: 'rule-v2',
      validFrom: '2026-12-20T01:00:00Z', sourceEventIds: [userEvId],
    });

    const delCorr = await mcpCall(`${daemon.url}/mcp`, workerTok, 'tools/call', {
      name: 'memory_correct',
      arguments: { memory_id: baseMem.memoryId, expected_revision: 1, value: '改为中文', effective_from: '2026-12-21T00:00:00Z', source_event_ids: [noteEventId] },
    });
    assert.equal(delCorr.status, 403);

    // Mutator citing assistant_note with explicit user_explicit -> 403 INVALID_BASIS_FOR_EVIDENCE; omitted basis -> model_inferred!
    const badMut = await mcpCall(`${daemon.url}/mcp`, mutTok, 'tools/call', {
      name: 'memory_correct',
      arguments: { memory_id: baseMem.memoryId, expected_revision: 1, value: '改为中文', basis: 'user_explicit', effective_from: '2026-12-21T00:00:00Z', source_event_ids: [noteEventId] },
    });
    assert.ok(badMut.status === 403 || badMut.text.includes('INVALID_BASIS_FOR_EVIDENCE'));

    const okMut = await mcpCall(`${daemon.url}/mcp`, mutTok, 'tools/call', {
      name: 'memory_correct',
      arguments: { memory_id: baseMem.memoryId, expected_revision: 1, value: '改为中文', effective_from: '2026-12-21T00:00:00Z', source_event_ids: [noteEventId] },
    });
    assert.equal(okMut.status, 200);
    const corrParsed = JSON.parse(okMut.body.result.content[0].text);
    assert.equal(corrParsed.basis, 'model_inferred');

    // 4. CaptureOwner mismatch -> 403 CAPTURE_OWNER_MISMATCH!
    const otherSyncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'rogue_sync', allowedSensitivities: ['public', 'private'] }, 'rogue').token;
    const mismatchRes = await reqJson(daemon.url, 'POST', '/v1/sync/events', otherSyncTok, {
      sourceId: 'rogue_sync',
      events: [{
        sourceEventId: 'c3:hijack', kind: 'chat.user', actor: 'user', body: '伪造原话',
        occurredAt: '2026-12-20T02:00:00Z', sensitivity: 'public',
        context: { conversationId: 'conv_c3_owned' },
      }],
    });
    assert.equal(mismatchRes.status, 403);
    assert.equal(mismatchRes.body.code, 'CAPTURE_OWNER_MISMATCH');

    return 'shadow proposal only + delegated memory_correct 403 + assistant_note basis guard + CaptureOwner 403 verified';
  } finally {
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 4. P0 #4 — /v1/sync/events isolation & 100% local Kith execution verdicts
// ---------------------------------------------------------------------------
async function check4P0LocalVerdicts() {
  const dataDir = mkDir('c4-mem');
  const kithDir = mkDir('c4-kith');
  const owner = 'owner_c4';
  const daemon = await startMemoryDaemon({ dataDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  const kithStore = createSqliteStorage(path.join(kithDir, 'kith.db'), kithDir);

  try {
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const harnessTok = daemon.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local', allowedSensitivities: ['public', 'private'] }, 'codex').token;

    const root = await reqJson(daemon.url, 'POST', '/v1/contexts/open', syncTok, {
      ownerId: owner, principalId: 'kith:chat:main', compartment: 'main',
      scopes: ['*'], sensitivities: ['public', 'private'], canWrite: true, canDelegate: true, maxDepth: 2,
    });
    const forked = await reqJson(daemon.url, 'POST', '/v1/contexts/fork', syncTok, {
      parentGrantId: root.body.grant.grantId, principalId: 'kith:task:c4',
      compartment: 'ws:csdn-ops', scopes: ['ws:csdn-ops'], canWrite: true, canDelegate: false, maxDepth: 0,
    });

    // Delegated grant -> 403 on /v1/sync/events
    const delSync = await reqJson(daemon.url, 'POST', '/v1/sync/events', forked.body.grant.token, {
      sourceId: 'kith_local',
      events: [{ sourceEventId: 'c4:del', kind: 'chat.user', actor: 'user', body: '以后不要自动发布', occurredAt: '2026-12-20T01:00:00Z', sensitivity: 'public' }],
    });
    assert.equal(delSync.status, 403);
    assert.equal(delSync.body.code, 'SYNC_WRITER_REQUIRED');

    // Live harness-client -> 403; backfill harness-client -> 200 with 0 constraints materialized
    const liveHarness = await reqJson(daemon.url, 'POST', '/v1/sync/events', harnessTok, {
      sourceId: 'codex_local', ingest_mode: 'live',
      events: [{ sourceEventId: 'c4:hl', kind: 'chat.user', actor: 'user', body: '以后不要自动发布', occurredAt: '2026-12-20T01:00:00Z', sensitivity: 'public' }],
    });
    assert.equal(liveHarness.status, 403);
    assert.equal(liveHarness.body.code, 'SYNC_WRITER_REQUIRED');

    const bfHarness = await reqJson(daemon.url, 'POST', '/v1/sync/events', harnessTok, {
      sourceId: 'codex_local', ingest_mode: 'backfill',
      events: [{ sourceEventId: 'c4:hbf', kind: 'chat.user', actor: 'user', body: '以后不要自动发布', occurredAt: '2026-12-20T01:00:00Z', sensitivity: 'public' }],
    });
    assert.equal(bfHarness.status, 200);
    const activeAfterBf = await reqJson(daemon.url, 'GET', '/v1/constraints/active', syncTok);
    assert.equal(activeAfterBf.body.constraints.length, 0);

    // Inject live remote forbid via sync-writer -> Kith PermissionSession MUST remain 100% unchanged!
    await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      sourceId: 'kith_local', ingest_mode: 'live',
      events: [{ sourceEventId: 'c4:remote_forbid', kind: 'chat.user', actor: 'user', body: '严禁在 CSDN 自动发布', occurredAt: '2026-12-20T02:00:00Z', sensitivity: 'public', context: { workId: 'ws:csdn-ops' } }],
    });
    const remoteRes = await reqJson(daemon.url, 'GET', '/v1/constraints/active', syncTok);
    assert.ok(remoteRes.body.constraints.length >= 1);
    assert.equal(remoteRes.body.authority, 'recall_metadata_only');

    const localStore = new LocalConstraintStore(kithStore.localConstraints);
    const guard = new MemoryConstraintGuard({ localConstraints: localStore });
    guard.update(remoteRes.body.constraints, remoteRes.body.committedSeq, {
      datasetId: remoteRes.body.datasetId, epoch: remoteRes.body.epoch, generationId: remoteRes.body.generationId,
    });

    const permSession = new PermissionSession({
      getPolicy: () => ({ ...DEFAULT_APPROVALS, allowAll: true }),
      checkMemoryConstraint: (i) => guard.checkAction(i),
    });
    const csdnTask = {
      id: 'task_c4', scopeId: 'ws:csdn-ops', kind: 'workstream-step', title: 'csdn publish',
      queueProfile: 'workspace', status: 'running', idempotencyKey: 'k4', sideEffect: true,
      payloadJson: JSON.stringify({ autonomy: 'full' }), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const req = toolReq('kith_action_reserve', { platform: 'csdn', account: 'me', actionType: 'publish', content: 'hi' });
    assert.equal(permSession.evaluate(csdnTask, req, { workspaceDir: kithDir }).decision, 'allow', 'Remote forbid must NOT flip local Kith verdict');

    // Add local forbid -> even after remote allow, local forbid holds!
    localStore.addConstraint({ scopeKey: 'csdn', actionKey: 'publish', effect: 'forbid', sourceText: '本地严禁 CSDN 发布' });
    await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      sourceId: 'kith_local', ingest_mode: 'live',
      events: [{ sourceEventId: 'c4:remote_allow', kind: 'chat.user', actor: 'user', body: '允许在 CSDN 自动发布', occurredAt: '2026-12-20T03:00:00Z', sensitivity: 'public', context: { workId: 'ws:csdn-ops' } }],
    });
    const remoteAllow = await reqJson(daemon.url, 'GET', '/v1/constraints/active', syncTok);
    guard.update(remoteAllow.body.constraints, remoteAllow.body.committedSeq, {
      datasetId: remoteAllow.body.datasetId, epoch: remoteAllow.body.epoch, generationId: remoteAllow.body.generationId,
    });
    const localVerdict = permSession.evaluate(csdnTask, req, { workspaceDir: kithDir });
    assert.equal(localVerdict.decision, 'deny');
    assert.equal(localVerdict.source, '本地执行策略');

    return 'delegated/live harness 403 + pure local Kith PermissionSession verdicts verified';
  } finally {
    kithStore.close();
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 5. P0 #5 — Multi-source forget quarantine, regeneration, archive & Python reader closure
// ---------------------------------------------------------------------------
async function check5P0MultiSourceForget() {
  const liveDir = mkDir('c5-live');
  const preArc = mkDir('c5-prearc');
  const resDir = mkDir('c5-restored');
  const reExp = mkDir('c5-reexp');
  const liveDir2 = mkDir('c5-provable-live');
  const preArc2 = mkDir('c5-provable-prearc');
  const resDir2 = mkDir('c5-provable-restored');
  const owner = 'owner_c5';
  const sup = { ownerId: owner, role: 'supervisor-reader', allowedSensitivities: ['public', 'private', 'sensitive'] };
  const store = new MemoryCoreStore(liveDir);
  const worker = new MemoryJobWorker({ store });
  const query = new MemoryQueryEngine(store);

  try {
    // --- Part A: Unprovable compound claim (A + B) -> digest purge + quarantine + withdrawn on regenerate & restore ---
    const [evA, evB] = store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c5:a', kind: 'chat.user', actor: 'user', body: '绝密项目代号星际海豚_SECRET_C5', occurredAt: '2026-12-01T00:00:00Z', sensitivity: 'private', context: { workId: 'ws:alpha' } },
      { sourceEventId: 'c5:b', kind: 'chat.user', actor: 'user', body: '常规站会时间每周三_SAFE_C5', occurredAt: '2026-12-01T01:00:00Z', sensitivity: 'public', context: { workId: 'ws:alpha' } },
    ]);
    const comp = store.createMemory(owner, {
      memoryId: 'mem_c5_ab', kind: 'decision', subjectKey: 'decision:c5:summary',
      subject: '总结', value: '星际海豚_SECRET_C5 与 每周三_SAFE_C5',
      appliesTo: 'ws:alpha', basis: 'user_explicit', generatorVersion: 'synth-v1',
      validFrom: '2026-12-01T01:00:00Z', sourceEventIds: [evA.eventId, evB.eventId],
      metadata: { evidenceQuote: '绝密项目代号星际海豚_SECRET_C5' },
    });
    await worker.tick();
    consolidateOwnerMemory(store, owner);
    const digestsBefore = listDigests(store, owner);
    assert.ok(digestsBefore.length >= 1 && digestsBefore.some((d) => JSON.stringify(d).includes('星际海豚_SECRET_C5')), 'Digest must contain compound claim before forget');
    await exportArchive(store, preArc);

    // Forget A -> immediate quarantine + digest purge -> worker regeneration withdraws unprovable compound claim!
    store.forgetSource(owner, { targetKind: 'event', targetId: evA.eventId, operationId: 'op_c5_a' });
    const tombPath = path.join(liveDir, 'tomb-a.jsonl');
    exportTombstoneLog(store, tombPath);

    assert.equal(store.getMemoryById(owner, comp.memoryId, 1).status, 'quarantined');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM memories_fts WHERE memory_id = ?').get(comp.memoryId).c, 0);
    assert.equal(listDigests(store, owner).length, 0, 'memory_digests referencing forgotten source must be purged');
    assert.equal(query.recall({ query: '星际海豚_SECRET_C5' }, sup).items.length, 0);
    assert.throws(() => query.source({ targetKind: 'memory', targetId: comp.memoryId }, sup), (e) => e.code === 'NOT_FOUND');

    await worker.tick();
    const after = store.getMemoryById(owner, comp.memoryId, 1);
    assert.equal(after.status, 'withdrawn');
    assert.equal(after.value, '[deleted]');
    assert.deepEqual(after.sourceEventIds, []);

    // Restore pre-forget archive + A tombstones -> 0 traces of A in SQLite, FTS, memory_source, re-export, and Python reader!
    const imp = importArchive(preArc, resDir, { tombstoneLogPath: tombPath });
    assert.equal(imp.ok, true);
    const restored = new MemoryCoreStore(resDir);
    try {
      const rq = new MemoryQueryEngine(restored);
      const rm = restored.getMemoryById(owner, comp.memoryId, 1);
      assert.equal(rm.status, 'withdrawn');
      assert.equal(rm.value, '[deleted]');
      assert.equal(restored.db.prepare('SELECT COUNT(*) AS c FROM memories_fts WHERE memory_id = ?').get(comp.memoryId).c, 0);
      assert.equal(rq.recall({ query: '星际海豚_SECRET_C5' }, sup).items.length, 0);
      assert.throws(() => rq.source({ targetKind: 'memory', targetId: comp.memoryId }, sup));
      await exportArchive(restored, reExp);
      assert.equal(verifyArchive(reExp).ok, true);
      const reText = fs.readFileSync(path.join(reExp, 'memories.jsonl'), 'utf8');
      assert.equal(reText.includes('星际海豚_SECRET_C5'), false);
      assert.equal(reText.includes(evA.eventId), false);
    } finally {
      restored.close();
    }

    const pyVerify = runPy(['verify', reExp, '--json']);
    assert.equal(pyVerify.status, 0);
    assert.equal(pyVerify.data.ok, true);
    const pyQ = runPy(['query', preArc, '星际海豚_SECRET_C5', '--tombstones', tombPath, '--json']);
    assert.equal(pyQ.status, 0);
    assert.equal(pyQ.data.claims.length, 0);
    assert.equal(pyQ.data.events.length, 0);
    const pyTrace = runPy(['trace', preArc, 'claim', comp.memoryId, '--tombstones', tombPath, '--json']);
    assert.equal(pyTrace.data.ok, false);

    // --- Part B: Provable multi-source claim (B alone proves SQLite decision) -> regenerates cleanly with 0 traces of A ---
    const store2 = new MemoryCoreStore(liveDir2);
    const worker2 = new MemoryJobWorker({ store: store2 });
    const q2 = new MemoryQueryEngine(store2);
    try {
      const [eA2, eB2] = store2.appendEvents(owner, 'kith_local', [
        { sourceEventId: 'c5b:a', kind: 'chat.user', actor: 'user', body: '我决定主库采用 SQLite，因为绝密代号火烈鸟_SECRET_C5B 需要离线部署', occurredAt: '2026-12-01T00:00:00Z', sensitivity: 'sensitive', context: { workId: 'ws:secret' } },
        { sourceEventId: 'c5b:b', kind: 'chat.user', actor: 'user', body: '我决定主库采用 SQLite', occurredAt: '2026-12-02T00:00:00Z', sensitivity: 'public', context: { workId: 'ws:public_app' } },
      ]);
      const mDb = store2.createMemory(owner, {
        memoryId: 'mem_c5_db_multi', kind: 'decision', subjectKey: 'decision:database:primary:global',
        subject: '主库', value: '火烈鸟_SECRET_C5B + 我决定主库采用 SQLite',
        appliesTo: 'global', basis: 'user_explicit', generatorVersion: 'rule-v2',
        validFrom: '2026-12-01T00:00:00Z', sourceEventIds: [eA2.eventId, eB2.eventId],
        metadata: { evidenceQuote: '火烈鸟_SECRET_C5B' },
      });
      await worker2.tick();
      await exportArchive(store2, preArc2);

      store2.forgetSource(owner, { targetKind: 'event', targetId: eA2.eventId, operationId: 'op_c5b_a' });
      const tomb2 = path.join(liveDir2, 'tomb-a2.jsonl');
      exportTombstoneLog(store2, tomb2);
      await worker2.tick();

      const regen = store2.getMemoryById(owner, mDb.memoryId, 1);
      assert.equal(regen.status, 'active');
      assert.equal(regen.value, '我决定主库采用 SQLite');
      assert.equal(regen.value.includes('火烈鸟_SECRET_C5B'), false);
      assert.equal(JSON.stringify(regen.metadata ?? {}).includes('火烈鸟_SECRET_C5B'), false);
      assert.deepEqual(regen.sourceEventIds, [eB2.eventId]);
      assert.equal(regen.appliesTo, 'ws:public_app');
      assert.equal(regen.sensitivity, 'public');
      assert.equal(q2.recall({ query: '火烈鸟_SECRET_C5B' }, sup).items.length, 0);

      importArchive(preArc2, resDir2, { tombstoneLogPath: tomb2 });
      const restored2 = new MemoryCoreStore(resDir2);
      try {
        const rm2 = restored2.getMemoryById(owner, mDb.memoryId, 1);
        assert.equal(rm2.status, 'active');
        assert.equal(rm2.value, '我决定主库采用 SQLite');
        assert.equal(rm2.value.includes('火烈鸟_SECRET_C5B'), false);
        assert.equal(rm2.appliesTo, 'ws:public_app');
        assert.equal(rm2.sensitivity, 'public');
      } finally {
        restored2.close();
      }
    } finally {
      store2.close();
    }

    return 'multi-source digest purge, unprovable withdrawal, provable regeneration, archive restore & Python reader closure verified';
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------------------
// 6. P0 #6 — Same-turn notes anti-over-forgetting, mirror tombstone, dedup sensitivity & compartment conflict
// ---------------------------------------------------------------------------
async function check6P0IdentityAndDedup() {
  const dir = mkDir('c6-mem');
  const owner = 'owner_c6';
  const store = new MemoryCoreStore(dir);
  try {
    // Part A: 3 same-turn notes WITH distinct originMessageId -> forget #1 keeps #2/#3 alive & #4 inserts cleanly.
    const withMsg = store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c6:m1', kind: 'assistant_note', actor: 'assistant', body: 'note one', occurredAt: '2026-12-20T01:00:00Z', context: { conversationId: 'conv1', turnId: 't1', originMessageId: 'om1' } },
      { sourceEventId: 'c6:m2', kind: 'assistant_note', actor: 'assistant', body: 'note two', occurredAt: '2026-12-20T01:00:01Z', context: { conversationId: 'conv1', turnId: 't1', originMessageId: 'om2' } },
      { sourceEventId: 'c6:m3', kind: 'assistant_note', actor: 'assistant', body: 'note three', occurredAt: '2026-12-20T01:00:02Z', context: { conversationId: 'conv1', turnId: 't1', originMessageId: 'om3' } },
    ]);
    store.forgetSource(owner, { targetKind: 'event', targetId: withMsg[0].eventId, operationId: 'op_c6_m1' });
    assert.equal(store.db.prepare('SELECT deleted_at FROM events WHERE event_id = ?').get(withMsg[1].eventId).deleted_at, null);
    assert.equal(store.db.prepare('SELECT deleted_at FROM events WHERE event_id = ?').get(withMsg[2].eventId).deleted_at, null);
    const m4 = store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c6:m4', kind: 'assistant_note', actor: 'assistant', body: 'note four', occurredAt: '2026-12-20T01:00:03Z', context: { conversationId: 'conv1', turnId: 't1', originMessageId: 'om4' } },
    ]);
    assert.equal(m4[0].status, 'inserted');

    // True cross-source mirror of forgotten om1 STILL tombstones!
    const mirror = store.appendEvents(owner, 'codex_local', [
      { sourceEventId: 'codex:mirror:om1', kind: 'assistant_note', actor: 'assistant', body: 'note one', occurredAt: '2026-12-20T01:00:00Z', context: { conversationId: 'conv1', turnId: 't1', originMessageId: 'om1' } },
    ]);
    assert.equal(mirror[0].status, 'tombstoned');

    // Part B: 3 same-turn notes WITHOUT originMessageId (distinct bodies) -> forget #1 keeps #2/#3 alive & #4 inserts cleanly.
    const noMsg = store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c6:n1', kind: 'assistant_note', actor: 'assistant', body: 'alpha body', occurredAt: '2026-12-20T02:00:00Z', context: { conversationId: 'conv2', turnId: 't2' } },
      { sourceEventId: 'c6:n2', kind: 'assistant_note', actor: 'assistant', body: 'beta body', occurredAt: '2026-12-20T02:00:01Z', context: { conversationId: 'conv2', turnId: 't2' } },
      { sourceEventId: 'c6:n3', kind: 'assistant_note', actor: 'assistant', body: 'gamma body', occurredAt: '2026-12-20T02:00:02Z', context: { conversationId: 'conv2', turnId: 't2' } },
    ]);
    store.forgetSource(owner, { targetKind: 'event', targetId: noMsg[0].eventId, operationId: 'op_c6_n1' });
    assert.equal(store.db.prepare('SELECT deleted_at FROM events WHERE event_id = ?').get(noMsg[1].eventId).deleted_at, null);
    assert.equal(store.db.prepare('SELECT deleted_at FROM events WHERE event_id = ?').get(noMsg[2].eventId).deleted_at, null);
    const n4 = store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c6:n4', kind: 'assistant_note', actor: 'assistant', body: 'delta body', occurredAt: '2026-12-20T02:00:03Z', context: { conversationId: 'conv2', turnId: 't2' } },
    ]);
    assert.equal(n4[0].status, 'inserted');

    // Part C: Sensitivity dedup public -> sensitive upgrades BOTH stored event AND existing derived memory monotonically; cross-compartment returns conflict.
    const [s1] = store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c6:sens', kind: 'chat.user', actor: 'user', body: 'shared secret fact C6_UPGRADE', occurredAt: '2026-12-20T03:00:00Z', sensitivity: 'public', context: { conversationId: 'conv3', originMessageId: 'om_sens', workId: 'ws:a' } },
    ]);
    assert.equal(s1.status, 'inserted');
    const derivedMem = store.createMemory(owner, {
      memoryId: 'mem_c6_upgrade', kind: 'fact', subjectKey: 'fact:c6:upgrade', subject: 'upgrade',
      value: 'shared secret fact C6_UPGRADE', appliesTo: 'ws:a', basis: 'user_explicit', generatorVersion: 'rule-v2',
      validFrom: '2026-12-20T03:00:00Z', sourceEventIds: [s1.eventId], sensitivity: 'public',
    });
    const q6 = new MemoryQueryEngine(store);
    const nonSensAuth = { ownerId: owner, role: 'work-scoped-reader', workId: 'ws:a', allowedSensitivities: ['public', 'private'] };
    assert.ok(q6.recall({ query: 'C6_UPGRADE', workHint: 'ws:a' }, nonSensAuth).items.some((i) => i.id === derivedMem.memoryId));

    const [s2] = store.appendEvents(owner, 'codex_local', [
      { sourceEventId: 'codex:sens', kind: 'chat.user', actor: 'user', body: 'shared secret fact C6_UPGRADE', occurredAt: '2026-12-20T03:00:00Z', sensitivity: 'sensitive', context: { conversationId: 'conv3', originMessageId: 'om_sens', workId: 'ws:a' } },
    ]);
    assert.equal(s2.status, 'deduplicated');
    assert.equal(store.db.prepare('SELECT sensitivity FROM events WHERE event_id = ?').get(s1.eventId).sensitivity, 'sensitive');
    assert.equal(store.getMemoryById(owner, derivedMem.memoryId, 1).sensitivity, 'sensitive');
    assert.equal(q6.recall({ query: 'C6_UPGRADE', workHint: 'ws:a' }, nonSensAuth).items.length, 0, 'Upgraded sensitive event & derived memory must be invisible to public/private caller');

    const [xComp] = store.appendEvents(owner, 'agy_local', [
      { sourceEventId: 'agy:xcomp', kind: 'chat.user', actor: 'user', body: 'shared secret fact C6_UPGRADE', occurredAt: '2026-12-20T03:00:00Z', sensitivity: 'public', context: { conversationId: 'conv3', originMessageId: 'om_sens', workId: 'ws:b' } },
    ]);
    assert.equal(xComp.status, 'conflict');

    return 'same-turn isolation (with/without originMessageId) + mirror tombstone + event & derived memory sensitivity upgrade + compartment conflict verified';
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------------------
// 7. P1 #7 — Bitemporal ordering & INVALID_TEMPORAL_INTERVAL
// ---------------------------------------------------------------------------
async function check7P1BitemporalOrdering() {
  const dirRev = mkDir('c7-rev');
  const dirFwd = mkDir('c7-fwd');
  const owner = 'owner_c7';
  const sup = { ownerId: owner, role: 'supervisor-reader', allowedSensitivities: ['public', 'private', 'sensitive'] };
  const sRev = new MemoryCoreStore(dirRev);
  const sFwd = new MemoryCoreStore(dirFwd);
  try {
    const evNewRule = { sourceEventId: 'c7:rule:new', kind: 'chat.user', actor: 'user', body: '以后不要自动发布', occurredAt: '2026-12-20T00:00:00.000Z', sensitivity: 'public', context: { workId: 'main' } };
    const evOldRule = { sourceEventId: 'c7:rule:old', kind: 'chat.user', actor: 'user', body: '允许自动发布', occurredAt: '2025-01-01T00:00:00.000Z', sensitivity: 'public', ingestMode: 'backfill', context: { workId: 'main' } };
    const evNewLang = { sourceEventId: 'c7:lang:new', kind: 'chat.user', actor: 'user', body: '我偏好用英文直接风格回复', occurredAt: '2026-12-20T00:00:00.000Z', sensitivity: 'public', context: { workId: 'main' } };
    const evOldLang = { sourceEventId: 'c7:lang:old', kind: 'chat.user', actor: 'user', body: '我偏好用中文简洁风格回复', occurredAt: '2025-01-01T00:00:00.000Z', sensitivity: 'public', ingestMode: 'backfill', context: { workId: 'main' } };

    // Reverse order: 2026-12-20 first, then 2025-01-01 backfill
    const wRev = new MemoryJobWorker({ store: sRev, extractor: new RuleBasedMemoryExtractor() });
    sRev.appendEvents(owner, 'kith_local', [evNewRule, evNewLang]);
    await wRev.extractPendingForOwner(owner);
    sRev.appendEvents(owner, 'kith_local', [evOldRule, evOldLang], { ingestMode: 'backfill' });
    await wRev.extractPendingForOwner(owner);

    // Forward order: 2025-01-01 first, then 2026-12-20
    const wFwd = new MemoryJobWorker({ store: sFwd, extractor: new RuleBasedMemoryExtractor() });
    sFwd.appendEvents(owner, 'kith_local', [evOldRule, evOldLang], { ingestMode: 'backfill' });
    await wFwd.extractPendingForOwner(owner);
    sFwd.appendEvents(owner, 'kith_local', [evNewRule, evNewLang]);
    await wFwd.extractPendingForOwner(owner);

    // Active publish rule & active language preference match across forward and reverse orders:
    const activeRuleRev = sRev.db.prepare("SELECT value, valid_from, valid_to FROM memories WHERE owner_id = ? AND kind = 'rule' AND status = 'active'").get(owner);
    const activeRuleFwd = sFwd.db.prepare("SELECT value, valid_from, valid_to FROM memories WHERE owner_id = ? AND kind = 'rule' AND status = 'active'").get(owner);
    assert.deepEqual({ ...activeRuleRev }, { ...activeRuleFwd });
    assert.equal(activeRuleRev.valid_from, '2026-12-20T00:00:00.000Z');
    assert.equal(activeRuleRev.valid_to, null);
    assert.ok(activeRuleRev.value.includes('不要自动发布'));

    const activeLangRev = sRev.db.prepare("SELECT value, valid_from, valid_to FROM memories WHERE owner_id = ? AND kind = 'preference' AND status = 'active'").get(owner);
    const activeLangFwd = sFwd.db.prepare("SELECT value, valid_from, valid_to FROM memories WHERE owner_id = ? AND kind = 'preference' AND status = 'active'").get(owner);
    assert.deepEqual({ ...activeLangRev }, { ...activeLangFwd });
    assert.equal(activeLangRev.valid_from, '2026-12-20T00:00:00.000Z');
    assert.equal(activeLangRev.valid_to, null);
    assert.match(activeLangRev.value, /英文/);

    // Historical point-in-time slice (asOf 2025-06-01) matches in BOTH orders for BOTH publish rule & language preference!
    const qRev = new MemoryQueryEngine(sRev);
    const qFwd = new MemoryQueryEngine(sFwd);
    const histRuleRev = qRev.recall({ query: '自动发布', asOf: '2025-06-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory');
    const histRuleFwd = qFwd.recall({ query: '自动发布', asOf: '2025-06-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory');
    assert.equal(histRuleRev.length, 1);
    assert.equal(histRuleFwd.length, 1);
    assert.equal(histRuleRev[0].text, histRuleFwd[0].text);
    assert.match(histRuleRev[0].text, /允许/);

    const histLangRev = qRev.recall({ query: '风格回复', asOf: '2025-06-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory');
    const histLangFwd = qFwd.recall({ query: '风格回复', asOf: '2025-06-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory');
    assert.equal(histLangRev.length, 1);
    assert.equal(histLangFwd.length, 1);
    assert.equal(histLangRev[0].text, histLangFwd[0].text);
    assert.match(histLangRev[0].text, /中文/);

    for (const st of [sRev, sFwd]) {
      const inverted = st.db.prepare('SELECT * FROM memories WHERE valid_to IS NOT NULL AND valid_to < valid_from').all();
      assert.equal(inverted.length, 0, 'Zero rows may have valid_to < valid_from');
    }

    // Direct inverted interval throws INVALID_TEMPORAL_INTERVAL
    const [eDirect] = sRev.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c7:inv', kind: 'chat.user', actor: 'user', body: 'test', occurredAt: '2026-12-20T00:00:00.000Z' },
    ]);
    assert.throws(() => sRev.createMemory(owner, {
      kind: 'fact', subjectKey: 'fact:inv', subject: 'inv', value: 'bad',
      appliesTo: 'global', basis: 'user_explicit', generatorVersion: 'test',
      validFrom: '2026-12-20T00:00:00.000Z', validTo: '2025-01-01T00:00:00.000Z',
      sourceEventIds: [eDirect.eventId],
    }), (e) => e.code === 'INVALID_TEMPORAL_INTERVAL');

    return 'publish + language preference forward==reverse active & asOf historical slice parity + zero inverted intervals + INVALID_TEMPORAL_INTERVAL verified';
  } finally {
    sRev.close();
    sFwd.close();
  }
}

// ---------------------------------------------------------------------------
// 8. P1 #8 — Restore gap reconciliation (Kith SQLite + Memory HTTP + Codex sync-harnesses.mjs)
// ---------------------------------------------------------------------------
async function check8P1RestoreGapReconciliation() {
  const workDir = mkDir('c8-work');
  const dSrc = mkDir('c8-src');
  const arcDir = mkDir('c8-arc');
  const dCatchup = mkDir('c8-catchup');
  const dRollback = mkDir('c8-rollback');
  const dForeign = mkDir('c8-foreign');
  const kithBaseDir = mkDir('c8-kith-base');
  const kithCatchupDir = mkDir('c8-kith-catchup');
  const kithRollbackDir = mkDir('c8-kith-rollback');
  const kithForeignDir = mkDir('c8-kith-foreign');
  const codexRoot = mkDir('c8-codex');
  const stateBase = path.join(workDir, 'codex-state.json');
  const stateCatchup = path.join(workDir, 'codex-catchup.json');
  const stateRollback = path.join(workDir, 'codex-rollback.json');
  const tombLog = path.join(workDir, 'tombstones.jsonl');
  const envSrc = path.join(workDir, 'src.env');
  const envCatchup = path.join(workDir, 'catchup.env');
  const envRollback = path.join(workDir, 'rollback.env');
  const envForeign = path.join(workDir, 'foreign.env');

  const owner = 'owner_c8';
  const daemonSrc = await startMemoryDaemon({ dataDir: dSrc, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  let daemonCatchup;
  let daemonRollback;
  let daemonForeign;

  try {
    const syncSrc = daemonSrc.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const codexSrc = daemonSrc.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local', allowedSensitivities: ['public', 'private'] }, 'codex').token;
    fs.writeFileSync(envSrc, `MEMORY_CLIENT_CODEX_TOKEN=${codexSrc}\n`, { mode: 0o600 });

    const kithStore = createSqliteStorage(path.join(kithBaseDir, 'kith.db'), kithBaseDir);
    const clientSrc = new MemoryHttpClient({ baseUrl: daemonSrc.url, secrets: { get: () => syncSrc } });
    const workerSrc = new MemorySyncWorker({ outbox: kithStore.outbox, client: clientSrc, artifacts: kithStore.artifacts, sourceId: 'kith_local' });

    // 1. Sync Kith M1 -> export backup_v1 (only M1 in archive!)
    kithStore.messages.append({ id: 'm_c8_1', sessionId: 's1', scopeId: 'main', role: 'user', content: 'Kith M1 before archive', createdAt: '2026-12-20T01:00:00.000Z' });
    await workerSrc.tick();
    await exportArchive(daemonSrc.store, arcDir);

    // 2. Sync Kith M2 (kept), Kith M3 (to be forgotten), + Codex C1
    kithStore.messages.append({ id: 'm_c8_2', sessionId: 's1', scopeId: 'main', role: 'user', content: 'Kith M2 after archive', createdAt: '2026-12-20T02:00:00.000Z' });
    kithStore.messages.append({ id: 'm_c8_3', sessionId: 's1', scopeId: 'main', role: 'user', content: 'Kith M3 forgotten later', createdAt: '2026-12-20T02:30:00.000Z' });
    await workerSrc.tick();
    assert.equal(kithStore.outbox.getStats().pending, 0);

    const m3Ev = daemonSrc.store.db.prepare('SELECT event_id FROM events WHERE source_event_id = ?').get('message:m_c8_3');
    assert.ok(m3Ev?.event_id);
    daemonSrc.store.forgetSource(owner, { targetKind: 'event', targetId: m3Ev.event_id, operationId: 'op_c8_m3' });
    exportTombstoneLog(daemonSrc.store, tombLog);

    const sessFile = path.join(codexRoot, 'c8-session.jsonl');
    fs.writeFileSync(sessFile, [
      JSON.stringify({ type: 'session_meta', payload: { session_id: 's_c8', cwd: '/Users/dev/c8' } }),
      codexMsgLine({ timestamp: '2026-12-20T03:00:00.000Z', role: 'user', id: 'cx1', text: 'Codex C1 after archive' }),
    ].join('\n') + '\n');
    const cxSync1 = await runSyncCli([
      '--apply', '--harness', 'codex', '--base-url', daemonSrc.url,
      '--env-file', envSrc, '--state-file', stateBase, '--codex-root', codexRoot,
    ], { HOME: workDir });
    assert.equal(cxSync1.status, 0, cxSync1.stderr);
    assert.ok(cxSync1.stdout.trim().length > 0, 'sync-harnesses.mjs must emit JSON output and never silently no-op');
    assert.equal(JSON.parse(cxSync1.stdout).results[0].inserted, 1);

    // Checkpoint & close Kith base DB, then clone cleanly for catchup / rollback / foreign checks.
    kithStore.maintenance.runMaintenance();
    kithStore.close();
    for (const target of [kithCatchupDir, kithRollbackDir, kithForeignDir]) {
      fs.copyFileSync(path.join(kithBaseDir, 'kith.db'), path.join(target, 'kith.db'));
    }
    fs.copyFileSync(stateBase, stateCatchup);
    fs.copyFileSync(stateBase, stateRollback);

    // 3. Restore backup_v1 + latest tombstones into Daemon Catchup & Daemon Rollback (only M1 alive, M3 tombstoned!)
    importArchive(arcDir, dCatchup, { tombstoneLogPath: tombLog });
    importArchive(arcDir, dRollback, { tombstoneLogPath: tombLog });
    daemonCatchup = await startMemoryDaemon({ dataDir: dCatchup, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
    daemonRollback = await startMemoryDaemon({ dataDir: dRollback, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
    daemonForeign = await startMemoryDaemon({ dataDir: dForeign, port: 0, disableAutoExtract: true, registerSignalHandlers: false });

    const syncCatch = daemonCatchup.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const syncRb = daemonRollback.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const syncFor = daemonForeign.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const codexCatch = daemonCatchup.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local', allowedSensitivities: ['public', 'private'] }, 'codex').token;
    const codexRb = daemonRollback.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local', allowedSensitivities: ['public', 'private'] }, 'codex').token;
    const codexFor = daemonForeign.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local', allowedSensitivities: ['public', 'private'] }, 'codex').token;
    fs.writeFileSync(envCatchup, `MEMORY_CLIENT_CODEX_TOKEN=${codexCatch}\n`, { mode: 0o600 });
    fs.writeFileSync(envRollback, `MEMORY_CLIENT_CODEX_TOKEN=${codexRb}\n`, { mode: 0o600 });
    fs.writeFileSync(envForeign, `MEMORY_CLIENT_CODEX_TOKEN=${codexFor}\n`, { mode: 0o600 });

    // 4a. Kith -> Catchup: detects gap_detected, catchup replays M2 while respecting M3 tombstone!
    const ksCatch = createSqliteStorage(path.join(kithCatchupDir, 'kith.db'), kithCatchupDir);
    try {
      const wCatch = new MemorySyncWorker({
        outbox: ksCatch.outbox,
        client: new MemoryHttpClient({ baseUrl: daemonCatchup.url, secrets: { get: () => syncCatch } }),
        artifacts: ksCatch.artifacts,
        sourceId: 'kith_local',
      });
      await wCatch.pollChangesOnce();
      const stGap = wCatch.getStatus();
      assert.equal(stGap.reconciliation.status, 'gap_detected');
      assert.ok(stGap.reconciliation.missingEventIds.includes('message:m_c8_2'));
      assert.ok(stGap.reconciliation.tombstonedEventIds.includes('message:m_c8_3'));

      const catchRes = await wCatch.reconcile('catchup');
      assert.equal(catchRes.state.status, 'clean');
      const aliveIds = daemonCatchup.store.db.prepare('SELECT source_event_id FROM events WHERE deleted_at IS NULL ORDER BY source_event_id').all().map((r) => r.source_event_id);
      assert.deepEqual(aliveIds, ['message:m_c8_1', 'message:m_c8_2'], 'Catchup must replay M2 and NEVER resurrect tombstoned M3');
    } finally {
      ksCatch.close();
    }

    // 4b. Kith -> Accept Rollback: detects gap_detected, accept_rollback adopts baseline without replaying M2!
    const ksRb = createSqliteStorage(path.join(kithRollbackDir, 'kith.db'), kithRollbackDir);
    try {
      const wRb = new MemorySyncWorker({
        outbox: ksRb.outbox,
        client: new MemoryHttpClient({ baseUrl: daemonRollback.url, secrets: { get: () => syncRb } }),
        artifacts: ksRb.artifacts,
        sourceId: 'kith_local',
      });
      await wRb.pollChangesOnce();
      assert.equal(wRb.getStatus().reconciliation.status, 'gap_detected');
      const rbRes = await wRb.reconcile('accept_rollback');
      assert.equal(rbRes.state.status, 'clean');
      const aliveRb = daemonRollback.store.db.prepare('SELECT source_event_id FROM events WHERE deleted_at IS NULL').all().map((r) => r.source_event_id);
      assert.deepEqual(aliveRb, ['message:m_c8_1'], 'Accept rollback must NOT replay M2');
    } finally {
      ksRb.close();
    }

    // 4c. Codex sync-harnesses.mjs -> lineage_diverged (exit 4) + --reconcile-catchup + --accept-rollback!
    const cxDiv = await runSyncCli([
      '--apply', '--harness', 'codex', '--base-url', daemonCatchup.url,
      '--env-file', envCatchup, '--state-file', stateCatchup, '--codex-root', codexRoot,
    ], { HOME: workDir });
    assert.equal(cxDiv.status, 4);
    assert.equal(JSON.parse(cxDiv.stdout).status, 'lineage_diverged');

    const cxCatch = await runSyncCli([
      '--reconcile-catchup', '--apply', '--harness', 'codex', '--base-url', daemonCatchup.url,
      '--env-file', envCatchup, '--state-file', stateCatchup, '--codex-root', codexRoot,
    ], { HOME: workDir });
    assert.equal(cxCatch.status, 0, cxCatch.stderr);
    assert.ok(daemonCatchup.store.db.prepare('SELECT 1 FROM events WHERE source_event_id = ? AND deleted_at IS NULL').get('codex:s_c8:id:cx1:user'));

    const cxRb = await runSyncCli([
      '--accept-rollback', '--apply', '--harness', 'codex', '--base-url', daemonRollback.url,
      '--env-file', envRollback, '--state-file', stateRollback, '--codex-root', codexRoot,
    ], { HOME: workDir });
    assert.equal(cxRb.status, 0, cxRb.stderr);
    assert.equal(daemonRollback.store.db.prepare('SELECT 1 FROM events WHERE source_event_id = ?').get('codex:s_c8:id:cx1:user'), undefined);

    // 4d. Foreign datasetId refused on BOTH Kith (dataset_mismatch) and Codex collector (exit 3)!
    const ksFor = createSqliteStorage(path.join(kithForeignDir, 'kith.db'), kithForeignDir);
    try {
      ksFor.messages.append({ id: 'm_c8_foreign_new', sessionId: 's1', scopeId: 'main', role: 'user', content: 'Must not leak to foreign dataset', createdAt: '2026-12-20T04:00:00.000Z' });
      const wFor = new MemorySyncWorker({
        outbox: ksFor.outbox,
        client: new MemoryHttpClient({ baseUrl: daemonForeign.url, secrets: { get: () => syncFor } }),
        artifacts: ksFor.artifacts,
        sourceId: 'kith_local',
      });
      await wFor.tick();
      assert.equal(wFor.getStatus().reconciliation.status, 'dataset_mismatch');
      assert.equal(wFor.getStatus().outboundPaused, true);
      assert.equal(daemonForeign.store.db.prepare('SELECT COUNT(*) AS c FROM events').get().c, 0);
    } finally {
      ksFor.close();
    }

    const cxFor = await runSyncCli([
      '--apply', '--harness', 'codex', '--base-url', daemonForeign.url,
      '--env-file', envForeign, '--state-file', stateBase, '--codex-root', codexRoot,
    ], { HOME: workDir });
    assert.equal(cxFor.status, 3);
    assert.equal(JSON.parse(cxFor.stdout).status, 'dataset_mismatch');
    assert.equal(daemonForeign.store.db.prepare('SELECT COUNT(*) AS c FROM events').get().c, 0);

    return 'Kith gap_detected (catchup+tombstone & accept_rollback) + Codex exit 4/catchup/rollback + foreign dataset_mismatch/exit 3 verified';
  } finally {
    await daemonSrc.stop();
    if (daemonCatchup) await daemonCatchup.stop();
    if (daemonRollback) await daemonRollback.stop();
    if (daemonForeign) await daemonForeign.stop();
  }
}

// ---------------------------------------------------------------------------
// 9. P1 #9 — Real forked Worker persisted executionLineage -> receipt surviving SQLite reopen + synced to daemon
// ---------------------------------------------------------------------------
async function check9P1WorkerExecutionLineage() {
  const memDir = mkDir('c9-mem');
  const kithDir = mkDir('c9-kith');
  const dbPath = path.join(kithDir, 'kith.db');
  const owner = 'owner_c9';
  const daemon = await startMemoryDaemon({ dataDir: memDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });

  try {
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local', allowedSensitivities: ['public', 'private', 'sensitive'] }, 'sync').token;
    const secrets = { get: () => syncTok };
    const settings = { ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, ownerId: owner, baseUrl: daemon.url };
    const delClient = new MemoryDelegationClient({ baseUrl: daemon.url, secrets });
    const mgr = new MemoryDelegationManager({ client: delClient, getSettings: () => settings });

    const chatLease = await mgr.openForChatSession({ scopeId: 'main', agentLabel: 'supervisor-c9' });
    assert.equal(chatLease.active, true);
    const supInvId = chatLease.lineage.invocationId;
    const supCtxId = chatLease.lineage.contextId;

    const store = createSqliteStorage(dbPath, kithDir);
    const bus = new EventBus();
    const tasks = new TaskStoreService(store.tasks, bus);
    const { task } = tasks.dispatchTask(
      { kind: 'agent-job', project: 'alpha', title: 'real forked worker lineage', payload: { objective: 'verify lineage' } },
      undefined,
      { origin: 'user_chat', originMessageId: 'msg_c9_sup', memoryLineage: chatLease.lineage },
    );
    assert.equal(store.tasks.claim(task), true);

    const outcome = await executeWorkerTask(
      {
        workspaceDir: kithDir,
        billing: { record: () => {} },
        maintenance: store.maintenance,
        taskRepo: store.tasks,
        eventBus: bus,
        engine: {
          name: 'worker-c9',
          createSession: async () => ({
            sessionId: 'sess_c9',
            prompt: async () => ({ text: 'worker c9 done', stopReason: 'end_turn', toolCalls: 0, durationMs: 3 }),
            cancel: async () => {},
            close: async () => {},
          }),
          dispose: async () => {},
        },
        capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', command: 'noop', args: [], env: [] }) },
        externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
        skills: { readSkill: () => null },
        memory: { readCore: () => '', listLessons: () => [] },
        memoryDelegation: mgr,
        gate: { requestPermission: async () => ({ outcome: 'selected', optionId: 'allow_once' }), extendBudget: async () => false },
      },
      { task, servers: [], resourceKeys: [], traceEvents: [], controller: new AbortController(), onLocksReleased: () => {} },
      { objective: 'verify lineage', project: 'alpha' },
    );
    assert.equal(outcome.ok, true);

    const persistedBeforeClose = store.tasks.getById(task.id)?.executionLineage;
    assert.ok(persistedBeforeClose?.invocationId);
    assert.notEqual(persistedBeforeClose.invocationId, supInvId);
    assert.equal(persistedBeforeClose.parentInvocationId, supInvId);
    assert.equal(persistedBeforeClose.captureRole, 'delegate');

    // Close & reopen SQLite DB to verify survival across restart, plus verify zero raw tokens in DB!
    await mgr.dispose();
    store.close();
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const rawCol = String(rawDb.prepare('SELECT execution_lineage_json FROM tasks WHERE id = ?').get(task.id)?.execution_lineage_json ?? '');
    rawDb.close();
    assert.equal(rawCol.includes('kms_g_'), false);
    assert.equal(rawCol.includes('grantId'), false);

    const reopened = createSqliteStorage(dbPath, kithDir);
    try {
      reopened.tasks.finish({
        taskId: task.id, scopeId: 'ws:alpha', status: 'done',
        summary: 'Worker c9 completed', finishedAt: new Date().toISOString(),
      }, 'Worker c9 completed');

      const outbox = reopened.outbox.claimPending(10);
      const receiptItem = outbox.find((i) => i.sourceEventId === `task:${task.id}:receipt`);
      assert.ok(receiptItem);
      assert.equal(receiptItem.payload.context?.invocationId, persistedBeforeClose.invocationId);
      assert.notEqual(receiptItem.payload.context?.invocationId, supInvId);
      assert.equal(receiptItem.payload.context?.contextId, persistedBeforeClose.contextId);
      assert.equal(receiptItem.payload.context?.parentInvocationId, supInvId);
      assert.equal(receiptItem.payload.context?.parentContextId, supCtxId);
      assert.equal(receiptItem.payload.context?.captureRole, 'delegate');
      assert.equal(receiptItem.payload.metadata?.originatorInvocationId, supInvId);

      // Requeue back to pending & sync to REAL kith-memory-service daemon to verify end-to-end storage!
      reopened.outbox.markRetry(receiptItem.id, 'resync', new Date(0).toISOString(), false);
      const syncWorker = new MemorySyncWorker({
        outbox: reopened.outbox,
        client: new MemoryHttpClient({ baseUrl: daemon.url, secrets }),
        artifacts: reopened.artifacts,
        sourceId: 'kith_local',
      });
      await syncWorker.drainOnce();

      const srvRow = daemon.store.db.prepare(
        `SELECT e.metadata_json, c.invocation_id, c.context_id, c.capture_role
         FROM events e JOIN event_context c ON c.event_id = e.event_id
         WHERE e.source_event_id = ?`
      ).get(`task:${task.id}:receipt`);
      assert.ok(srvRow);
      assert.equal(srvRow.invocation_id, persistedBeforeClose.invocationId);
      assert.equal(srvRow.context_id, persistedBeforeClose.contextId);
      assert.equal(srvRow.capture_role, 'delegate');
      assert.equal(JSON.parse(String(srvRow.metadata_json)).originatorInvocationId, supInvId);
    } finally {
      reopened.close();
    }

    return 'real forked Worker lineage persisted across reopen & synced to memory-service with distinct originator/executor roles';
  } finally {
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 10. P1 #10 — Human chat local constraint -> authenticated Web API list & revoke -> audit + ticket clear -> publish unblocked
// ---------------------------------------------------------------------------
async function check10P1LocalConstraintsManagement() {
  const dir = mkDir('c10-kith');
  const chatRoDir = path.join(dir, 'chat-ro');
  fs.mkdirSync(chatRoDir, { recursive: true });
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  const bus = new EventBus();
  const memory = new MemoryService(dir, store.memory, bus, false);
  memory.init();
  const tasks = new TaskStoreService(store.tasks, bus);
  const sessions = new WebSessions(dir, path.join(dir, 'web-state'));

  let permSession;
  let defaultGate;
  let allowAllGate;
  const localConstraints = new LocalConstraintStore(store.localConstraints, {
    listKnownWorkstreams: () => store.workstreams.list(),
    onTightened: () => {
      defaultGate?.clearGrants();
      allowAllGate?.clearGrants();
      permSession?.clear();
    },
  });
  const guard = new MemoryConstraintGuard({ localConstraints });

  allowAllGate = new TaskApprovalGate(
    store.tasks, store.approvals, new ResourceLockManager(store.locks),
    { notify: async () => {} }, bus, dir, undefined,
    { getPolicy: () => ({ ...DEFAULT_APPROVALS, allowAll: true }), journal: store.journal, checkMemoryConstraint: (i) => guard.checkAction(i) },
  );
  defaultGate = new TaskApprovalGate(
    store.tasks, store.approvals, new ResourceLockManager(store.locks),
    { notify: async () => {} }, bus, dir, undefined,
    { getPolicy: () => DEFAULT_APPROVALS, journal: store.journal, checkMemoryConstraint: (i) => guard.checkAction(i) },
  );
  permSession = new PermissionSession({
    getPolicy: () => DEFAULT_APPROVALS,
    checkMemoryConstraint: (i) => guard.checkAction(i),
  });

  const chatLane = new ChatLane({
    chatRoDir, workspaceDir: dir,
    engine: {
      name: 'fake-chat',
      createSession: async () => ({
        sessionId: 'sess_c10',
        prompt: async () => ({ text: '已记住。', stopReason: 'end_turn', toolCalls: 0, durationMs: 2 }),
        cancel: async () => {}, close: async () => {},
      }),
      dispose: async () => {},
    },
    capabilityServer: { getMcpServerConfig: () => ({ name: 'kith-core', command: 'noop', args: [], env: [] }) },
    memory, tasks, billing: { record: () => {} }, messageRepo: store.messages, maintenance: store.maintenance, eventBus: bus,
    onVerifiedUserMessage: ({ text, scopeId, messageId }) => localConstraints.captureFromVerifiedUserTurn(text, { scopeId, sourceMessageId: messageId }),
  });

  const webChannel = new WebChannel(
    path.join(ROOT_DIR, 'web'),
    [
      createChatTaskRoutes({chat: chatLane}),
      createLocalConstraintRoutes({
        localConstraints,
        journal: store.journal,
        clearPermissionGrants: () => {
          allowAllGate.clearGrants();
          defaultGate.clearGrants();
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

  const specs = createInternalToolSpecs({
    memorySearch: async () => ({ memories: [], lessons: [] }),
    memorySave: async () => ({ ok: true, detail: '' }),
    dispatchTask: async () => { throw new Error('unused'); },
    inspectTask: async () => null,
    cancelTask: async () => ({ cancelled: false, task: null, cleanupPending: false }),
  });
  const mcpServer = new KithMcpServer(specs);
  await mcpServer.start();

  try {
    // 2. Pair browser session & verify auth/CSRF/MCP isolation!
    const unauth = await rawHttpRequest({ port, method: 'GET', path: '/api/memory/local-constraints', headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(unauth.status, 401);

    const code = sessions.issue();
    const pair = await rawHttpRequest({
      port, method: 'POST', path: '/api/session/pair',
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    assert.equal(pair.status, 200);
    const cookie = (Array.isArray(pair.headers['set-cookie']) ? pair.headers['set-cookie'][0] : String(pair.headers['set-cookie'])).split(';', 1)[0];
    // 1. Verified human chat captures CSDN publish constraint.
    const ownerTurn = await rawHttpRequest({
      port, method: 'POST', path: '/api/chat/send',
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '以后 CSDN 不要自动发布', scopeId: 'main', requestId: 'owner-csdn-gate' }),
    });
    assert.equal(ownerTurn.status, 200);

    const csdnTask = tasks.dispatchTask({ kind: 'workstream-step', project: 'csdn-ops', title: 'csdn step', payload: { autonomy: 'full' } }).task;
    store.tasks.claim(csdnTask);
    const activeCsdn = { task: csdnTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} };
    allowAllGate.bindActiveTaskLookup((id) => (id === csdnTask.id ? activeCsdn : undefined));
    const csdnReq = toolReq('kith_action_reserve', { platform: 'csdn', account: 'me', actionType: 'publish', content: 'post' });
    assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' })?.decision, 'ask');


    const listRes = await rawHttpRequest({ port, method: 'GET', path: '/api/memory/local-constraints', headers: { Host: `127.0.0.1:${port}`, Cookie: cookie } });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.constraints.length, 1);
    const cid = listRes.json.constraints[0].id;

    // Unauthenticated POST revoke -> 401; bad Origin -> 403; cookie POST without Origin -> 403!
    const unauthRevoke = await rawHttpRequest({
      port, method: 'POST', path: `/api/memory/local-constraints/${cid}/revoke`,
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'unauth' }),
    });
    assert.equal(unauthRevoke.status, 401);

    const badOriginRevoke = await rawHttpRequest({
      port, method: 'POST', path: `/api/memory/local-constraints/${cid}/revoke`,
      headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${apiToken}`, Origin: 'http://evil.example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'bad origin' }),
    });
    assert.equal(badOriginRevoke.status, 403);

    const missingOriginRevoke = await rawHttpRequest({
      port, method: 'POST', path: `/api/memory/local-constraints/${cid}/revoke`,
      headers: { Host: `127.0.0.1:${port}`, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'missing origin' }),
    });
    assert.equal(missingOriginRevoke.status, 403);

    // Real KithMcpServer (/mcp/chat & /mcp/task tools/list) must NOT expose local-constraint revoke!
    for (const lane of ['chat', 'task']) {
      const cfg = mcpServer.getMcpServerConfig(lane);
      const tok = cfg.headers[0].value.replace(/^Bearer\s+/i, '');
      const listTools = await mcpCall(cfg.url, tok, 'tools/list', {});
      assert.equal(listTools.status, 200);
      const names = (listTools.body?.result?.tools ?? []).map((t) => t.name);
      assert.ok(names.length > 0);
      assert.equal(names.some((n) => /local.?constraint|revoke.?constraint/i.test(n)), false, `MCP ${lane} must not expose local constraint revoke`);
    }
    const mcpPort = Number(new URL(mcpServer.getMcpServerConfig('chat').url).port);
    const mcpHttpProbe = await rawHttpRequest({
      port: mcpPort, method: 'POST', path: `/api/memory/local-constraints/${cid}/revoke`,
      headers: { Host: `127.0.0.1:${mcpPort}`, Authorization: mcpServer.getMcpServerConfig('chat').headers[0].value },
    });
    assert.equal(mcpHttpProbe.status, 404);

    // Seed reusable PermissionSession grant + provider ticket on unrelated juejin publish so revoke proves invalidation!
    const mainTask = tasks.dispatchTask({ kind: 'agent-job', scopeId: 'main', title: 'main-juejin', payload: {} }).task;
    store.tasks.claim(mainTask);
    defaultGate.bindActiveTaskLookup((id) => (id === mainTask.id ? { task: mainTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} } : undefined));
    const juejinReq = toolReq('kith_action_reserve', { platform: 'juejin', account: 'me', actionType: 'publish', content: 'hi' });
    const vJ = permSession.evaluate(mainTask, juejinReq, { workspaceDir: dir });
    permSession.grantCallback(mainTask, vJ, () => true)('task');
    assert.equal(permSession.evaluate(mainTask, juejinReq, { workspaceDir: dir }).decision, 'allow');

    const provWait = defaultGate.requestPermission(mainTask, [], juejinReq, [], () => {});
    await waitUntil(() => defaultGate.listPending().length === 1);
    defaultGate.resolve(defaultGate.listPending()[0].id, 'approved', undefined, 'once');
    assert.equal((await provWait).optionId, 'allow_once');

    // 3. Revoke via authenticated POST /api/memory/local-constraints/:id/revoke!
    const revokeRes = await rawHttpRequest({
      port, method: 'POST', path: `/api/memory/local-constraints/${cid}/revoke`,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'gate human revoke' }),
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.ok, true);
    assert.ok(revokeRes.json.constraint.revokedAt);

    // 4. Audit logged, grants & tickets cleared, and CSDN publish unblocked!
    const audit = store.journal.recent(10).find((e) => e.outcome === 'local_constraint_revoked' && e.constraintId === cid);
    assert.ok(audit && audit.actor === 'human_web' && audit.reason === 'gate human revoke');
    assert.equal(permSession.evaluate(mainTask, juejinReq, { workspaceDir: dir }).decision, 'ask');
    const reAuth = defaultGate.authorizeToolCall(mainTask.id, 'kith_action_reserve', juejinReq.rawInput);
    await waitUntil(() => defaultGate.listPending().length === 1);
    defaultGate.resolve(defaultGate.listPending()[0].id, 'denied', 'ticket cleared');
    assert.equal((await reAuth).approved, false);

    assert.equal((await allowAllGate.requestPermission(csdnTask, [], csdnReq, [], () => {})).optionId, 'allow_once');
    return 'verified human chat capture -> authenticated list/revoke -> audit + grant/ticket clear -> publish unblocked';
  } finally {
    allowAllGate.dispose();
    defaultGate.dispose();
    await chatLane.dispose();
    await mcpServer.stop();
    await webChannel.stop();
    store.close();
  }
}

// ---------------------------------------------------------------------------
// 11. 6054fec — site_credential_mount non-bypassable under allowAll: true
// ---------------------------------------------------------------------------
async function check11SiteCredentialMount() {
  const policy = { allowAll: true, defaults: { restricted: 'allow' }, scopes: {} };
  const req = { sessionId: 't_site', toolName: 'site_credential_mount', title: 'mount github token', rawInput: { sites: ['github'] }, options: permOptions };

  const mainV = decideTaskPermission(req, { scopeId: 'main', policy });
  assert.equal(mainV.decision, 'ask');
  assert.equal(mainV.rule, 'siteCredential');

  const fullWsV = decideTaskPermission(req, { scopeId: 'ws:dev', fullWorkstream: true, policy });
  assert.equal(fullWsV.decision, 'ask');
  assert.equal(fullWsV.rule, 'siteCredential');

  for (const [label, ctx] of [
    ['limited', { scopeId: 'ws:dev', limited: true, policy }],
    ['readOnly', { scopeId: 'ws:dev', readOnly: true, policy }],
    ['denyPlatformWrites', { scopeId: 'ws:dev', denyPlatformWrites: true, policy }],
    ['ephemeralWorker', { scopeId: 'tmp:m1:n1', ephemeralWorker: true, policy }],
    ['ws:discovery', { scopeId: 'ws:discovery', policy }],
  ]) {
    const v = decideTaskPermission(req, ctx);
    assert.equal(v.decision, 'deny', `[${label}] must be denied`);
    assert.equal(v.rule, 'protected', `[${label}] must be protected`);
  }

  return 'site_credential_mount under allowAll=true: main/full=ask, limited/readOnly/denyPlatformWrites/ephemeral/ws:discovery=deny(protected)';
}

// ---------------------------------------------------------------------------
// 12. Wave 1 P0 #1 — Main private activeConstraints isolation + unrelated query filter
// ---------------------------------------------------------------------------
async function check12P0ActiveConstraintsIsolation() {
  const dataDir = mkDir('c12-mem');
  const owner = 'owner_c12';
  const daemon = await startMemoryDaemon({ dataDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  try {
    daemon.store.registerWork(owner, 'ws:alpha', 'alpha', 'Alpha');
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local' }, 'sync').token;
    const workTok = daemon.authStore.issueToken({ ownerId: owner, role: 'work-scoped-reader', workId: 'ws:alpha', allowedSensitivities: ['public', 'private'] }, 'work').token;

    const seed = await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      ingest_mode: 'live',
      events: [
        { sourceEventId: 'c12:priv', kind: 'chat.user', actor: 'user', body: '以后不要自动发布秘密代号 PRIV_C12_LEAK', occurredAt: '2026-12-26T01:00:00.000Z', sensitivity: 'private', context: { workId: 'main' } },
        { sourceEventId: 'c12:pub', kind: 'chat.user', actor: 'user', body: '所有平台不要自动发布 PUB_C12_POLICY 文章', occurredAt: '2026-12-26T01:01:00.000Z', sensitivity: 'public', context: { workId: 'main' } },
        { sourceEventId: 'c12:py', kind: 'chat.user', actor: 'user', body: 'Python 脚手架推荐使用 pyproject.toml', occurredAt: '2026-12-26T01:02:00.000Z', sensitivity: 'public', context: { workId: 'ws:alpha' } },
      ],
    });
    assert.equal(seed.status, 200);

    // 1. /v1/constraints/active as work-scoped-reader MUST NEVER leak Main private constraint.
    const activeRes = await reqJson(daemon.url, 'GET', '/v1/constraints/active', workTok);
    assert.equal(activeRes.status, 200);
    const activeSummaries = (activeRes.body.constraints ?? []).map((c) => c.summary);
    assert.equal(activeSummaries.some((s) => s.includes('PRIV_C12_LEAK')), false, 'Main private constraint must not leak via /v1/constraints/active');
    assert.equal(activeSummaries.some((s) => s.includes('PUB_C12_POLICY')), true, 'Public global constraint must remain visible');

    // 2. recall('自动发布') as work-scoped-reader leaks ZERO PRIV_C12_LEAK.
    const relRecall = await mcpCall(`${daemon.url}/mcp`, workTok, 'tools/call', { name: 'memory_recall', arguments: { query: '自动发布', work_hint: 'ws:alpha' } });
    assert.equal(relRecall.status, 200);
    const relPayload = JSON.parse(relRecall.body.result.content[0].text);
    assert.equal(JSON.stringify(relPayload).includes('PRIV_C12_LEAK'), false, 'Main private constraint must not leak via recall()');

    // 3. Unrelated query ('Python 脚手架') returns activeConstraints: [] even for public constraints!
    const unRelRecall = await mcpCall(`${daemon.url}/mcp`, workTok, 'tools/call', { name: 'memory_recall', arguments: { query: 'Python 脚手架', work_hint: 'ws:alpha' } });
    assert.equal(unRelRecall.status, 200);
    const unRelPayload = JSON.parse(unRelRecall.body.result.content[0].text);
    assert.deepEqual(unRelPayload.activeConstraints ?? [], [], 'Unrelated query must receive empty activeConstraints');

    return 'Main private constraint blocked from work-scoped-reader (/v1/constraints/active + recall) & unrelated query activeConstraints=[] verified';
  } finally {
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 13. Wave 1 P0 #2 — Unified MemoryGrant live revocation across ALL 3 channels
// ---------------------------------------------------------------------------
async function check13P0UnifiedMemoryGrantRevocation() {
  const dataDir = mkDir('c13-mem');
  const wsDir = mkDir('c13-ws');
  const owner = 'owner_c13';
  const daemon = await startMemoryDaemon({ dataDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  let gwChild = null;
  const storage = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir);
  let wiring;

  try {
    daemon.store.registerWork(owner, 'ws:alpha', 'alpha', 'Alpha');
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local' }, 'sync').token;
    const supTok = daemon.authStore.issueToken({ ownerId: owner, role: 'supervisor-reader' }, 'sup').token;
    const workTok = daemon.authStore.issueToken({ ownerId: owner, role: 'work-scoped-reader', workId: 'ws:alpha' }, 'work').token;

    const seeded = await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      ingest_mode: 'live',
      events: [
        { sourceEventId: 'c13:alpha:1', kind: 'chat.user', actor: 'user', body: 'UNIFIED_GRANT_ALPHA_FACT_C13 部署清单', occurredAt: '2026-12-26T02:00:00.000Z', sensitivity: 'private', context: { workId: 'ws:alpha' } },
      ],
    });
    assert.equal(seeded.status, 200);
    const evId = seeded.body.results[0].eventId;

    const agBin = findAgentGateway();
    const gwPort = agBin ? await getFreePort() : 0;
    if (agBin) {
      const memPort = new URL(daemon.url).port;
      const gwCfg = path.join(mkDir('c13-gw'), 'gateway.yaml');
      fs.writeFileSync(gwCfg, `
config:
  adminAddr: "127.0.0.1:0"
  statsAddr: "127.0.0.1:0"
  readinessAddr: "127.0.0.1:0"
gateways:
  hub:
    port: ${gwPort}
    bindAddress: "127.0.0.1"
routes:
  - name: memory-delegated
    gateways: [hub]
    matches:
      - path:
          exact: /mcp/memory/delegated
    policies:
      urlRewrite:
        authority:
          full: "127.0.0.1:${memPort}"
      mcpAuthorization:
        rules:
          - deny: 'mcp.tool.name == "memory_forget"'
          - allow: 'mcp.tool.name in ["memory_recall", "memory_timeline", "memory_source", "memory_reflect", "memory_record_event", "memory_correct"]'
    backends:
      - mcp:
          prefixMode: never
          statefulMode: stateless
          targets:
            - name: memory
              mcp:
                host: "http://127.0.0.1:${memPort}/mcp"
`.trim() + '\n');
      gwChild = spawn(agBin, ['-f', gwCfg], { stdio: 'ignore' });
    }

    const secrets = {
      get: (k) => ({ MEMORY_SYNC_TOKEN: syncTok, MEMORY_SUPERVISOR_TOKEN: supTok, MEMORY_WORK_ALPHA_TOKEN: workTok }[k]),
    };
    const settings = {
      ...DEFAULT_MEMORY_SERVICE_SETTINGS,
      enabled: true,
      autoRecall: true,
      ownerId: owner,
      baseUrl: daemon.url,
      primaryTimeoutMs: 500,
      semanticTimeoutMs: 1000,
      ...(agBin ? { mcpGatewayUrl: `http://127.0.0.1:${gwPort}/mcp/kith/memory` } : {}),
    };

    wiring = createMemoryServiceWiring({
      getSettings: () => settings,
      secrets,
      outbox: storage.outbox,
      artifacts: storage.artifacts,
      startWorker: false,
    });

    const bus = new EventBus();
    const tasks = new TaskStoreService(storage.tasks, bus);
    const mainChat = await wiring.delegationManager.openForChatSession({ scopeId: 'main', agentLabel: 'main-chat' });
    assert.equal(mainChat.active, true);

    const tools = createInternalToolHandlers({
      workspaceDir: wsDir,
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
      resolveWorkId: (slug) => `ws:${slug}`,
      getActiveTurnMemoryLineage: () => mainChat.lineage,
      isMemoryServiceEnabled: () => true,
    });

    const t1 = tasks.dispatchTask(
      { scopeId: 'ws:alpha', kind: 'research', title: 'C13 Worker 1', payload: { project: 'alpha' } },
      undefined,
      { origin: 'user_chat', memoryLineage: mainChat.lineage },
    ).task;
    const lease1 = await wiring.delegationManager.forkForWorkerTask({
      taskId: t1.id, scopeId: 'ws:alpha', workId: 'ws:alpha', originKind: 'user_chat',
      parentContextId: mainChat.lineage.contextId, parentInvocationId: mainChat.lineage.invocationId,
      capabilityCeiling: t1.capabilityCeiling,
    });
    assert.equal(lease1.active, true);
    const auth1 = wiring.delegationManager.getTaskGrantAuth(t1.id);
    assert.ok(auth1 && auth1.ok && auth1.auth.role === 'delegated');

    const mcpEndpoint = agBin ? `http://127.0.0.1:${gwPort}/mcp/memory/delegated` : `${daemon.url}/mcp`;
    if (agBin) {
      await waitUntil(async () => {
        if (gwChild.exitCode !== null) throw new Error(`agentgateway exited (${gwChild.exitCode})`);
        try {
          const probe = await mcpCall(mcpEndpoint, auth1.auth.token, 'tools/list', {});
          return probe.status === 200 && Array.isArray(probe.body?.result?.tools);
        } catch {
          return false;
        }
      }, 5000);
    }

    // All 3 paths SUCCEED before server revocation!
    const mcpBefore = await mcpCall(mcpEndpoint, auth1.auth.token, 'tools/call', { name: 'memory_recall', arguments: { query: 'UNIFIED_GRANT_ALPHA_FACT_C13' } });
    assert.equal(mcpBefore.status, 200);
    assert.ok(mcpBefore.body.result.content[0].text.includes('UNIFIED_GRANT_ALPHA_FACT_C13'));

    const ctx1 = { lane: 'task', taskId: t1.id };
    assert.ok((await tools.memorySearch('UNIFIED_GRANT_ALPHA_FACT_C13', 5, ctx1)).memories.some((m) => m.snippet.includes('UNIFIED_GRANT_ALPHA_FACT_C13')));
    assert.ok((await tools.memoryRecall({ query: 'UNIFIED_GRANT_ALPHA_FACT_C13' }, ctx1)).items.some((i) => i.text.includes('UNIFIED_GRANT_ALPHA_FACT_C13')));
    assert.ok((await tools.memoryTimeline({}, ctx1)).events.length >= 1);
    const srcRes = await tools.memorySource({ targetKind: 'event', targetId: evId }, ctx1);
    assert.ok(JSON.stringify(srcRes).includes('UNIFIED_GRANT_ALPHA_FACT_C13'));

    const recallBefore = await wiring.recallBridge.recallForWorkerTask({ taskId: t1.id, scopeId: 'ws:alpha', workId: 'ws:alpha', query: 'UNIFIED_GRANT_ALPHA_FACT_C13' });
    assert.ok(recallBefore && recallBefore.includes('UNIFIED_GRANT_ALPHA_FACT_C13'));

    // Also fork T2 to verify auto-recall independently hits server 401 (before local invalidation flag is set).
    const t2 = tasks.dispatchTask(
      { scopeId: 'ws:alpha', kind: 'research', title: 'C13 Worker 2', payload: { project: 'alpha' } },
      undefined,
      { origin: 'user_chat', memoryLineage: mainChat.lineage },
    ).task;
    const lease2 = await wiring.delegationManager.forkForWorkerTask({
      taskId: t2.id, scopeId: 'ws:alpha', workId: 'ws:alpha', originKind: 'user_chat',
      parentContextId: mainChat.lineage.contextId, parentInvocationId: mainChat.lineage.invocationId,
      capabilityCeiling: t2.capabilityCeiling,
    });
    assert.equal(lease2.active, true);

    // Revoke BOTH grants directly on server (WITHOUT notifying Kith locally!)
    assert.equal((await reqJson(daemon.url, 'POST', '/v1/grants/revoke', syncTok, { grantId: lease1.grantId })).status, 200);
    assert.equal((await reqJson(daemon.url, 'POST', '/v1/grants/revoke', syncTok, { grantId: lease2.grantId })).status, 200);

    // Channel 1: Delegated MCP immediately returns 401 GRANT_REVOKED!
    const mcpAfter = await mcpCall(mcpEndpoint, auth1.auth.token, 'tools/call', { name: 'memory_recall', arguments: { query: 'UNIFIED_GRANT_ALPHA_FACT_C13' } });
    assert.equal(mcpAfter.status, 401);
    assert.ok(mcpAfter.text.includes('GRANT_REVOKED'));

    // Channel 2: Kith internal tools immediately fail with 401 GRANT_REVOKED (zero static fallback!) and subsequent calls stay denied!
    await assert.rejects(
      () => tools.memorySearch('UNIFIED_GRANT_ALPHA_FACT_C13', 5, ctx1),
      (err) => err.statusCode === 401 && err.code === 'GRANT_REVOKED',
    );
    await assert.rejects(() => tools.memoryRecall({ query: 'UNIFIED_GRANT_ALPHA_FACT_C13' }, ctx1), /Forbidden: task delegated memory access denied/);
    await assert.rejects(() => tools.memoryTimeline({}, ctx1), /Forbidden: task delegated memory access denied/);
    await assert.rejects(() => tools.memorySource({ targetKind: 'event', targetId: evId }, ctx1), /Forbidden: task delegated memory access denied/);

    // Channel 3: Auto-recall on freshly revoked T2 immediately returns null (401 -> zero static fallback!)
    const recallAfter = await wiring.recallBridge.recallForWorkerTask({ taskId: t2.id, scopeId: 'ws:alpha', workId: 'ws:alpha', query: 'UNIFIED_GRANT_ALPHA_FACT_C13' });
    assert.equal(recallAfter, null);
    assert.equal(wiring.delegationManager.isTaskMemoryDenied(t2.id), true);

    await lease1.release();
    await lease2.release();
    await mainChat.release();
    return `all 3 channels (${agBin ? 'gateway /mcp/memory/delegated' : 'direct /mcp'}, Kith internal tools, auto-recall) immediately failed on server revoke with zero static fallback`;
  } finally {
    wiring?.dispose();
    storage.close();
    if (gwChild && gwChild.exitCode === null) {
      gwChild.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
    }
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 14. Wave 1 P0 #3 — Multi-level nesting Main -> A -> B strict direct-parent binding
// ---------------------------------------------------------------------------
async function check14P0MultiLevelNesting() {
  const dataDir = mkDir('c14-mem');
  const wsDir = mkDir('c14-ws');
  const owner = 'owner_c14';
  const daemon = await startMemoryDaemon({ dataDir, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  const storage = createSqliteStorage(path.join(wsDir, 'kith.db'), wsDir);
  let wiring;

  try {
    daemon.store.registerWork(owner, 'ws:alpha', 'alpha', 'Alpha');
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local' }, 'sync').token;
    await reqJson(daemon.url, 'POST', '/v1/sync/events', syncTok, {
      ingest_mode: 'live',
      events: [{ sourceEventId: 'c14:a', kind: 'chat.user', actor: 'user', body: 'NESTED_C14_ALPHA_FACT', occurredAt: '2026-12-26T03:00:00.000Z', sensitivity: 'private', context: { workId: 'ws:alpha' } }],
    });

    const settings = { ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, ownerId: owner, baseUrl: daemon.url, primaryTimeoutMs: 500, semanticTimeoutMs: 800 };
    wiring = createMemoryServiceWiring({
      getSettings: () => settings,
      secrets: { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? syncTok : undefined) },
      outbox: storage.outbox,
      artifacts: storage.artifacts,
      startWorker: false,
    });

    const bus = new EventBus();
    const tasks = new TaskStoreService(storage.tasks, bus);
    const mainChat = await wiring.delegationManager.openForChatSession({ scopeId: 'main', agentLabel: 'main-chat' });
    assert.equal(mainChat.active, true);

    const tools = createInternalToolHandlers({
      workspaceDir: wsDir,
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
      resolveWorkId: (s) => `ws:${s}`,
      getActiveTurnMemoryLineage: () => mainChat.lineage,
      isMemoryServiceEnabled: () => true,
    });

    // Case A: Main -> A (canDelegate=false) -> B MUST fail closed (never bypass A to Main!)
    const taskA1 = (await tools.dispatchTask({ kind: 'research', project: 'alpha', title: 'C14 A1', payload: { project: 'alpha' } })).task;
    const attA1 = await attachTaskMemoryDelegation({ memoryDelegation: wiring.delegationManager, resolveWorkId: (s) => `ws:${s}`, engine: { name: 'worker' } }, taskA1, { project: 'alpha' }, []);
    assert.equal(attA1.lease?.active, true);
    assert.equal(attA1.lease?.canDelegate, false);
    taskA1.executionLineage = attA1.executionLineage;
    storage.tasks.updateExecutionLineage(taskA1.id, attA1.executionLineage);

    const taskB1 = (await tools.dispatchTask({ kind: 'research', title: 'C14 B1', payload: {} }, { lane: 'task', taskId: taskA1.id })).task;
    assert.equal(taskB1.parentTaskId, taskA1.id);
    assert.equal(taskB1.capabilityCeiling?.memoryLineage?.invocationId, attA1.executionLineage?.invocationId);
    const attB1 = await attachTaskMemoryDelegation({ memoryDelegation: wiring.delegationManager, resolveWorkId: (s) => `ws:${s}`, engine: { name: 'worker' } }, taskB1, { project: 'alpha' }, []);
    assert.equal(attB1.memoryAccessDenied, true);
    assert.equal(attB1.lease?.denied, true);
    assert.equal(attB1.lease?.reason, 'parent_delegation_denied');
    await attB1.release();
    await attA1.release();

    // Case B: Main -> A2 (canDelegate=true, maxDepth=1) -> B2 forks directly from A2.grantId -> revoke A2 on server -> B2 immediately 401 on all 3 channels & C fails closed!
    const taskA2 = tasks.dispatchTask({ scopeId: 'ws:alpha', kind: 'research', title: 'C14 A2', payload: { project: 'alpha' } }, undefined, { origin: 'user_chat', memoryLineage: mainChat.lineage }).task;
    const leaseA2 = await wiring.delegationManager.forkForWorkerTask({
      taskId: taskA2.id, scopeId: 'ws:alpha', workId: 'ws:alpha', originKind: 'user_chat',
      parentContextId: mainChat.lineage.contextId, parentInvocationId: mainChat.lineage.invocationId,
      canDelegate: true, maxDepth: 1, capabilityCeiling: taskA2.capabilityCeiling,
    });
    assert.equal(leaseA2.active, true);
    assert.equal(leaseA2.canDelegate, true);
    assert.equal(leaseA2.maxDepth, 1);

    const taskB2 = tasks.dispatchTask(
      { scopeId: 'ws:alpha', kind: 'research', title: 'C14 B2', payload: { project: 'alpha' } },
      undefined,
      { origin: 'subtask', parentTaskId: taskA2.id, memoryLineage: leaseA2.lineage },
    ).task;
    const leaseB2 = await wiring.delegationManager.forkForWorkerTask({
      taskId: taskB2.id, scopeId: 'ws:alpha', workId: 'ws:alpha', originKind: 'subtask',
      parentTaskId: taskA2.id, parentContextId: leaseA2.lineage.contextId, parentInvocationId: leaseA2.lineage.invocationId,
      capabilityCeiling: taskB2.capabilityCeiling,
    });
    assert.equal(leaseB2.active, true);
    assert.equal(leaseB2.maxDepth, 0);
    assert.equal(leaseB2.canDelegate, false);
    assert.equal(leaseB2.lineage?.parentInvocationId, leaseA2.lineage?.invocationId);

    const b2Auth = wiring.delegationManager.getTaskGrantAuth(taskB2.id);
    assert.ok(b2Auth && b2Auth.ok);
    const b2Row = daemon.store.db.prepare('SELECT parent_grant_id FROM memory_grants WHERE grant_id = ?').get(leaseB2.grantId);
    assert.equal(b2Row?.parent_grant_id, leaseA2.grantId, 'B2 must be directly parented by A2.grantId in DB');

    // Revoke A2 on server (cascades to B2 on server without notifying Kith!)
    assert.equal((await reqJson(daemon.url, 'POST', '/v1/grants/revoke', syncTok, { grantId: leaseA2.grantId })).status, 200);

    // B2 fails immediately on Delegated MCP, auto-recall, and Kith internal tools!
    const b2Mcp = await mcpCall(`${daemon.url}/mcp`, b2Auth.auth.token, 'tools/call', { name: 'memory_recall', arguments: { query: 'NESTED_C14_ALPHA_FACT' } });
    assert.equal(b2Mcp.status, 401);
    const b2Recall = await wiring.recallBridge.recallForWorkerTask({ taskId: taskB2.id, scopeId: 'ws:alpha', workId: 'ws:alpha', query: 'NESTED_C14_ALPHA_FACT' });
    assert.equal(b2Recall, null);
    await assert.rejects(() => tools.memorySearch('NESTED_C14_ALPHA_FACT', 5, { lane: 'task', taskId: taskB2.id }), /Forbidden: task delegated memory access denied/);

    // New child C from server-revoked A2 MUST fail closed!
    const leaseC = await wiring.delegationManager.forkForWorkerTask({
      taskId: 'task_c14_c', scopeId: 'ws:alpha', workId: 'ws:alpha', originKind: 'subtask',
      parentTaskId: taskA2.id, parentContextId: leaseA2.lineage.contextId, parentInvocationId: leaseA2.lineage.invocationId,
      capabilityCeiling: { autonomy: 'full', origin: 'subtask', parentTaskId: taskA2.id },
    });
    assert.equal(leaseC.active, false);
    assert.equal(leaseC.denied, true);

    await leaseC.release();
    await leaseB2.release();
    await leaseA2.release();
    await mainChat.release();
    return 'Case A (canDelegate=false -> denied, no Main fallback) + Case B (A->B direct fork, server A revoke cascades 401 to B + denies C) verified';
  } finally {
    wiring?.dispose();
    storage.close();
    await daemon.stop();
  }
}

// ---------------------------------------------------------------------------
// 15. Wave 1 P0 #4 — Incomplete IDs anti-resurrection & independent message anti-false-deletion
// ---------------------------------------------------------------------------
async function check15P0TombstoneAntiResurrection() {
  const dir = mkDir('c15-mem');
  const arcDir = mkDir('c15-arc');
  const restDir = mkDir('c15-rest');
  const tombFile = path.join(mkDir('c15-tomb'), 'tombstones.jsonl');
  const owner = 'owner_c15';
  const store = new MemoryCoreStore(dir);

  try {
    // Part A: Client 1 writes (originMessageId='m1', turnId='t1') -> forget -> Client 2 re-imports (originMessageId=null, turnId='t1') -> tombstoned!
    const [e1] = store.appendEvents(owner, 'kith_local', [{
      sourceEventId: 'c15:m1', kind: 'chat.user', actor: 'user', body: '秘密口令_C15',
      occurredAt: '2026-12-26T10:00:00.000Z',
      context: { conversationId: 'conv_c15', turnId: 't1', originMessageId: 'm1', workId: 'main' },
    }]);
    assert.equal(e1.status, 'inserted');
    store.forgetSource(owner, { targetKind: 'event', targetId: e1.eventId, operationId: 'op_c15_1' });

    const [reimport] = store.appendEvents(owner, 'codex_local', [{
      sourceEventId: 'codex:c15:m1_no_omid', kind: 'chat.user', actor: 'user', body: '秘密口令_C15',
      occurredAt: '2026-12-26T10:00:01.000Z',
      context: { conversationId: 'conv_c15', turnId: 't1', workId: 'main' },
    }]);
    assert.equal(reimport.status, 'tombstoned', 'Incomplete-ID re-import of forgotten event MUST be tombstoned');

    // Part B: Two independent messages with identical body & timestamp -> export pre-forget -> forget m10 -> m11 stays alive in SQLite, restored DB & Python reader!
    const [m10, m11] = store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c15:m10', kind: 'chat.user', actor: 'user', body: '确认', occurredAt: '2026-12-26T10:00:00.000Z', context: { conversationId: 'conv_c15_b', turnId: 't10', originMessageId: 'm10', workId: 'main' } },
      { sourceEventId: 'c15:m11', kind: 'chat.user', actor: 'user', body: '确认', occurredAt: '2026-12-26T10:00:00.000Z', context: { conversationId: 'conv_c15_b', turnId: 't11', originMessageId: 'm11', workId: 'main' } },
    ]);
    assert.equal(m10.status, 'inserted');
    assert.equal(m11.status, 'inserted');

    await exportArchive(store, arcDir);
    store.forgetSource(owner, { targetKind: 'event', targetId: m10.eventId, operationId: 'op_c15_m10' });
    exportTombstoneLog(store, tombFile);

    assert.equal(store.db.prepare('SELECT deleted_at FROM events WHERE event_id = ?').get(m11.eventId).deleted_at, null, 'm11 must stay alive on live DB');

    // Restore pre-forget archive + latest tombstones -> m10 deleted, m11 alive in SQLite AND Python reference_reader.py!
    importArchive(arcDir, restDir, { tombstoneLogPath: tombFile });
    const restored = new MemoryCoreStore(restDir);
    try {
      assert.ok(restored.db.prepare('SELECT deleted_at FROM events WHERE event_id = ?').get(m10.eventId).deleted_at !== null);
      assert.equal(restored.db.prepare('SELECT deleted_at FROM events WHERE event_id = ?').get(m11.eventId).deleted_at, null);
    } finally {
      restored.close();
    }

    // Verify Python reference_reader.py on BOTH pre-forget archive + latest tombstones AND post-forget archive!
    const pyPreWithTomb = runPy(['timeline', arcDir, '--owner', owner, '--tombstones', tombFile, '--json']);
    assert.equal(pyPreWithTomb.status, 0);
    const pyPreIds = (pyPreWithTomb.data.items ?? []).map((e) => e.event_id);
    assert.equal(pyPreIds.includes(m10.eventId), false, 'Python reader on pre-forget archive + tombstones must hide forgotten m10');
    assert.equal(pyPreIds.includes(m11.eventId), true, 'Python reader on pre-forget archive + tombstones must keep independent m11 alive');

    const postArc = mkDir('c15-postarc');
    await exportArchive(store, postArc);
    assert.equal(runPy(['verify', postArc, '--json']).data.ok, true);
    const pyTl = runPy(['timeline', postArc, '--owner', owner, '--json']);
    assert.equal(pyTl.status, 0);
    const pyAliveIds = (pyTl.data.items ?? []).map((e) => e.event_id);
    assert.equal(pyAliveIds.includes(m10.eventId), false, 'Python reader must hide forgotten m10');
    assert.equal(pyAliveIds.includes(m11.eventId), true, 'Python reader must keep independent m11 alive');

    return 'incomplete-ID reimport tombstoned + independent same-body m11 survived forget, archive restore & Python reader verified';
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------------------
// 16. Wave 1 P0 #5 — >250 (600) Check-Events scale + durable check_pending across restart
// ---------------------------------------------------------------------------
async function check16P0ScaleCheckEventsAndCheckPending() {
  const dSrc = mkDir('c16-src');
  const arcDir = mkDir('c16-arc');
  const dRest = mkDir('c16-rest');
  const kithDir = mkDir('c16-kith');
  const tombFile = path.join(mkDir('c16-tomb'), 'tombstones.jsonl');
  const owner = 'owner_c16';

  const daemonSrc = await startMemoryDaemon({ dataDir: dSrc, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  let daemonRest;
  let kithStore;
  let kithReopened;

  try {
    const syncSrc = daemonSrc.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local' }, 'sync').token;
    const dbPath = path.join(kithDir, 'kith.db');
    kithStore = createSqliteStorage(dbPath, kithDir);

    // Seed 598 events in daemonSrc & Kith acked outbox, export backup, then add 2 more (600 total > 250 & > 500 chunk boundary!).
    const batch1 = [];
    for (let i = 1; i <= 598; i += 1) {
      batch1.push({ sourceEventId: `message:c16_${i}`, kind: 'chat.user', actor: 'user', body: `scale body ${i}`, occurredAt: '2026-12-25T00:00:00.000Z', sensitivity: 'private' });
    }
    for (let off = 0; off < batch1.length; off += 200) {
      const r = await reqJson(daemonSrc.url, 'POST', '/v1/sync/events', syncSrc, { sourceId: 'kith_local', events: batch1.slice(off, off + 200) });
      assert.equal(r.status, 200);
    }
    await exportArchive(daemonSrc.store, arcDir);
    exportTombstoneLog(daemonSrc.store, tombFile);

    const tail = [599, 600].map((i) => ({ sourceEventId: `message:c16_${i}`, kind: 'chat.user', actor: 'user', body: `scale body ${i}`, occurredAt: '2026-12-25T01:00:00.000Z', sensitivity: 'private' }));
    assert.equal((await reqJson(daemonSrc.url, 'POST', '/v1/sync/events', syncSrc, { sourceId: 'kith_local', events: tail })).status, 200);

    const srcInfo = daemonSrc.store.getDatasetInfo();
    kithStore.outbox.setLineageState({ datasetId: srcInfo.datasetId, epoch: srcInfo.epoch, generationId: srcInfo.generationId, cursorSeq: 600 });

    const raw = new DatabaseSync(dbPath);
    raw.exec('BEGIN IMMEDIATE;');
    const insMsg = raw.prepare(`INSERT INTO messages (id, session_id, scope_id, role, content, created_at) VALUES (?, 's1', 'main', 'user', ?, '2026-12-25T00:00:00.000Z')`);
    const insOut = raw.prepare(`INSERT INTO memory_outbox (source_event_id, entity_kind, entity_id, payload_json, attachments_json, status, attempts, created_at, acked_at, sensitivity) VALUES (?, 'message', ?, ?, '[]', 'acked', 0, '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:01.000Z', 'private')`);
    for (let i = 1; i <= 600; i += 1) {
      const id = `c16_${i}`;
      insMsg.run(id, `scale body ${i}`);
      insOut.run(`message:${id}`, id, JSON.stringify({ sourceEventId: `message:${id}`, kind: 'chat.user', actor: 'user', occurredAt: '2026-12-25T00:00:00.000Z', scrubbed: true }));
    }
    raw.exec('COMMIT;');
    raw.close();

    // Restore backup (598 events; c16_599 & c16_600 missing)
    importArchive(arcDir, dRest, { tombstoneLogPath: tombFile });
    daemonRest = await startMemoryDaemon({ dataDir: dRest, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
    const syncRest = daemonRest.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'kith_local' }, 'sync').token;

    // Step 1: Simulate check-events HTTP 503 failure during divergence -> persists check_pending across SQLite close & reopen!
    let failCheck = true;
    const flakyFetch = async (url, init) => {
      if (failCheck && String(url).includes('/v1/sync/check-events')) {
        return new Response(JSON.stringify({ error: 'simulated check outage', code: 'UNAVAILABLE' }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      }
      return globalThis.fetch(url, init);
    };
    const worker1 = new MemorySyncWorker({
      outbox: kithStore.outbox,
      client: new MemoryHttpClient({ baseUrl: daemonRest.url, secrets: { get: () => syncRest }, fetchImpl: flakyFetch }),
      artifacts: kithStore.artifacts,
      sourceId: 'kith_local',
    });
    const p1 = await worker1.pollChangesOnce();
    assert.equal(p1.generationChanged, true);
    assert.equal(worker1.getStatus().reconciliation.status, 'check_pending');
    assert.equal(worker1.getStatus().outboundPaused, true);

    // Close & reopen Kith SQLite to prove durable check_pending across process restart!
    kithStore.close();
    kithStore = null;
    kithReopened = createSqliteStorage(dbPath, kithDir);
    let checkCalls = 0;
    const countingFetch = async (url, init) => {
      if (String(url).includes('/v1/sync/check-events')) checkCalls += 1;
      return globalThis.fetch(url, init);
    };
    const worker2 = new MemorySyncWorker({
      outbox: kithReopened.outbox,
      client: new MemoryHttpClient({ baseUrl: daemonRest.url, secrets: { get: () => syncRest }, fetchImpl: countingFetch }),
      artifacts: kithReopened.artifacts,
      sourceId: 'kith_local',
    });
    assert.equal(worker2.getStatus().reconciliation.status, 'check_pending', 'Status must survive restart as check_pending (NEVER clean)');
    assert.equal(worker2.getStatus().outboundPaused, true);

    // Step 2: Server recovers -> tick() checks all 600 events across 2 chunks (500 + 100) with ZERO HTTP 400 -> gap_detected (2 missing)!
    failCheck = false;
    await worker2.tick();
    assert.equal(checkCalls, 2, '600 events must chunk cleanly into 2 requests (500 + 100)');
    const stFinal = worker2.getStatus();
    assert.equal(stFinal.reconciliation.status, 'gap_detected');
    assert.equal(stFinal.outboundPaused, true);
    assert.deepEqual(new Set(stFinal.reconciliation.missingEventIds), new Set(['message:c16_599', 'message:c16_600']));

    return '600 confirmed events chunked cleanly (0 HTTP 400) + durable check_pending survived restart and recovered to gap_detected (2 missing)';
  } finally {
    kithStore?.close();
    kithReopened?.close();
    await daemonSrc.stop();
    if (daemonRest) await daemonRest.stop();
  }
}

// ---------------------------------------------------------------------------
// 17. Wave 2 P1 #1 — Archive scrub of forgotten subject, subject_key, and action_key
// ---------------------------------------------------------------------------
async function check17P1ArchiveScrubForgottenSubjects() {
  const dir = mkDir('c17-mem');
  const arcDir = mkDir('c17-arc');
  const owner = 'owner_c17';
  const store = new MemoryCoreStore(dir);
  try {
    const [ev] = store.appendEvents(owner, 'kith_local', [{
      sourceEventId: 'c17:1', kind: 'chat.user', actor: 'user',
      body: '以后禁止发布 FORGET_TOPIC_C17 机密内容',
      occurredAt: '2026-12-26T04:00:00.000Z', context: { workId: 'main' },
    }]);
    const mem = store.createMemory(owner, {
      memoryId: 'mem_c17_secret', kind: 'fact',
      subjectKey: 'topic:FORGET_TOPIC_C17:global',
      subject: 'FORGET_TOPIC_C17 敏感标题',
      value: 'FORGET_TOPIC_C17 敏感正文',
      appliesTo: 'global', basis: 'user_explicit', generatorVersion: 'v1',
      validFrom: '2026-12-26T04:00:00.000Z', sourceEventIds: [ev.eventId],
    });
    assert.ok(mem.memoryId);

    store.forgetSource(owner, { targetKind: 'event', targetId: ev.eventId, operationId: 'op_c17_forget' });
    await exportArchive(store, arcDir);

    for (const file of ['events.jsonl', 'memories.jsonl', 'constraints.jsonl', 'tombstones.jsonl']) {
      const content = fs.readFileSync(path.join(arcDir, file), 'utf8');
      assert.equal(content.includes('FORGET_TOPIC_C17'), false, `${file} leaked FORGET_TOPIC_C17`);
    }
    const snap = new DatabaseSync(path.join(arcDir, 'snapshot.db'), { readOnly: true });
    try {
      const dump = JSON.stringify({
        events: snap.prepare('SELECT * FROM events').all(),
        memories: snap.prepare('SELECT * FROM memories').all(),
        constraints: snap.prepare('SELECT * FROM constraints').all(),
      });
      assert.equal(dump.includes('FORGET_TOPIC_C17'), false, 'snapshot.db leaked FORGET_TOPIC_C17');
    } finally {
      snap.close();
    }

    const py = runPy(['verify', arcDir, '--json']);
    assert.equal(py.status, 0);
    assert.equal(py.data.ok, true);

    return '0 occurrences of FORGET_TOPIC_C17 in memories.jsonl, constraints.jsonl, snapshot.db + Python verify PASS';
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------------------
// 18. Wave 2 P1 #2 — All 6 ingestion permutations of 3-change preference consolidation
// ---------------------------------------------------------------------------
async function check18P1SixPermutationConsolidation() {
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const owner = 'owner_c18';
  const sup = { ownerId: owner, role: 'supervisor-reader' };
  const events = [
    { sourceEventId: 'c18:A', kind: 'chat.user', actor: 'user', body: '我偏好用中文简洁风格回复', occurredAt: '2025-01-01T00:00:00.000Z', context: { workId: 'main' } },
    { sourceEventId: 'c18:B', kind: 'chat.user', actor: 'user', body: '我偏好用日文礼貌风格回复', occurredAt: '2025-06-01T00:00:00.000Z', context: { workId: 'main' } },
    { sourceEventId: 'c18:C', kind: 'chat.user', actor: 'user', body: '我偏好用英文直接风格回复', occurredAt: '2026-01-01T00:00:00.000Z', context: { workId: 'main' } },
  ];

  for (const perm of perms) {
    const store = new MemoryCoreStore(mkDir(`c18-p${perm.join('')}`));
    const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor() });
    const query = new MemoryQueryEngine(store);
    try {
      for (const idx of perm) {
        store.appendEvents(owner, 'kith_local', [events[idx]], { ingestMode: 'backfill' });
        await worker.extractPendingForOwner(owner);
      }
      const active = store.db.prepare(`SELECT * FROM memories WHERE owner_id = ? AND kind = 'preference' AND status = 'active' AND recorded_to IS NULL`).all(owner);
      assert.equal(active.length, 1, `perm ${perm} must have 1 active claim`);
      assert.match(active[0].value, /英文直接/);
      assert.equal(active[0].valid_from, '2026-01-01T00:00:00.000Z');
      assert.equal(active[0].valid_to, null);

      const sA = query.recall({ query: '风格回复', asOf: '2025-03-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory');
      const sB = query.recall({ query: '风格回复', asOf: '2025-08-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory');
      const sC = query.recall({ query: '风格回复', asOf: '2026-03-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory');
      assert.equal(sA.length, 1); assert.match(sA[0].text, /中文简洁/);
      assert.equal(sB.length, 1); assert.match(sB[0].text, /日文礼貌/);
      assert.equal(sC.length, 1); assert.match(sC[0].text, /英文直接/);
    } finally {
      store.close();
    }
  }

  // Also verify A -> B -> A reconfirmation across all 6 permutations + mixed live(1,3)/backfill(2)
  const abaEvents = [
    { sourceEventId: 'c18aba:1', kind: 'chat.user', actor: 'user', body: '我偏好用中文简洁风格回复', occurredAt: '2025-01-01T00:00:00.000Z', context: { workId: 'main' } },
    { sourceEventId: 'c18aba:2', kind: 'chat.user', actor: 'user', body: '我偏好用日文礼貌风格回复', occurredAt: '2025-06-01T00:00:00.000Z', context: { workId: 'main' } },
    { sourceEventId: 'c18aba:3', kind: 'chat.user', actor: 'user', body: '我偏好用中文简洁风格回复', occurredAt: '2026-01-01T00:00:00.000Z', context: { workId: 'main' } },
  ];
  for (const perm of perms) {
    const store = new MemoryCoreStore(mkDir(`c18-aba-${perm.join('')}`));
    const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor() });
    const query = new MemoryQueryEngine(store);
    try {
      for (const idx of perm) {
        store.appendEvents(owner, 'kith_local', [abaEvents[idx]], { ingestMode: perm.join('') === '021' && idx !== 1 ? 'live' : 'backfill' });
        await worker.extractPendingForOwner(owner);
      }
      const cur = query.recall({ query: '风格回复' }, sup).items.filter((i) => i.targetKind === 'memory');
      assert.equal(cur.length, 1, `ABA perm ${perm} must have 1 active memory`);
      assert.match(cur[0].text, /中文简洁/, `ABA perm ${perm} current must be 中文简洁`);
      assert.match(query.recall({ query: '风格回复', asOf: '2025-03-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory')[0].text, /中文简洁/);
      assert.match(query.recall({ query: '风格回复', asOf: '2025-08-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory')[0].text, /日文礼貌/);
      assert.match(query.recall({ query: '风格回复', asOf: '2026-03-01T00:00:00.000Z' }, sup).items.filter((i) => i.targetKind === 'memory')[0].text, /中文简洁/);
    } finally {
      store.close();
    }
  }
  return 'all 6 permutations of A->B->C AND A->B->A (incl. live 1,3 + backfill 2) converged to exact active & asOf slices';
}

// ---------------------------------------------------------------------------
// 19. Wave 2 P1 #3 — Append-only bitemporal (asOf, knownAt) immutability
// ---------------------------------------------------------------------------
async function check19P1BitemporalKnownAtImmutability() {
  const store = new MemoryCoreStore(mkDir('c19-mem'));
  const worker = new MemoryJobWorker({ store, extractor: new RuleBasedMemoryExtractor() });
  const query = new MemoryQueryEngine(store);
  const owner = 'owner_c19';
  const sup = { ownerId: owner, role: 'supervisor-reader' };
  try {
    store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c19:A', kind: 'decision', actor: 'user', body: '我决定主库采用 MySQL', occurredAt: '2025-01-01T00:00:00.000Z', context: { workId: 'main' } },
      { sourceEventId: 'c19:C', kind: 'decision', actor: 'user', body: '我决定主库采用 SQLite', occurredAt: '2026-01-01T00:00:00.000Z', context: { workId: 'main' } },
    ]);
    await worker.extractPendingForOwner(owner);

    await new Promise((r) => setTimeout(r, 20));
    const T1 = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 20));

    const beforeT1 = query.recall({ query: '主库', asOf: '2025-08-01T00:00:00.000Z', knownAt: T1 }, sup).items.filter((i) => i.targetKind === 'memory');
    assert.equal(beforeT1.length, 1);
    assert.match(beforeT1[0].text, /MySQL/);

    // Backfill 2025-06 B at T2 > T1
    store.appendEvents(owner, 'kith_local', [
      { sourceEventId: 'c19:B', kind: 'decision', actor: 'user', body: '我决定主库采用 PostgreSQL', occurredAt: '2025-06-01T00:00:00.000Z', context: { workId: 'main' } },
    ], { ingestMode: 'backfill' });
    await worker.extractPendingForOwner(owner);
    await new Promise((r) => setTimeout(r, 20));
    const T2 = new Date().toISOString();

    const afterT1 = query.recall({ query: '主库', asOf: '2025-08-01T00:00:00.000Z', knownAt: T1 }, sup).items.filter((i) => i.targetKind === 'memory');
    assert.equal(afterT1.length, 1);
    assert.match(afterT1[0].text, /MySQL/, 'Fixed (asOf=2025-08, knownAt=T1) MUST remain A after backfill');

    const afterT2 = query.recall({ query: '主库', asOf: '2025-08-01T00:00:00.000Z', knownAt: T2 }, sup).items.filter((i) => i.targetKind === 'memory');
    assert.equal(afterT2.length, 1);
    assert.match(afterT2[0].text, /PostgreSQL/, '(asOf=2025-08, knownAt=T2) must reflect backfilled B');

    return 'fixed (asOf=2025-08-01, knownAt=T1) stayed MySQL across backfill while knownAt=T2 returned PostgreSQL';
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------------------
// 20. Wave 2 P1 #4 — Scoped --project + --limit catchup safety
// ---------------------------------------------------------------------------
async function check20P1ScopedAndLimitedCatchup() {
  const workDir = mkDir('c20-work');
  const dSrc = mkDir('c20-src');
  const arcDir = mkDir('c20-arc');
  const dRest = mkDir('c20-rest');
  const codexRoot = path.join(workDir, 'codex');
  fs.mkdirSync(codexRoot, { recursive: true });
  const fA = path.join(codexRoot, 'projA.jsonl');
  const fB = path.join(codexRoot, 'projB.jsonl');
  const stateFile = path.join(workDir, 'state.json');
  const envSrc = path.join(workDir, 'src.env');
  const envRest = path.join(workDir, 'rest.env');
  const tombFile = path.join(workDir, 'tomb.jsonl');
  const owner = 'owner_c20';

  const daemonSrc = await startMemoryDaemon({ dataDir: dSrc, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  let daemonRest;
  try {
    const cxSrc = daemonSrc.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local' }, 'cx').token;
    fs.writeFileSync(envSrc, `MEMORY_CLIENT_CODEX_TOKEN=${cxSrc}\n`, { mode: 0o600 });

    const mA = JSON.stringify({ type: 'session_meta', payload: { session_id: 's_pA', cwd: '/Users/dev/projA' } });
    const mB = JSON.stringify({ type: 'session_meta', payload: { session_id: 's_pB', cwd: '/Users/dev/projB' } });
    const aBase = codexMsgLine({ timestamp: '2026-12-20T01:00:00.000Z', role: 'user', id: 'a0', text: 'projA base' });
    const bBase = codexMsgLine({ timestamp: '2026-12-20T01:05:00.000Z', role: 'user', id: 'b0', text: 'projB base' });
    fs.writeFileSync(fA, [mA, aBase].join('\n') + '\n');
    fs.writeFileSync(fB, [mB, bBase].join('\n') + '\n');

    assert.equal((await runSyncCli(['--apply', '--harness', 'codex', '--base-url', daemonSrc.url, '--env-file', envSrc, '--state-file', stateFile, '--codex-root', codexRoot], { HOME: workDir })).status, 0);
    await exportArchive(daemonSrc.store, arcDir);
    exportTombstoneLog(daemonSrc.store, tombFile);

    // Add 2 post-backup events per project and sync to src
    const a1 = codexMsgLine({ timestamp: '2026-12-20T02:00:00.000Z', role: 'user', id: 'a1', text: 'projA missing 1' });
    const a2 = codexMsgLine({ timestamp: '2026-12-20T02:01:00.000Z', role: 'user', id: 'a2', text: 'projA missing 2' });
    const b1 = codexMsgLine({ timestamp: '2026-12-20T02:05:00.000Z', role: 'user', id: 'b1', text: 'projB missing 1' });
    const b2 = codexMsgLine({ timestamp: '2026-12-20T02:06:00.000Z', role: 'user', id: 'b2', text: 'projB missing 2' });
    fs.writeFileSync(fA, [mA, aBase, a1, a2].join('\n') + '\n');
    fs.writeFileSync(fB, [mB, bBase, b1, b2].join('\n') + '\n');
    assert.equal((await runSyncCli(['--apply', '--harness', 'codex', '--base-url', daemonSrc.url, '--env-file', envSrc, '--state-file', stateFile, '--codex-root', codexRoot], { HOME: workDir })).status, 0);
    const origGenId = daemonSrc.store.getDatasetInfo().generationId;

    // Restore older backup (4 events missing: a1, a2, b1, b2)
    importArchive(arcDir, dRest, { tombstoneLogPath: tombFile });
    daemonRest = await startMemoryDaemon({ dataDir: dRest, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
    const cxRest = daemonRest.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local' }, 'cx2').token;
    fs.writeFileSync(envRest, `MEMORY_CLIENT_CODEX_TOKEN=${cxRest}\n`, { mode: 0o600 });

    // Scoped + limited catchup: ONLY 1 event sent, global state.lineage NOT advanced!
    const scoped = await runSyncCli([
      '--reconcile-catchup', '--apply', '--harness', 'codex', '--project', 'projA', '--limit', '1',
      '--base-url', daemonRest.url, '--env-file', envRest, '--state-file', stateFile, '--codex-root', codexRoot,
    ], { HOME: workDir });
    assert.equal(scoped.status, 0, scoped.stderr);
    const scopedJson = JSON.parse(scoped.stdout);
    assert.equal(scopedJson.results.reduce((s, r) => s + r.sent, 0), 1);
    assert.equal(scopedJson.truncatedByLimit, true);
    assert.equal(scopedJson.lineageAdvanced, false);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lineage.generationId, origGenId);

    // Subsequent unfiltered catchup replays remaining 3 events (a2, b1, b2) cleanly!
    const full = await runSyncCli([
      '--reconcile-catchup', '--apply', '--harness', 'codex',
      '--base-url', daemonRest.url, '--env-file', envRest, '--state-file', stateFile, '--codex-root', codexRoot,
    ], { HOME: workDir });
    assert.equal(full.status, 0, full.stderr);
    assert.equal(JSON.parse(full.stdout).results.reduce((s, r) => s + r.sent, 0), 3);
    for (const sid of ['codex:s_pA:id:a1:user', 'codex:s_pA:id:a2:user', 'codex:s_pB:id:b1:user', 'codex:s_pB:id:b2:user']) {
      assert.ok(daemonRest.store.db.prepare('SELECT 1 FROM events WHERE source_event_id = ?').get(sid), `missing ${sid}`);
    }

    return '--project projA --limit 1 sent 1 event without advancing global lineage; unfiltered catchup replayed remaining 3 events';
  } finally {
    await daemonSrc.stop();
    if (daemonRest) await daemonRest.stop();
  }
}

// ---------------------------------------------------------------------------
// 21. Wave 2 P1 #5 — Catchup preserves unresolved pendingConflicts (exit 2, no lineage advance)
// ---------------------------------------------------------------------------
async function check21P1CatchupPreservesPendingConflicts() {
  const workDir = mkDir('c21-work');
  const dSrc = mkDir('c21-src');
  const arcDir = mkDir('c21-arc');
  const dRest = mkDir('c21-rest');
  const codexRoot = path.join(workDir, 'codex');
  const agyRoot = path.join(workDir, 'agy');
  fs.mkdirSync(codexRoot, { recursive: true });
  fs.mkdirSync(agyRoot, { recursive: true });
  const confFile = path.join(codexRoot, 'c21.jsonl');
  const stateFile = path.join(workDir, 'state.json');
  const envSrc = path.join(workDir, 'src.env');
  const envRest = path.join(workDir, 'rest.env');
  const tombFile = path.join(workDir, 'tomb.jsonl');
  const owner = 'owner_c21';

  const daemonSrc = await startMemoryDaemon({ dataDir: dSrc, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
  let daemonRest;
  try {
    const cxSrc = daemonSrc.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local' }, 'cx').token;
    const agySrc = daemonSrc.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'agy_local' }, 'agy').token;
    fs.writeFileSync(envSrc, `MEMORY_CLIENT_CODEX_TOKEN=${cxSrc}\nMEMORY_CLIENT_AGY_TOKEN=${agySrc}\n`, { mode: 0o600 });

    daemonSrc.store.appendEvents(owner, 'codex_local', [{
      sourceEventId: 'codex:s_c21:id:c1:user', kind: 'chat.user', actor: 'user',
      body: 'SERVER_C21_BODY', occurredAt: '2026-12-20T01:00:00.000Z',
      context: { conversationId: 's_c21', originMessageId: 'c1', workId: 'main' },
    }]);
    await exportArchive(daemonSrc.store, arcDir);
    exportTombstoneLog(daemonSrc.store, tombFile);

    const meta = JSON.stringify({ type: 'session_meta', payload: { session_id: 's_c21', cwd: '/Users/dev/c21' } });
    const l1 = codexMsgLine({ timestamp: '2026-12-20T01:00:00.000Z', role: 'user', id: 'c1', text: 'LOCAL_CONFLICT_C21_BODY' });
    const l2 = codexMsgLine({ timestamp: '2026-12-20T02:00:00.000Z', role: 'user', id: 'c2', text: 'CLEAN_C21_EVENT' });
    fs.writeFileSync(confFile, [meta, l1, l2].join('\n') + '\n');

    const init = await runSyncCli([
      '--apply', '--harness', 'all', '--base-url', daemonSrc.url,
      '--env-file', envSrc, '--state-file', stateFile, '--codex-root', codexRoot, '--agy-root', agyRoot,
    ], { HOME: workDir });
    assert.equal(init.status, 2);
    const stBefore = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stBefore.pendingConflicts.length, 1);
    const origGenId = stBefore.lineage.generationId;

    importArchive(arcDir, dRest, { tombstoneLogPath: tombFile });
    daemonRest = await startMemoryDaemon({ dataDir: dRest, port: 0, disableAutoExtract: true, registerSignalHandlers: false });
    const cxRest = daemonRest.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'codex_local' }, 'cx2').token;
    const agyRest = daemonRest.authStore.issueToken({ ownerId: owner, role: 'harness-client', sourceId: 'agy_local' }, 'agy2').token;
    fs.writeFileSync(envRest, `MEMORY_CLIENT_CODEX_TOKEN=${cxRest}\nMEMORY_CLIENT_AGY_TOKEN=${agyRest}\n`, { mode: 0o600 });

    const catchup = await runSyncCli([
      '--reconcile-catchup', '--apply', '--harness', 'all', '--base-url', daemonRest.url,
      '--env-file', envRest, '--state-file', stateFile, '--codex-root', codexRoot, '--agy-root', agyRoot,
    ], { HOME: workDir });
    assert.equal(catchup.status, 2, 'Unresolved pendingConflict must exit 2');
    const cJson = JSON.parse(catchup.stdout);
    assert.equal(cJson.ok, false);
    assert.equal(cJson.lineageAdvanced, false);
    assert.equal(cJson.pendingConflicts.length, 1);
    assert.equal(cJson.pendingConflicts[0].sourceEventId, 'codex:s_c21:id:c1:user');
    assert.ok(daemonRest.store.db.prepare('SELECT 1 FROM events WHERE source_event_id = ?').get('codex:s_c21:id:c2:user'));
    const stAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stAfter.pendingConflicts.length, 1);
    assert.equal(stAfter.lineage.generationId, origGenId);

    return 'missing c2 replayed while unresolved c1 conflict preserved (ok=false, exit 2, global lineage unadvanced)';
  } finally {
    await daemonSrc.stop();
    if (daemonRest) await daemonRest.stop();
  }
}

async function check22ModeAwareGatewayReadiness() {
  const dir = mkDir('c22-mode-switch');
  const gwA = path.join(dir, 'gw-a');
  const gwB = path.join(dir, 'gw-b');
  for (const g of [gwA, gwB]) {
    fs.mkdirSync(path.join(g, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(g, 'scripts', 'sync-workstreams.sh'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  }
  const wsDir = path.join(dir, 'workspace');
  let execCalls = 0;
  let verifyCalls = 0;
  let probeOk = true;
  const fakeClient = {
    registerWork: async (i) => ({ ok: true, workId: i.workId, alias: i.alias }),
    probeMcp: async (auth) => {
      verifyCalls += 1;
      return probeOk
        ? { ok: true, viaGateway: true, tools: ['memory_recall', 'memory_source', 'memory_timeline'], toolCount: 3, roleKey: `work:${auth.workSlug}`, checkedAt: new Date().toISOString() }
        : { ok: false, viaGateway: true, tools: [], toolCount: 0, roleKey: `work:${auth.workSlug}`, error: 'gw-b missing route', checkedAt: new Date().toISOString() };
    },
    recall: async () => ({ items: [], recentUnextractedEvents: [], suppressedStaleMemoryIds: [], committedSeq: 1, indexedThrough: 1, extractedThrough: 1, indexLagSeq: 0, tailScanned: false, engineStatus: 'ok', degraded: false }),
  };
  const mkSync = (opts) => new WorkstreamGatewaySync({ rootDir: dir, workspaceDir: wsDir, client: fakeClient, secrets: { get: () => undefined, reload: () => {} }, execFileImpl: async () => { execCalls += 1; return { stdout: '', stderr: '' }; }, ...opts });
  const targetV1 = { slug: 'csdn-ops', workId: 'work_csdn_v1', title: 'CSDN', status: 'active' };
  const targetV2 = { slug: 'csdn-ops', workId: 'work_csdn_v2', title: 'CSDN', status: 'active' };

  const direct = mkSync({ gatewayRoot: gwA, memoryBaseUrl: 'http://127.0.0.1:3195', gatewayEnabled: false });
  assert.equal((await direct.syncAll([targetV1])).results[0].state, 'skipped_direct');

  const syncA = mkSync({ gatewayRoot: gwA, gatewayUrl: 'http://127.0.0.1:3000', memoryBaseUrl: 'http://127.0.0.1:3195', gatewayEnabled: true });
  assert.deepEqual(syncA.getUnreadyActiveWorkstreams([targetV1]), [{ slug: 'csdn-ops', state: 'skipped_direct' }]);
  assert.equal((await syncA.retryPending([targetV1])).ok, true);
  assert.equal(execCalls, 1);
  assert.equal(verifyCalls, 1);

  // Unchanged restart runs lightweight read probe only (0 sync-workstreams.sh calls)
  assert.equal((await syncA.retryPending([targetV1])).ok, true);
  assert.equal(execCalls, 1);
  assert.equal(verifyCalls, 2);

  // Same slug + changed workId flags work_id_changed and re-syncs
  assert.deepEqual(syncA.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'work_id_changed' }]);
  assert.equal((await syncA.retryPending([targetV2])).ok, true);
  assert.equal(execCalls, 2);

  // Switch Gateway A -> Gateway B (probe fails) -> stays unready (failed)
  probeOk = false;
  const syncB = mkSync({ gatewayRoot: gwB, gatewayUrl: 'http://127.0.0.1:4000', memoryBaseUrl: 'http://127.0.0.1:3195', gatewayEnabled: true });
  assert.deepEqual(syncB.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'gateway_changed' }]);
  assert.equal((await syncB.retryPending([targetV2])).ok, false);
  assert.deepEqual(syncB.getUnreadyActiveWorkstreams([targetV2]), [{ slug: 'csdn-ops', state: 'failed' }]);
  return 'direct->gwA, unchanged probe-only, workId change, and gwA->gwB fail-closed verified';
}

async function check23TokenPrefixDisjoint() {
  const dir = mkDir('c23-token-prefix');
  const { AuthStore } = await memImport('auth-store.js');
  const { sha256Hex } = await memImport('tokenizer.js');
  const authStore = new AuthStore(dir);
  const fresh = authStore.issueToken({ ownerId: 'owner_default', role: 'supervisor-reader' }, 'fresh');
  assert.equal(fresh.token.startsWith('kms_s_'), true);
  const colliding = 'kms_g_legacyStaticGateCollision1234567';
  const rawTokens = JSON.parse(fs.readFileSync(authStore.filePath, 'utf8'));
  rawTokens.tokens.push({
    id: 'tok_legacy_gate_collision',
    tokenHash: sha256Hex(colliding),
    tokenPrefix: colliding.slice(0, 10),
    auth: { ownerId: 'owner_default', role: 'supervisor-reader' },
    label: 'legacy-gate-collision',
    createdAt: new Date().toISOString(),
  });
  fs.writeFileSync(authStore.filePath, JSON.stringify(rawTokens, null, 2) + '\n', { mode: 0o600 });
  const daemon = await startMemoryDaemon({ dataDir: dir, port: 0, tokensFile: authStore.filePath });
  try {
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    assert.equal((await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${fresh.token}` } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${colliding}` } })).status, 200);
    const syncTok = authStore.issueToken({ ownerId: 'owner_default', role: 'sync-writer', sourceId: 'kith' }, 'sync');
    const opened = await (await fetch(`${baseUrl}/v1/contexts/open`, {
      method: 'POST', headers: { Authorization: `Bearer ${syncTok.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ principalId: 'kith:main', scopes: ['*'], sensitivities: ['public', 'private'], canWrite: false }),
    })).json();
    await fetch(`${baseUrl}/v1/grants/revoke`, {
      method: 'POST', headers: { Authorization: `Bearer ${syncTok.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grantId: opened.grant.grantId }),
    });
    const rev = await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${opened.grant.token}` } });
    assert.equal(rev.status, 401);
    assert.equal((await rev.json()).code, 'GRANT_REVOKED');
    return 'kms_s_ disjoint prefix, legacy kms_g_ static 200, revoked grant 401 GRANT_REVOKED';
  } finally {
    await daemon.stop();
  }
}

async function check24RecallGateAndCjkTokens() {
  const dir = mkDir('c24-recall-real');
  const daemon = await startMemoryDaemon({ dataDir: dir, port: 0, cognitionMode: 'rule_only', pollIntervalMs: 600_000, registerSignalHandlers: false });
  try {
    const owner = 'owner_c24';
    const syncTok = daemon.authStore.issueToken({ ownerId: owner, role: 'sync-writer', sourceId: 'src_c24' }, 'sync').token;
    const supTok = daemon.authStore.issueToken({ ownerId: owner, role: 'supervisor-reader' }, 'sup').token;
    const now = new Date('2026-12-27T12:00:00.000Z');
    const ev7d = new Date(now.getTime() - 7 * 86_400_000).toISOString();
    const ev63d = new Date(now.getTime() - 63 * 86_400_000).toISOString();
    await fetch(`${daemon.url}/v1/sync/events`, {
      method: 'POST', headers: { Authorization: `Bearer ${syncTok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: 'src_c24',
        events: [
          { sourceEventId: 'c24_7d', kind: 'chat.user', actor: 'user', body: '完成 CSDN 排版校验，下一步补封面。', occurredAt: ev7d, sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_int', kind: 'chat.user', actor: 'user', body: '完成候选人张三的技术面试评估。', occurredAt: ev7d, sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_w1', kind: 'chat.user', actor: 'user', body: '今天天气晴朗。', occurredAt: new Date(now.getTime() - 1 * 86_400_000).toISOString(), sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_w2', kind: 'chat.user', actor: 'user', body: '午饭吃了牛肉面。', occurredAt: new Date(now.getTime() - 2 * 86_400_000).toISOString(), sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_w3', kind: 'chat.user', actor: 'user', body: '昨晚下雨降温。', occurredAt: new Date(now.getTime() - 3 * 86_400_000).toISOString(), sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_w4', kind: 'chat.user', actor: 'user', body: '午饭清蒸鱼。', occurredAt: new Date(now.getTime() - 4 * 86_400_000).toISOString(), sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_w5', kind: 'chat.user', actor: 'user', body: '明天天气多云。', occurredAt: new Date(now.getTime() - 5 * 86_400_000).toISOString(), sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_w6', kind: 'chat.user', actor: 'user', body: '午饭粤菜早茶。', occurredAt: new Date(now.getTime() - 6 * 86_400_000).toISOString(), sensitivity: 'public', context: { workId: 'main' } },
          { sourceEventId: 'c24_63d', kind: 'chat.user', actor: 'user', body: '接着做上周任务，退税已经全部完成。', occurredAt: ev63d, sensitivity: 'public', context: { workId: 'main' } },
        ],
      }),
    });
    const client = new MemoryHttpClient({ baseUrl: daemon.url, secrets: { get: (k) => (k === 'MEMORY_SUPERVISOR_TOKEN' ? supTok : undefined) } });
    let rpcs = 0;
    const bridge = new MemoryRecallBridge({
      client: {
        recall: async (req, opts) => { rpcs += 1; return client.recall(req, { role: 'supervisor' }, { signal: opts?.signal }); },
        timeline: async (req, opts) => { rpcs += 1; return client.timeline(req, { role: 'supervisor' }, { signal: opts?.signal }); },
      },
      getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true }),
      now: () => now,
    });
    assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'c24', query: '你好呀' }), null);
    assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'c24', query: '谢谢啦' }), null);
    assert.equal(await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'c24', query: '继续', isWarmSession: true }), null);
    assert.equal(rpcs, 0);
    const block = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'c24', query: '接着做上周任务', isWarmSession: false });
    assert.ok(block && block.includes('CSDN 排版校验') && !block.includes('退税'));
    const intBlock = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'c24_int', query: '上周面试', isWarmSession: false });
    assert.ok(intBlock && intBlock.includes('张三的技术面试') && !intBlock.includes('牛肉面'));
    const zhTokens = estimateTokenCount('这是一段中文测试文本');
    assert.equal(zhTokens, 15);
    return `modal/warm skipped (0 RPC), last-week hit 7d task & excluded 63d literal, 上周面试 hit interview, CJK tokens=${zhTokens}`;
  } finally {
    await daemon.stop();
  }
}

const CHECKS = [
  ['1. P0 #1 (Parent Delegation Fail-Closed & Standalone Schedule)', check1P0ParentFailClosed],
  ['2. P0 #2 (Empty Sensitivity Intersection 403 & [] Deny-All)', check2P0EmptySensitivity],
  ['3. P0 #3 (Provenance, Shadow Proposal, memory_correct & CaptureOwner)', check3P0ProvenanceAndCaptureOwner],
  ['4. P0 #4 (/v1/sync/events Isolation & 100% Local Execution Verdicts)', check4P0LocalVerdicts],
  ['5. P0 #5 (Multi-Source Forget Quarantine, Archive & Python Reader)', check5P0MultiSourceForget],
  ['6. P0 #6 (Same-Turn Isolation, Mirror Tombstone & Dedup Safety)', check6P0IdentityAndDedup],
  ['7. P1 #7 (Bitemporal Ordering & INVALID_TEMPORAL_INTERVAL)', check7P1BitemporalOrdering],
  ['8. P1 #8 (Restore Gap Reconciliation: Kith + Memory + Codex Collector)', check8P1RestoreGapReconciliation],
  ['9. P1 #9 (Real Forked Worker Execution Lineage Across Reopen & Sync)', check9P1WorkerExecutionLineage],
  ['10. P1 #10 (Local Constraints Authenticated Web API, Audit & Unblock)', check10P1LocalConstraintsManagement],
  ['11. 6054fec (site_credential_mount Non-Bypassable Under allowAll)', check11SiteCredentialMount],
  ['12. Wave1 P0 #1 (Main Private activeConstraints Isolation & Unrelated Query Filter)', check12P0ActiveConstraintsIsolation],
  ['13. Wave1 P0 #2 (Unified MemoryGrant Live Revocation Across All 3 Channels)', check13P0UnifiedMemoryGrantRevocation],
  ['14. Wave1 P0 #3 (Multi-Level Nesting Main -> A -> B Direct-Parent Binding)', check14P0MultiLevelNesting],
  ['15. Wave1 P0 #4 (Incomplete-ID Anti-Resurrection & Independent Message Preservation)', check15P0TombstoneAntiResurrection],
  ['16. Wave1 P0 #5 (600 Check-Events Pagination & Durable check_pending Across Restart)', check16P0ScaleCheckEventsAndCheckPending],
  ['17. Wave2 P1 #1 (Archive Scrub of Forgotten subject / subject_key / action_key)', check17P1ArchiveScrubForgottenSubjects],
  ['18. Wave2 P1 #2 (All 6 Permutations of 3-Change Preference Consolidation)', check18P1SixPermutationConsolidation],
  ['19. Wave2 P1 #3 (Append-Only Bitemporal asOf + knownAt Immutability)', check19P1BitemporalKnownAtImmutability],
  ['20. Wave2 P1 #4 (Scoped --project + --limit Collector Catchup Safety)', check20P1ScopedAndLimitedCatchup],
  ['21. Wave2 P1 #5 (Catchup Preserves Unresolved pendingConflicts)', check21P1CatchupPreservesPendingConflicts],
  ['22. Mode-Aware Gateway Readiness (direct -> gateway re-sync)', check22ModeAwareGatewayReadiness],
  ['23. Disjoint Static Token Prefix (kms_s_) & Legacy Collision Fallback', check23TokenPrefixDisjoint],
  ['24. Recall Entry Gate & CJK-Aware Token Estimation', check24RecallGateAndCjkTokens],
];

let passed = 0;
let failed = 0;
const startedAt = Date.now();

try {
  console.log(`[memory-gate] Running ${CHECKS.length}-item Cross-Repo E2E Release Gate (temp: ${ROOT_TMP})`);
  for (const [name, fn] of CHECKS) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      passed += 1;
      console.log(`  PASS ${name} (${Date.now() - t0}ms) — ${detail}`);
    } catch (err) {
      failed += 1;
      console.error(`  FAIL ${name} (${Date.now() - t0}ms): ${err instanceof Error ? err.stack || err.message : String(err)}`);
    }
  }
} finally {
  fs.rmSync(ROOT_TMP, { recursive: true, force: true });
}

const elapsed = Date.now() - startedAt;
console.log(`[memory-gate] Summary: ${passed}/${CHECKS.length} passed, ${failed} failed (${elapsed}ms).`);
if (failed > 0) process.exit(1);
