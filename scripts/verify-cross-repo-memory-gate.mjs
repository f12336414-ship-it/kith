#!/usr/bin/env node
/**
 * Permanent 11-Item Cross-Repo Memory & Security E2E Release Gate.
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
  { createMemoryToolHandlers },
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
  kithImport('runtime/memory/memory-tool-handlers.js'),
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
    onVerifiedUserMessage: ({ text, scopeId }) => localConstraints.captureFromVerifiedUserTurn(text, { scopeId }),
  });

  const webChannel = new WebChannel(
    path.join(ROOT_DIR, 'web'),
    [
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
    // 1. Verified human chat captures CSDN publish constraint.
    await chatLane.sendMessage('以后 CSDN 不要自动发布', { scopeId: 'main' });

    const csdnTask = tasks.dispatchTask({ kind: 'workstream-step', project: 'csdn-ops', title: 'csdn step', payload: { autonomy: 'full' } }).task;
    store.tasks.claim(csdnTask);
    const activeCsdn = { task: csdnTask, resourceKeys: [], traceEvents: [], onLocksReleased() {} };
    allowAllGate.bindActiveTaskLookup((id) => (id === csdnTask.id ? activeCsdn : undefined));
    const csdnReq = toolReq('kith_action_reserve', { platform: 'csdn', account: 'me', actionType: 'publish', content: 'post' });
    assert.equal(guard.checkAction({ rule: 'publish', toolName: 'kith_action_reserve', scopeId: 'ws:csdn-ops', platform: 'csdn' })?.decision, 'ask');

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
];

let passed = 0;
let failed = 0;
const startedAt = Date.now();

try {
  console.log(`[memory-gate] Running 11-item Cross-Repo E2E Release Gate (temp: ${ROOT_TMP})`);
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
