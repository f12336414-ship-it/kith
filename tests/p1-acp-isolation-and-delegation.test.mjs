import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  computeNextPersonalMemoryDepth,
  provisionManagedAcpHome,
} from '../dist/adapters/engines/acp/acp-managed-home.js';
import { buildMinimalChildEnv } from '../dist/adapters/engines/acp/acp-launch.js';
import { createEngineFactory } from '../dist/adapters/engines/engine-factory.js';
import { MemoryDelegationClient } from '../dist/adapters/memory/memory-delegation-client.js';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { redactJson, redactSecrets } from '../dist/kernel/dlp.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import {
  DELEGATED_MEMORY_MCP_NAME,
  MemoryDelegationManager,
  deriveTaskDelegationPolicy,
  resolveDelegatedMcpUrl,
} from '../dist/runtime/memory/memory-delegation-manager.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';
import { MemorySyncWorker } from '../dist/runtime/memory/memory-sync-worker.js';
import { ChatLane } from '../dist/runtime/sessions/chat-lane.js';
import { executeWorkerTask } from '../dist/runtime/tasks/task-executors.js';
import { attachTaskMemoryDelegation } from '../dist/runtime/tasks/task-resources.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { createMemoryServiceWiring } from '../dist/wiring/memory-wiring.js';

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockDelegationServer(t, options = {}) {
  const requests = [];
  const grants = new Map();
  const streamKeys = new Set();
  let seq = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : {};
    const url = req.url || '/';
    requests.push({ method: req.method, url, auth: req.headers.authorization, body });

    if (options.handler) {
      const handled = await options.handler({ req, res, url, body, requests });
      if (handled) return;
    }

    if (url === '/v1/contexts/open') {
      seq += 1;
      const rootSessionId = `rs_${seq}`;
      const streamKey = body.captureStreamKey || `${body.principalId}:${rootSessionId}`;
      if (body.claimCapture) {
        if (streamKeys.has(streamKey)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Capture stream already claimed: ${streamKey}`, code: 'CAPTURE_OWNER_CONFLICT' }));
          return;
        }
        streamKeys.add(streamKey);
      }
      const grantId = `g_root_${seq}`;
      const expiresAt = new Date(Date.now() + (body.ttlSec ?? 3600) * 1000).toISOString();
      const grant = {
        grantId,
        token: `kms_g_root_secret_${seq}_tokenvalue`,
        mode: 'root',
        datasetId: 'ds_test',
        epoch: 1,
        generationId: 'gen_1',
        rootSessionId,
        contextId: `ctx_root_${seq}`,
        invocationId: `inv_root_${seq}`,
        parentGrantId: null,
        role: 'owner',
        allowedScopes: body.scopes ?? ['*'],
        allowedSensitivities: body.sensitivities ?? ['public', 'private'],
        allowedTools: body.tools ?? [],
        canWrite: Boolean(body.canWrite),
        canDelegate: Boolean(body.canDelegate),
        maxDepth: body.maxDepth ?? 2,
        expiresAt,
        audience: 'kith-memory-service',
      };
      grants.set(grantId, grant);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        context: {
          contextId: grant.contextId,
          rootSessionId,
          ownerId: body.ownerId || 'owner_default',
          principalId: body.principalId,
          compartment: body.compartment || 'main',
        },
        invocation: {
          invocationId: grant.invocationId,
          contextId: grant.contextId,
          rootSessionId,
          principalId: body.principalId,
          agentLabel: body.agentLabel,
          mode: 'root',
          captureRole: body.claimCapture ? 'owner' : 'delegate',
        },
        captureOwner: body.claimCapture
          ? {
              captureOwnerId: `co_${seq}`,
              ownerId: body.ownerId || 'owner_default',
              streamKey,
              principalId: body.principalId,
              rootSessionId,
              createdAt: new Date().toISOString(),
            }
          : null,
        grant,
      }));
      return;
    }

    if (url === '/v1/contexts/attach') {
      const parent = grants.get(body.parentGrantId);
      if (!parent) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Parent grant not found', code: 'PARENT_NOT_FOUND' }));
        return;
      }
      if (body.contextId && body.contextId !== parent.contextId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'contextId does not match parentGrant' }));
        return;
      }
      if (body.ttlSec !== undefined) {
        const reqExp = Date.now() + body.ttlSec * 1000;
        if (reqExp > Date.parse(parent.expiresAt)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Requested ttlSec exceeds parent grant expiration', code: 'GRANT_ESCALATION_DENIED' }));
          return;
        }
      }
      if (Boolean(body.canWrite) && !parent.canWrite) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cannot escalate canWrite beyond parent grant', code: 'GRANT_ESCALATION_DENIED' }));
        return;
      }
      for (const tool of body.tools ?? []) {
        if (!parent.allowedTools.includes(tool)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Tool "${tool}" exceeds parent grant policy`, code: 'GRANT_ESCALATION_DENIED' }));
          return;
        }
      }
      seq += 1;
      const grantId = `g_att_${seq}`;
      const expiresAt = body.ttlSec !== undefined
        ? new Date(Date.now() + body.ttlSec * 1000).toISOString()
        : parent.expiresAt;
      const grant = {
        grantId,
        token: `kms_g_attached_secret_${seq}_tokenvalue`,
        mode: 'attached',
        datasetId: 'ds_test',
        epoch: 1,
        generationId: 'gen_1',
        rootSessionId: parent.rootSessionId,
        contextId: parent.contextId,
        invocationId: `inv_att_${seq}`,
        parentGrantId: parent.grantId,
        role: 'attached',
        allowedScopes: body.scopes ?? parent.allowedScopes,
        allowedSensitivities: body.sensitivities ?? parent.allowedSensitivities,
        allowedTools: body.tools ?? parent.allowedTools,
        canWrite: Boolean(body.canWrite),
        canDelegate: Boolean(body.canDelegate),
        maxDepth: body.maxDepth ?? 0,
        expiresAt,
        audience: 'kith-memory-service',
      };
      grants.set(grantId, grant);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        context: { contextId: parent.contextId, rootSessionId: parent.rootSessionId },
        invocation: {
          invocationId: grant.invocationId,
          contextId: parent.contextId,
          parentInvocationId: body.parentInvocationId ?? null,
          principalId: body.principalId,
          agentLabel: body.agentLabel,
          mode: 'attached',
          captureRole: 'attached',
        },
        grant,
      }));
      return;
    }

    if (url === '/v1/contexts/fork') {
      const parent = grants.get(body.parentGrantId);
      if (!parent) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Parent grant not found', code: 'PARENT_NOT_FOUND' }));
        return;
      }
      if (body.parentContextId && body.parentContextId !== parent.contextId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'parentContextId does not match parentGrant' }));
        return;
      }
      if (body.ttlSec !== undefined) {
        const reqExp = Date.now() + body.ttlSec * 1000;
        if (reqExp > Date.parse(parent.expiresAt)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Requested ttlSec exceeds parent grant expiration', code: 'GRANT_ESCALATION_DENIED' }));
          return;
        }
      }
      if (Boolean(body.canWrite) && !parent.canWrite) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Cannot escalate canWrite beyond parent grant', code: 'GRANT_ESCALATION_DENIED' }));
        return;
      }
      for (const tool of body.tools ?? []) {
        if (!parent.allowedTools.includes(tool)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Tool "${tool}" exceeds parent grant policy`, code: 'GRANT_ESCALATION_DENIED' }));
          return;
        }
      }
      seq += 1;
      const grantId = `g_fork_${seq}`;
      const expiresAt = body.ttlSec !== undefined
        ? new Date(Date.now() + body.ttlSec * 1000).toISOString()
        : parent.expiresAt;
      const grant = {
        grantId,
        token: `kms_g_forked_secret_${seq}_tokenvalue`,
        mode: 'delegated',
        datasetId: 'ds_test',
        epoch: 1,
        generationId: 'gen_1',
        rootSessionId: parent.rootSessionId,
        contextId: `ctx_fork_${seq}`,
        invocationId: `inv_fork_${seq}`,
        parentGrantId: parent.grantId,
        role: 'delegate',
        allowedScopes: body.scopes ?? [],
        allowedSensitivities: body.sensitivities ?? ['public', 'private'],
        allowedTools: body.tools ?? [],
        canWrite: Boolean(body.canWrite),
        canDelegate: Boolean(body.canDelegate),
        maxDepth: body.maxDepth ?? 0,
        expiresAt,
        audience: 'kith-memory-service',
      };
      grants.set(grantId, grant);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        context: {
          contextId: grant.contextId,
          rootSessionId: parent.rootSessionId,
          parentContextId: parent.contextId,
          compartment: body.compartment ?? null,
        },
        invocation: {
          invocationId: grant.invocationId,
          contextId: grant.contextId,
          parentInvocationId: body.parentInvocationId ?? null,
          principalId: body.principalId,
          agentLabel: body.agentLabel,
          mode: 'delegated',
          captureRole: 'delegate',
        },
        grant,
      }));
      return;
    }

    if (url === '/v1/grants/revoke') {
      grants.delete(body.grantId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, grantId: body.grantId, revokedAt: new Date().toISOString() }));
      return;
    }

    if (url === '/v1/sync/events') {
      const results = (body.events || []).map((ev, idx) => ({
        sourceEventId: ev.sourceEventId,
        status: 'inserted',
        eventId: `evt_${idx + 1}`,
        seq: idx + 1,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        committedSeq: results.length,
        datasetId: 'ds_test',
        epoch: 1,
        generationId: 'gen_1',
        results,
      }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

test('ACP managed home isolates codex and custom presets, links only authCheckFiles, and increments PERSONAL_MEMORY_DEPTH', async (t) => {
  const ws = makeTmpDir(t, 'kith-p1-ws-');
  const fakeRealHome = makeTmpDir(t, 'kith-p1-home-');

  // Seed user real HOME with auth + personal MCP/instruction configs that must NEVER be inherited.
  fs.mkdirSync(path.join(fakeRealHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeRealHome, '.codex', 'auth.json'), JSON.stringify({ token: 'codex-auth-ok' }), 'utf8');
  fs.writeFileSync(path.join(fakeRealHome, '.codex', 'config.toml'), '[mcp_servers.personal_memory]\ncommand = "node"\n', 'utf8');
  fs.writeFileSync(path.join(fakeRealHome, '.codex', 'AGENTS.md'), '# Personal global instructions\n', 'utf8');
  fs.mkdirSync(path.join(fakeRealHome, '.gemini', 'config'), { recursive: true });
  fs.writeFileSync(path.join(fakeRealHome, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{}}', 'utf8');

  const codexHome = provisionManagedAcpHome({
    workspaceDir: ws,
    preset: 'codex',
    connectionId: 'conn/codex:main',
    sourceHomeDir: fakeRealHome,
  });

  assert.equal(codexHome.homeDir, path.join(ws, 'runtime', 'acp-homes', 'conn_codex_main'));
  assert.equal(codexHome.env.HOME, codexHome.homeDir);
  assert.equal(codexHome.env.XDG_CONFIG_HOME, path.join(codexHome.homeDir, '.config'));
  assert.equal(codexHome.env.XDG_DATA_HOME, path.join(codexHome.homeDir, '.local', 'share'));
  assert.equal(codexHome.env.XDG_STATE_HOME, path.join(codexHome.homeDir, '.local', 'state'));
  assert.equal(codexHome.env.XDG_CACHE_HOME, path.join(codexHome.homeDir, '.cache'));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(codexHome.homeDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(codexHome.xdgConfigHome).mode & 0o777, 0o700);
  }

  // Only declared authCheckFiles linked; personal config.toml and AGENTS.md NOT visible in managed HOME.
  assert.deepEqual(codexHome.linkedAuthFiles, ['.codex/auth.json']);
  const linkedAuthPath = path.join(codexHome.homeDir, '.codex', 'auth.json');
  assert.equal(fs.lstatSync(linkedAuthPath).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(linkedAuthPath, 'utf8')).token, 'codex-auth-ok');
  assert.equal(fs.existsSync(path.join(codexHome.homeDir, '.codex', 'config.toml')), false);
  assert.equal(fs.existsSync(path.join(codexHome.homeDir, '.codex', 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(codexHome.homeDir, '.gemini', 'config', 'mcp_config.json')), false);

  // Non-agy preset with missing auth file succeeds without throwing.
  const customHome = provisionManagedAcpHome({
    workspaceDir: ws,
    preset: 'custom',
    connectionId: 'custom-harness',
    sourceHomeDir: fakeRealHome,
    authCheckFiles: [['.custom-cli', 'missing-auth.json']],
  });
  assert.equal(customHome.homeDir, path.join(ws, 'runtime', 'acp-homes', 'custom-harness'));
  assert.deepEqual(customHome.linkedAuthFiles, []);
  assert.equal(fs.existsSync(path.join(customHome.homeDir, '.codex', 'config.toml')), false);

  // Stale symlink cleanup when source auth file disappears.
  fs.unlinkSync(path.join(fakeRealHome, '.codex', 'auth.json'));
  const reprovisioned = provisionManagedAcpHome({
    workspaceDir: ws,
    preset: 'codex',
    connectionId: 'conn/codex:main',
    sourceHomeDir: fakeRealHome,
  });
  assert.deepEqual(reprovisioned.linkedAuthFiles, []);
  assert.throws(() => fs.lstatSync(linkedAuthPath));

  // PERSONAL_MEMORY_DEPTH increment across 0 -> 1 -> 2.
  assert.equal(computeNextPersonalMemoryDepth({}), '1');
  assert.equal(computeNextPersonalMemoryDepth({ PERSONAL_MEMORY_DEPTH: '0' }), '1');
  assert.equal(computeNextPersonalMemoryDepth({ PERSONAL_MEMORY_DEPTH: '1' }), '2');
  assert.equal(computeNextPersonalMemoryDepth({ PERSONAL_MEMORY_DEPTH: '2' }), '3');

  const env0 = buildMinimalChildEnv({ preset: 'codex' }, undefined, undefined, undefined, {
    workspaceDir: ws,
    connectionId: 'codex-conn',
    sourceHomeDir: fakeRealHome,
    baseEnv: { PATH: process.env.PATH, HOME: fakeRealHome },
  });
  assert.equal(env0.PERSONAL_MEMORY_DEPTH, '1');
  assert.equal(env0.HOME, path.join(ws, 'runtime', 'acp-homes', 'codex-conn'));
  assert.equal(env0.XDG_CONFIG_HOME, path.join(ws, 'runtime', 'acp-homes', 'codex-conn', '.config'));

  const env1 = buildMinimalChildEnv({ preset: 'custom' }, undefined, undefined, undefined, {
    workspaceDir: ws,
    sourceHomeDir: fakeRealHome,
    baseEnv: { PATH: process.env.PATH, HOME: fakeRealHome, PERSONAL_MEMORY_DEPTH: '1' },
  });
  assert.equal(env1.PERSONAL_MEMORY_DEPTH, '2');
  assert.equal(env1.HOME, path.join(ws, 'runtime', 'acp-homes', 'custom'));

  // End-to-end spawned ACP child via createEngineFactory receives isolated HOME/XDG + incremented depth.
  const captureFile = path.join(ws, 'captured-child-env.json');
  const fakeAgentScript = path.join(ws, 'fake-acp-agent.cjs');
  fs.writeFileSync(fakeAgentScript, `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
      HOME: process.env.HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      PERSONAL_MEMORY_DEPTH: process.env.PERSONAL_MEMORY_DEPTH,
    }));
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id == null) return;
      const result = msg.method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: {} }
        : { sessionId: 'sess_isolated', models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'm1' }] } };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    });
  `, 'utf8');

  const prevDepth = process.env.PERSONAL_MEMORY_DEPTH;
  process.env.PERSONAL_MEMORY_DEPTH = '1';
  try {
    const factory = createEngineFactory(
      { resolveProfileHome: () => { throw new Error('should not resolve profileHome for default'); }, listProfiles: () => [] },
      { get: () => undefined },
      [],
      { workspaceDir: ws },
    );
    const engine = factory(
      {
        id: 'conn-custom-1', name: 'CustomACP', kind: 'acp', version: 1, maxTasks: 1,
        models: ['m1'], verifiedAt: new Date().toISOString(), httpMcp: false,
        acp: { preset: 'custom', customCommand: process.execPath, customArgs: [fakeAgentScript], profileId: 'default' },
      },
      'm1',
    );
    const probe = await engine.testConnection();
    await engine.dispose();
    assert.equal(probe.ok, true);
    const childEnv = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(childEnv.HOME, path.join(ws, 'runtime', 'acp-homes', 'conn-custom-1'));
    assert.equal(childEnv.XDG_CONFIG_HOME, path.join(childEnv.HOME, '.config'));
    assert.equal(childEnv.PERSONAL_MEMORY_DEPTH, '2');
  } finally {
    if (prevDepth === undefined) delete process.env.PERSONAL_MEMORY_DEPTH;
    else process.env.PERSONAL_MEMORY_DEPTH = prevDepth;
  }
});

test('MemoryDelegationClient + Manager: main chat open+attach, workstream fork narrowing, MCP URL, and revoke in finally', async (t) => {
  const mock = await startMockDelegationServer(t);
  const secrets = { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? 'sync-secret-123' : undefined) };
  const client = new MemoryDelegationClient({ baseUrl: mock.baseUrl, secrets });
  const settings = {
    enabled: true,
    baseUrl: mock.baseUrl,
    mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory',
    ownerId: 'owner_alice',
    sourceId: 'kith_local',
    autoRecall: true,
    primaryTimeoutMs: 150,
    semanticTimeoutMs: 700,
    maxItemsPerTurn: 5,
    maxCharsPerTurn: 1200,
    acpCumulativeMaxChars: 4800,
  };
  assert.equal(resolveDelegatedMcpUrl(settings), 'http://127.0.0.1:8788/mcp/memory/delegated');

  const manager = new MemoryDelegationManager({ client, getSettings: () => settings });

  // 1. Main chat opens Root + attaches ACP engine.
  const chatLease = await manager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  assert.equal(chatLease.active, true);
  assert.equal(chatLease.fallback, false);
  assert.equal(chatLease.canDelegate, false);
  assert.equal(chatLease.canWrite, false);
  assert.equal(chatLease.lineage?.rootSessionId, 'rs_1');
  assert.equal(chatLease.lineage?.contextId, 'ctx_root_1');
  assert.equal(chatLease.lineage?.invocationId, 'inv_root_1');
  assert.equal(chatLease.lineage?.captureRole, 'owner');
  assert.equal(chatLease.mcpServer?.type, 'http');
  assert.equal(chatLease.mcpServer?.name, DELEGATED_MEMORY_MCP_NAME);
  assert.equal(chatLease.mcpServer?.url, 'http://127.0.0.1:8788/mcp/memory/delegated');
  assert.match(chatLease.mcpServer?.headers[0].value ?? '', /^Bearer kms_g_attached_secret_/);

  const openReq = mock.requests.find((r) => r.url === '/v1/contexts/open');
  assert.equal(openReq.auth, 'Bearer sync-secret-123');
  assert.equal(openReq.body.claimCapture, true);
  assert.equal(openReq.body.canWrite, true);
  assert.match(openReq.body.captureStreamKey, /^kith:chat:main:[0-9a-f-]+$/);
  assert.deepEqual(openReq.body.scopes, ['*']);
  assert.deepEqual(openReq.body.sensitivities, ['public', 'private']);
  assert.equal(openReq.body.tools.includes('memory_forget'), false);
  assert.equal(openReq.body.tools.includes('memory_correct'), false);

  const attachReq = mock.requests.find((r) => r.url === '/v1/contexts/attach');
  assert.equal(attachReq.body.parentGrantId, 'g_root_1');
  assert.equal(attachReq.body.contextId, 'ctx_root_1');
  assert.equal(attachReq.body.parentInvocationId, 'inv_root_1');
  assert.equal(attachReq.body.ttlSec, undefined);
  assert.equal(attachReq.body.canWrite, false);
  assert.equal(attachReq.body.canDelegate, false);
  assert.equal(attachReq.body.tools.includes('memory_forget'), false);
  assert.equal(attachReq.body.tools.includes('memory_correct'), false);

  // 2. Workstream task forks strictly scoped to [workId], excludes sensitive & memory_forget, revokes on success AND error.
  let seenTaskGrantId;
  await manager.withTaskDelegation(
    {
      taskId: 'task_ws_1',
      scopeId: 'ws:alpha',
      workId: 'work_alpha_01',
      capabilityCeiling: { autonomy: 'full', origin: 'workstream_schedule' },
      agentLabel: 'acp:codex',
    },
    async (lease) => {
      seenTaskGrantId = lease.grantId;
      assert.equal(lease.active, true);
      assert.deepEqual(lease.allowedScopes, ['work_alpha_01']);
      assert.deepEqual(lease.allowedSensitivities, ['public', 'private']);
      assert.equal(lease.allowedSensitivities.includes('sensitive'), false);
      assert.equal(lease.allowedTools.includes('memory_forget'), false);
      assert.equal(lease.allowedTools.includes('memory_correct'), false);
      assert.equal(lease.allowedTools.includes('memory_record_event'), true);
      assert.equal(lease.canWrite, true);
      assert.equal(lease.mcpServer?.url, 'http://127.0.0.1:8788/mcp/memory/delegated');
      assert.match(lease.mcpServer?.headers[0].value ?? '', /^Bearer kms_g_forked_secret_/);
    },
  );
  const forkReq1 = mock.requests.find((r) => r.url === '/v1/contexts/fork');
  assert.deepEqual(forkReq1.body.scopes, ['work_alpha_01']);
  assert.equal(forkReq1.body.compartment, 'work_alpha_01');
  assert.deepEqual(forkReq1.body.sensitivities, ['public', 'private']);
  assert.equal(forkReq1.body.tools.includes('memory_forget'), false);
  assert.equal(forkReq1.body.tools.includes('memory_correct'), false);
  assert.equal(forkReq1.body.tools.includes('memory_record_event'), true);
  assert.equal(forkReq1.body.ttlSec, 3600);
  assert.equal(forkReq1.body.parentGrantId, 'g_root_1');
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && r.body.grantId === seenTaskGrantId));

  // Error path still revokes grant in finally; readOnly ceiling gates canWrite=false.
  let failedTaskGrantId;
  await assert.rejects(
    manager.withTaskDelegation(
      {
        taskId: 'task_ws_2',
        scopeId: 'ws:alpha',
        workId: 'work_alpha_01',
        capabilityCeiling: { autonomy: 'full', readOnly: true, origin: 'recovery' },
      },
      async (lease) => {
        failedTaskGrantId = lease.grantId;
        assert.equal(lease.canWrite, false);
        assert.equal(lease.allowedTools.includes('memory_correct'), false);
        assert.equal(lease.allowedTools.includes('memory_forget'), false);
        throw new Error('simulated task failure');
      },
    ),
    /simulated task failure/,
  );
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && r.body.grantId === failedTaskGrantId));

  // Ephemeral / discovery tasks denied by capability ceiling policy.
  assert.equal(deriveTaskDelegationPolicy({
    taskId: 't_ephem', scopeId: 'temp:m1:n1', capabilityCeiling: { autonomy: 'manual', ephemeralWorker: true, origin: 'mission' },
  }).allowed, false);
  assert.equal(deriveTaskDelegationPolicy({
    taskId: 't_disc', scopeId: 'ws:discovery', capabilityCeiling: { autonomy: 'manual', readOnly: true, origin: 'discovery' },
  }).allowed, false);

  // Chat lease release revokes BOTH attached and root grants.
  await chatLease.release();
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && r.body.grantId === chatLease.grantId));
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && r.body.grantId === chatLease.rootGrantId));

  // Reopening same scope after release succeeds without 409 CAPTURE_OWNER_CONFLICT, and short-TTL root clamps child fork TTL.
  const chatLease2 = await manager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex', ttlSec: 120 });
  assert.equal(chatLease2.active, true);
  await manager.withTaskDelegation(
    { taskId: 'task_clamped_ttl', scopeId: 'ws:alpha', workId: 'work_alpha_01', capabilityCeiling: { autonomy: 'full', origin: 'workstream_schedule' } },
    async (lease) => {
      assert.equal(lease.active, true);
      assert.ok(Date.parse(lease.expiresAt) <= Date.parse(chatLease2.expiresAt));
    },
  );
  // Mismatched rotated parentContextId MUST FAIL CLOSED (never mix with new activeRoot and never open standalone context!).
  const openCountBeforeRotate = mock.requests.filter((r) => r.url === '/v1/contexts/open').length;
  await manager.withTaskDelegation(
    {
      taskId: 'task_after_rotate',
      scopeId: 'ws:alpha',
      workId: 'work_alpha_01',
      originKind: 'user_chat',
      parentContextId: 'ctx_old_rotated_away',
      capabilityCeiling: { autonomy: 'full', origin: 'user_chat' },
    },
    async (lease) => {
      assert.equal(lease.active, false);
      assert.equal(lease.fallback, false);
      assert.equal(lease.denied, true);
      assert.equal(lease.reason, 'parent_not_found');
      assert.equal(lease.mcpServer, undefined);
    },
  );
  assert.equal(mock.requests.filter((r) => r.url === '/v1/contexts/open').length, openCountBeforeRotate);
  await chatLease2.release();

  // Standalone scheduled task (no active chat root) opens scoped non-delegatable context via openContext and revokes cleanly.
  let standaloneGrantId;
  await manager.withTaskDelegation(
    { taskId: 'task_standalone', scopeId: 'ws:beta', workId: 'work_beta_01', capabilityCeiling: { autonomy: 'full', origin: 'workstream_schedule' } },
    async (lease) => {
      standaloneGrantId = lease.grantId;
      assert.equal(lease.active, true);
      assert.equal(lease.canWrite, true);
      assert.equal(lease.canDelegate, false);
      assert.deepEqual(lease.allowedScopes, ['work_beta_01']);
    },
  );
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && r.body.grantId === standaloneGrantId));

  // DLP redacts raw grant tokens.
  assert.equal(redactSecrets('leaked kms_g_secret_token_123456 here'), 'leaked [REDACTED_MEMORY_GRANT] here');
  assert.equal(redactJson({ note: 'kms_g_secret_token_123456' }).includes('kms_g_'), false);
});

test('Outbox events carry delegation lineage through ChatLane, TaskStoreService, executeWorkerTask, and MemoryHttpClient.syncEvents', async (t) => {
  const ws = makeTmpDir(t, 'kith-p1-outbox-');
  const mock = await startMockDelegationServer(t);
  const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws, { sanitize: redactSecrets, projectSlug: (s) => s.toLowerCase() });
  t.after(() => storage.close());
  const eventBus = new EventBus();
  const secrets = { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? 'sync-secret-123' : undefined) };
  const memSettings = {
    enabled: true,
    baseUrl: mock.baseUrl,
    mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory',
    ownerId: 'owner_alice',
    sourceId: 'kith_local',
    autoRecall: false,
    primaryTimeoutMs: 150,
    semanticTimeoutMs: 700,
    maxItemsPerTurn: 5,
    maxCharsPerTurn: 1200,
    acpCumulativeMaxChars: 4800,
  };
  const delegationClient = new MemoryDelegationClient({ baseUrl: mock.baseUrl, secrets });
  const delegationManager = new MemoryDelegationManager({ client: delegationClient, getSettings: () => memSettings });
  const httpClient = new MemoryHttpClient({ baseUrl: mock.baseUrl, mcpGatewayUrl: memSettings.mcpGatewayUrl, secrets });

  // 1. ChatLane opens delegated session, injects delegated MCP, records lineage on outbox messages, and revokes on dispose.
  const seenChatMcps = [];
  const fakeChatEngine = {
    name: 'acp:codex',
    async createSession(opts) {
      seenChatMcps.push(...opts.mcpServers);
      return {
        sessionId: 'chat_sess_1',
        engine: 'acp:codex',
        async prompt() { return { text: '已收到。', stopReason: 'end_turn', toolCalls: 0, durationMs: 5 }; },
        async cancel() {},
        async close() {},
      };
    },
    async dispose() {},
  };
  const chatLane = new ChatLane({
    chatRoDir: ws,
    workspaceDir: ws,
    engine: fakeChatEngine,
    capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/chat', headers: [] }) },
    memory: { readCore: () => '', listLessons: () => [] },
    tasks: { listActiveTasks: () => [] },
    billing: { record: () => {} },
    messageRepo: storage.messages,
    maintenance: storage.maintenance,
    eventBus,
    memoryDelegation: delegationManager,
  });

  await chatLane.sendMessage('你好 Kith', { scopeId: 'main' });
  const chatDelegatedMcp = seenChatMcps.find((m) => m.name === DELEGATED_MEMORY_MCP_NAME);
  assert.ok(chatDelegatedMcp);
  assert.equal(chatDelegatedMcp.url, 'http://127.0.0.1:8788/mcp/memory/delegated');

  // 2. TaskStoreService propagates trusted memoryLineage and strips forged _memoryLineage.
  const tasks = new TaskStoreService(storage.tasks, eventBus);
  const { task } = tasks.dispatchTask(
    {
      scopeId: 'ws:alpha',
      kind: 'research',
      title: 'Inspect alpha',
      payload: { project: 'alpha', _memoryLineage: { rootSessionId: 'forged', contextId: 'forged' } },
    },
    undefined,
    {
      origin: 'user_chat',
      memoryLineage: { rootSessionId: 'rs_1', contextId: 'ctx_root_1', invocationId: 'inv_root_1', captureRole: 'owner' },
    },
  );
  assert.equal(task.capabilityCeiling?.memoryLineage?.rootSessionId, 'rs_1');
  assert.equal(task.capabilityCeiling?.memoryLineage?.contextId, 'ctx_root_1');
  assert.equal(task.capabilityCeiling?.memoryLineage?.invocationId, 'inv_root_1');
  assert.equal(task.capabilityCeiling?.memoryLineage?.captureRole, 'owner');
  assert.equal(JSON.parse(task.payloadJson)._memoryLineage, undefined);

  // 3. executeWorkerTask attaches forked delegated MCP and revokes grant even when session throws.
  const seenWorkerMcps = [];
  await assert.rejects(
    executeWorkerTask(
      {
        workspaceDir: ws,
        billing: { record: () => {} },
        maintenance: storage.maintenance,
        taskRepo: storage.tasks,
        eventBus,
        engine: {
          name: 'acp:codex',
          async createSession(opts) {
            seenWorkerMcps.push(...opts.mcpServers);
            throw new Error('worker engine boom');
          },
          async dispose() {},
        },
        capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] }) },
        externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
        skills: { readSkill: () => null },
        memory: { readCore: () => '', listLessons: () => [] },
        memoryDelegation: delegationManager,
        resolveWorkId: (slug) => `work_${slug}`,
        gate: { requestPermission: async () => ({ outcome: 'cancelled', reason: 'test' }), extendBudget: async () => false },
      },
      { task, servers: [], resourceKeys: [], controller: new AbortController(), traceEvents: [] },
      JSON.parse(task.payloadJson),
    ),
    /worker engine boom/,
  );
  const workerDelegatedMcp = seenWorkerMcps.find((m) => m.name === DELEGATED_MEMORY_MCP_NAME);
  assert.ok(workerDelegatedMcp);
  assert.equal(workerDelegatedMcp.url, 'http://127.0.0.1:8788/mcp/memory/delegated');
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && String(r.body.grantId).startsWith('g_fork_')));

  await chatLane.dispose();
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && String(r.body.grantId).startsWith('g_att_')));
  assert.ok(mock.requests.some((r) => r.url === '/v1/grants/revoke' && String(r.body.grantId).startsWith('g_root_')));

  // 4. Drain outbox through MemorySyncWorker -> MemoryHttpClient.syncEvents and verify lineage in POST /v1/sync/events.
  const worker = new MemorySyncWorker({
    outbox: storage.outbox,
    client: httpClient,
    artifacts: storage.artifacts,
    sourceId: 'kith_local',
  });
  const drain = await worker.drainOnce();
  assert.ok(drain.acked >= 3);

  const syncReq = mock.requests.find((r) => r.url === '/v1/sync/events');
  assert.ok(syncReq);
  const syncedMsg = syncReq.body.events.find((e) => e.kind === 'chat.user');
  assert.equal(syncedMsg?.context?.rootSessionId, 'rs_1');
  assert.equal(syncedMsg?.context?.contextId, 'ctx_root_1');
  assert.equal(syncedMsg?.context?.invocationId, 'inv_root_1');
  assert.equal(syncedMsg?.context?.captureRole, 'owner');
  const syncedTask = syncReq.body.events.find((e) => e.kind === 'task.created');
  assert.equal(syncedTask?.context?.rootSessionId, 'rs_1');
  assert.equal(syncedTask?.context?.contextId, 'ctx_root_1');
  assert.equal(syncedTask?.context?.invocationId, 'inv_root_1');
  assert.equal(syncedTask?.context?.captureRole, 'owner');

  // Ensure raw grant tokens were NEVER written to SQLite DB or sync payload.
  assert.equal(JSON.stringify(syncReq.body).includes('kms_g_'), false);
  const rawDbText = fs.readFileSync(path.join(ws, 'kith.db')).toString('latin1');
  assert.equal(rawDbText.includes('kms_g_'), false);
});

test('MemoryDelegationManager falls back cleanly on disabled, 404, partial open+attach failure, and unreachable server', async (t) => {
  const secrets = { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? 'sync-secret-123' : undefined) };
  const warnings = [];

  // 1. memoryService.enabled = false -> immediate graceful fallback.
  const disabledMgr = new MemoryDelegationManager({
    client: {
      openContext: async () => { throw new Error('must not be called'); },
      attachContext: async () => { throw new Error('must not be called'); },
      forkContext: async () => { throw new Error('must not be called'); },
      revokeGrant: async () => { throw new Error('must not be called'); },
    },
    getSettings: () => ({ enabled: false, baseUrl: 'http://127.0.0.1:3195', ownerId: 'o', sourceId: 's', autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
  });
  const disabledChat = await disabledMgr.openForChatSession({ scopeId: 'main' });
  assert.equal(disabledChat.active, false);
  assert.equal(disabledChat.fallback, true);
  assert.equal(disabledChat.mcpServer, undefined);
  const disabledTask = await disabledMgr.forkForWorkerTask({ taskId: 't1', scopeId: 'ws:alpha', workId: 'work_alpha' });
  assert.equal(disabledTask.active, false);
  assert.equal(disabledTask.fallback, true);

  // 2. Delegation server returns 404 -> graceful fallback without throwing.
  const notFoundServer = await startMockDelegationServer(t, {
    handler: ({ res }) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'delegation not enabled' }));
      return true;
    },
  });
  const client404 = new MemoryDelegationClient({ baseUrl: notFoundServer.baseUrl, secrets });
  const mgr404 = new MemoryDelegationManager({
    client: client404,
    getSettings: () => ({ enabled: true, baseUrl: notFoundServer.baseUrl, mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory', ownerId: 'o', sourceId: 's', autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
    onWarning: (m) => warnings.push(m),
  });
  const chat404 = await mgr404.openForChatSession({ scopeId: 'main' });
  assert.equal(chat404.active, false);
  assert.equal(chat404.fallback, true);
  assert.equal(chat404.reason, 'delegation_unsupported');
  const task404 = await mgr404.forkForWorkerTask({ taskId: 't2', scopeId: 'ws:alpha', workId: 'work_alpha', originKind: 'workstream_schedule' });
  assert.equal(task404.active, false);
  assert.equal(task404.fallback, true);
  assert.equal(task404.reason, 'delegation_unsupported');

  // 3. Partial failure: openContext succeeds, attachContext returns 404 -> root grant revoked and fallback returned.
  const partialServer = await startMockDelegationServer(t, {
    handler: ({ url, res }) => {
      if (url === '/v1/contexts/attach') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'attach unsupported' }));
        return true;
      }
      return false;
    },
  });
  const mgrPartial = new MemoryDelegationManager({
    client: new MemoryDelegationClient({ baseUrl: partialServer.baseUrl, secrets }),
    getSettings: () => ({ enabled: true, baseUrl: partialServer.baseUrl, mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory', ownerId: 'o', sourceId: 's', autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
  });
  const partialRes = await mgrPartial.openForChatSession({ scopeId: 'main' });
  assert.equal(partialRes.active, false);
  assert.equal(partialRes.fallback, true);
  assert.ok(partialServer.requests.some((r) => r.url === '/v1/grants/revoke' && r.body.grantId === 'g_root_1'));

  // 4. Unreachable server (network error) -> graceful fallback, and revoke errors never crash cleanup.
  const mgrDown = new MemoryDelegationManager({
    client: new MemoryDelegationClient({
      baseUrl: 'http://127.0.0.1:1',
      secrets,
      timeoutMs: 500,
      fetchImpl: async () => { throw new TypeError('fetch failed'); },
    }),
    getSettings: () => ({ enabled: true, baseUrl: 'http://127.0.0.1:1', mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory', ownerId: 'o', sourceId: 's', autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
    onWarning: (m) => warnings.push(m),
  });
  const downChat = await mgrDown.openForChatSession({ scopeId: 'main' });
  assert.equal(downChat.active, false);
  assert.equal(downChat.fallback, true);
  assert.equal(downChat.reason, 'network_error');

  // Verify no warning ever contains a raw grant token.
  assert.equal(warnings.some((w) => w.includes('kms_g_')), false);

  // 5. Revoke network failure during cleanup never crashes task completion.
  const revokeFailServer = await startMockDelegationServer(t, {
    handler: ({ url, res }) => {
      if (url === '/v1/grants/revoke') {
        res.destroy();
        return true;
      }
      return false;
    },
  });
  const mgrRevokeFail = new MemoryDelegationManager({
    client: new MemoryDelegationClient({ baseUrl: revokeFailServer.baseUrl, secrets }),
    getSettings: () => ({ enabled: true, baseUrl: revokeFailServer.baseUrl, mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory', ownerId: 'o', sourceId: 's', autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
    onWarning: (m) => warnings.push(m),
  });
  const okResult = await mgrRevokeFail.withTaskDelegation(
    { taskId: 't_revoke_fail', scopeId: 'ws:alpha', workId: 'work_alpha', originKind: 'workstream_schedule' },
    async (lease) => {
      assert.equal(lease.active, true);
      return 'completed-despite-revoke-err';
    },
  );
  assert.equal(okResult, 'completed-despite-revoke-err');

  // 5b. Cached root invalidated by dataset epoch/generation restore (HTTP 403 GRANT_GENERATION_MISMATCH) -> evicts stale root & opens fresh standalone task context.
  let staleForkHit = false;
  const epochServer = await startMockDelegationServer(t, {
    handler: ({ url, res }) => {
      if (url === '/v1/contexts/fork') {
        staleForkHit = true;
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Grant invalidated by dataset generation or epoch change', code: 'GRANT_GENERATION_MISMATCH' }));
        return true;
      }
      return false;
    },
  });
  const mgrEpoch = new MemoryDelegationManager({
    client: new MemoryDelegationClient({ baseUrl: epochServer.baseUrl, secrets }),
    getSettings: () => ({ enabled: true, baseUrl: epochServer.baseUrl, mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory', ownerId: 'o', sourceId: 's', autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700, maxItemsPerTurn: 5, maxCharsPerTurn: 1200, acpCumulativeMaxChars: 4800 }),
  });
  const preRestoreChat = await mgrEpoch.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  assert.equal(preRestoreChat.active, true);
  let postRestoreTaskGrantId;
  await mgrEpoch.withTaskDelegation(
    { taskId: 't_post_restore', scopeId: 'ws:csdn', workId: 'ws:csdn', capabilityCeiling: { autonomy: 'full', origin: 'workstream_schedule' } },
    async (lease) => {
      postRestoreTaskGrantId = lease.grantId;
      assert.equal(staleForkHit, true);
      assert.equal(lease.active, true);
      assert.equal(lease.fallback, false);
      assert.equal(lease.canDelegate, false);
      assert.deepEqual(lease.allowedScopes, ['ws:csdn']);
    },
  );
  assert.ok(epochServer.requests.some((r) => r.url === '/v1/grants/revoke' && r.body.grantId === postRestoreTaskGrantId));
  await preRestoreChat.release();

  // 6. Memory wiring exposes delegationClient & delegationManager when enabled, undefined when disabled.
  const ws = makeTmpDir(t, 'kith-p1-wiring-');
  const storage = createSqliteStorage(path.join(ws, 'kith.db'), ws, { sanitize: redactSecrets, projectSlug: (s) => s.toLowerCase() });
  t.after(() => storage.close());
  const disabledWiring = createMemoryServiceWiring({
    getSettings: () => ({ enabled: false }),
    secrets,
    outbox: storage.outbox,
    artifacts: storage.artifacts,
    startWorker: false,
  });
  assert.equal(disabledWiring.delegationClient, undefined);
  assert.equal(disabledWiring.delegationManager, undefined);
  disabledWiring.dispose();

  const enabledWiring = createMemoryServiceWiring({
    getSettings: () => ({ enabled: true, baseUrl: revokeFailServer.baseUrl, mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory' }),
    secrets,
    outbox: storage.outbox,
    artifacts: storage.artifacts,
    startWorker: false,
  });
  assert.ok(enabledWiring.delegationClient);
  assert.ok(enabledWiring.delegationManager);
  enabledWiring.dispose();
});

test('P0 #1 & #3: parent-originated tasks fail closed without calling /v1/contexts/open, strip memory MCPs, and block recall/internal tools', async (t) => {
  const secrets = { get: (k) => (k === 'MEMORY_SYNC_TOKEN' ? 'sync-secret-123' : undefined) };
  let forkError = null;
  const mock = await startMockDelegationServer(t, {
    handler: ({ url, res }) => {
      if (url === '/v1/contexts/fork' && forkError) {
        res.writeHead(forkError.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: forkError.error, code: forkError.code }));
        return true;
      }
      return false;
    },
  });
  const settings = {
    enabled: true,
    baseUrl: mock.baseUrl,
    mcpGatewayUrl: 'http://127.0.0.1:8788/mcp/kith/memory',
    ownerId: 'owner_alice',
    sourceId: 'kith_local',
    autoRecall: true,
    primaryTimeoutMs: 150,
    semanticTimeoutMs: 700,
    maxItemsPerTurn: 5,
    maxCharsPerTurn: 1200,
    acpCumulativeMaxChars: 4800,
  };
  const client = new MemoryDelegationClient({ baseUrl: mock.baseUrl, secrets });
  const manager = new MemoryDelegationManager({ client, getSettings: () => settings });
  const openCount = () => mock.requests.filter((r) => r.url === '/v1/contexts/open').length;

  // 1. Standalone trusted scheduler tasks (workstream_schedule, monitor) open scoped non-delegatable contexts cleanly (without memory_correct).
  for (const originKind of ['workstream_schedule', 'monitor']) {
    const lease = await manager.forkForWorkerTask({
      taskId: `t_sched_${originKind}`,
      scopeId: 'ws:alpha',
      workId: 'work_alpha',
      originKind,
      capabilityCeiling: { autonomy: 'full', origin: originKind === 'monitor' ? 'event_router' : 'workstream_schedule' },
    });
    assert.equal(lease.active, true);
    assert.equal(lease.denied, undefined);
    assert.equal(lease.canDelegate, false);
    assert.deepEqual(lease.allowedScopes, ['work_alpha']);
    assert.equal(lease.allowedTools.includes('memory_correct'), false);
    assert.equal(lease.allowedTools.includes('memory_forget'), false);
    assert.equal(lease.allowedTools.includes('memory_record_event'), true);
    await lease.release();
  }

  // 2. Open workstream chat root for ws:beta -> cross-compartment mismatch for ws:alpha MUST FAIL CLOSED with 0 /v1/contexts/open calls!
  const betaChat = await manager.openForChatSession({ scopeId: 'ws:beta', workId: 'work_beta', agentLabel: 'acp:codex' });
  assert.equal(betaChat.active, true);
  assert.equal(betaChat.allowedTools.includes('memory_correct'), false);
  const openBeforeCross = openCount();
  const crossLease = await manager.forkForWorkerTask({
    taskId: 't_cross_comp',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'user_chat',
    parentContextId: betaChat.lineage.contextId,
    parentInvocationId: betaChat.lineage.invocationId,
    capabilityCeiling: { autonomy: 'full', origin: 'user_chat' },
  });
  assert.equal(crossLease.active, false);
  assert.equal(crossLease.fallback, false);
  assert.equal(crossLease.denied, true);
  assert.equal(crossLease.reason, 'parent_scope_mismatch');
  assert.equal(openCount(), openBeforeCross, 'cross-compartment mismatch must never call /v1/contexts/open');
  await crossLease.release();
  await betaChat.release();

  // 3. Parent revoked on server (403 GRANT_REVOKED) -> fail closed, 0 calls to /v1/contexts/open!
  const mainChat = await manager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  assert.equal(manager.resolveActiveParentGrantId({ parentContextId: mainChat.lineage.contextId }), mainChat.rootGrantId);
  forkError = { status: 403, code: 'GRANT_REVOKED', error: 'parent revoked' };
  const openBeforeRevoke = openCount();
  const revokedLease = await manager.forkForWorkerTask({
    taskId: 't_parent_revoked',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'user_chat',
    parentContextId: mainChat.lineage.contextId,
    parentInvocationId: mainChat.lineage.invocationId,
    capabilityCeiling: { autonomy: 'full', origin: 'user_chat' },
  });
  assert.equal(revokedLease.active, false);
  assert.equal(revokedLease.fallback, false);
  assert.equal(revokedLease.denied, true);
  assert.equal(revokedLease.reason, 'parent_grant_revoked');
  assert.equal(openCount(), openBeforeRevoke, 'revoked parent must never call /v1/contexts/open');
  await revokedLease.release();
  await mainChat.release();

  // 4. Parent expired (403 GRANT_EXPIRED) on direct parent task -> fail closed, 0 calls to /v1/contexts/open!
  forkError = null;
  const expChat = await manager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  const expParentTask = await manager.forkForWorkerTask({
    taskId: 't_parent_exp_host',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'user_chat',
    parentContextId: expChat.lineage.contextId,
    parentInvocationId: expChat.lineage.invocationId,
    canDelegate: true,
    maxDepth: 1,
    capabilityCeiling: { autonomy: 'full', origin: 'user_chat' },
  });
  assert.equal(expParentTask.active, true);
  forkError = { status: 403, code: 'GRANT_EXPIRED', error: 'parent expired' };
  const openBeforeExp = openCount();
  const expLease = await manager.forkForWorkerTask({
    taskId: 't_parent_expired',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'subtask',
    parentTaskId: 't_parent_exp_host',
    parentContextId: expParentTask.lineage.contextId,
    parentInvocationId: expParentTask.lineage.invocationId,
    capabilityCeiling: { autonomy: 'full', origin: 'subtask', parentTaskId: 't_parent_exp_host' },
  });
  assert.equal(expLease.active, false);
  assert.equal(expLease.fallback, false);
  assert.equal(expLease.denied, true);
  assert.equal(expLease.reason, 'parent_grant_expired');
  assert.equal(openCount(), openBeforeExp, 'expired parent must never call /v1/contexts/open');
  await expLease.release();
  await expParentTask.release();
  await expChat.release();

  // 5. Generation bump (403 GRANT_GENERATION_MISMATCH) on parent-originated task -> fail closed, 0 calls to /v1/contexts/open!
  forkError = null;
  const genChat = await manager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  forkError = { status: 403, code: 'GRANT_GENERATION_MISMATCH', error: 'generation changed' };
  const openBeforeGen = openCount();
  const genLease = await manager.forkForWorkerTask({
    taskId: 't_parent_gen',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'user_chat',
    parentContextId: genChat.lineage.contextId,
    parentInvocationId: genChat.lineage.invocationId,
    capabilityCeiling: { autonomy: 'full', origin: 'user_chat' },
  });
  assert.equal(genLease.active, false);
  assert.equal(genLease.fallback, false);
  assert.equal(genLease.denied, true);
  assert.equal(genLease.reason, 'parent_generation_mismatch');
  assert.equal(openCount(), openBeforeGen, 'generation bump on parent task must never call /v1/contexts/open');
  await genLease.release();
  await genChat.release();
  forkError = null;

  // 6. Host restart cache loss (fresh manager with empty activeRoots) + attachTaskMemoryDelegation strips static memory MCPs & blocks recall/tools!
  const restartedManager = new MemoryDelegationManager({ client, getSettings: () => settings });
  const openBeforeRestart = openCount();
  const persistedTask = {
    id: 't_after_restart',
    scopeId: 'ws:alpha',
    kind: 'research',
    title: 'Post-restart parent task',
    queueProfile: 'workspace',
    status: 'running',
    idempotencyKey: 'k1',
    sideEffect: false,
    payloadJson: JSON.stringify({ project: 'alpha' }),
    originKind: 'user_chat',
    capabilityCeiling: {
      autonomy: 'full',
      origin: 'user_chat',
      memoryLineage: { rootSessionId: 'rs_old', contextId: 'ctx_lost_after_restart', invocationId: 'inv_lost', captureRole: 'owner' },
    },
    createdAt: '',
    updatedAt: '',
  };
  const attached = await attachTaskMemoryDelegation(
    { memoryDelegation: restartedManager, resolveWorkId: () => 'work_alpha', engine: { name: 'acp:codex' } },
    persistedTask,
    { project: 'alpha' },
    [
      { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] },
      { type: 'http', name: 'kith-memory', url: 'http://127.0.0.1:3000/mcp/kith/memory/supervisor', headers: [] },
      { type: 'http', name: 'browser-use', url: 'http://127.0.0.1:9222/mcp', headers: [] },
    ],
  );
  assert.equal(openCount(), openBeforeRestart, 'host restart cache loss must never call /v1/contexts/open');
  assert.equal(attached.memoryAccessDenied, true);
  assert.equal(attached.lease?.active, false);
  assert.equal(attached.lease?.denied, true);
  assert.equal(attached.lease?.reason, 'parent_not_found');
  assert.deepEqual(attached.mcpServers.map((s) => s.name), ['kith-core', 'browser-use']);

  // Recall bridge returns null without touching client when task delegation is denied.
  let recallCalls = 0;
  const recallBridge = new MemoryRecallBridge({
    client: { recall: async () => { recallCalls += 1; return { items: [{ targetKind: 'memory', id: 'm1', text: 'secret' }] }; } },
    getSettings: () => settings,
    isTaskMemoryDenied: (id) => restartedManager.isTaskMemoryDenied(id),
  });
  assert.equal(
    await recallBridge.recallForWorkerTask({ taskId: persistedTask.id, scopeId: 'ws:alpha', workId: 'work_alpha', query: 'secret' }),
    null,
  );
  assert.equal(
    await recallBridge.recallForWorkerTask({ scopeId: 'ws:alpha', workId: 'work_alpha', query: 'secret', memoryAccessDenied: true }),
    null,
  );
  assert.equal(recallCalls, 0);

  // Kith internal memory tools (kith_memory_search, memoryRecall, memoryTimeline, memorySource, memoryReflect) MUST deny the task!
  let memClientCalls = 0;
  const mockMemClient = {
    recall: async () => { memClientCalls += 1; return { items: [] }; },
    timeline: async () => { memClientCalls += 1; return { items: [] }; },
    source: async () => { memClientCalls += 1; return { text: '' }; },
    reflect: async () => { memClientCalls += 1; return { text: '' }; },
    correct: async () => { memClientCalls += 1; return {}; },
    forget: async () => { memClientCalls += 1; return {}; },
  };
  const tools = createInternalToolHandlers({
    workspaceDir: makeTmpDir(t, 'kith-p0-tools-'),
    workstreams: { createWorkstream: () => { throw new Error('unused'); }, updateWorkstream: () => false },
    memory: { search: () => ({ memories: [{ path: 'local', title: 'local', snippet: 'local', rank: 0 }], lessons: [] }), writeCore: () => {}, appendInbox: () => {}, upsertLesson: () => { throw new Error('unused'); } },
    tasks: { dispatchTask: () => { throw new Error('unused'); }, inspectTask: (id) => (id === persistedTask.id ? persistedTask : null) },
    cancelTask: async () => ({ cancelled: false, task: null, cleanupPending: false }),
    sandbox: { name: 'noop', exec: async () => { throw new Error('unused'); } },
    skillLoader: { listSkills: () => [], readSkill: () => null },
    evolution: { applyL1Skill: async () => ({ ok: true }), validateAndRegisterL2Tool: async () => ({ ok: true }) },
    proactive: { scheduleWakeup: () => {} },
    loginPrompts: { request: async () => ({ ok: false }) },
    memoryServiceClient: mockMemClient,
    resolveWorkId: () => 'work_alpha',
    getTaskMemoryDenialReason: (id) => restartedManager.getTaskMemoryDenialReason(id),
    isMemoryServiceEnabled: () => true,
  });
  const ctx = { lane: 'task', taskId: persistedTask.id };
  await assert.rejects(() => tools.memorySearch('secret', 5, ctx), /Forbidden: task delegated memory access denied \(parent_not_found\)/);
  await assert.rejects(() => tools.memoryRecall({ query: 'secret' }, ctx), /Forbidden: task delegated memory access denied \(parent_not_found\)/);
  await assert.rejects(() => tools.memoryTimeline({}, ctx), /Forbidden: task delegated memory access denied \(parent_not_found\)/);
  await assert.rejects(() => tools.memorySource({ targetKind: 'memory', targetId: 'm1' }, ctx), /Forbidden: task delegated memory access denied \(parent_not_found\)/);
  await assert.rejects(() => tools.memoryReflect({ query: 'secret' }, ctx), /Forbidden: task delegated memory access denied \(parent_not_found\)/);
  assert.equal(memClientCalls, 0);

  await attached.release();
  assert.equal(restartedManager.isTaskMemoryDenied(persistedTask.id), false);

  // 7. Standalone originKind CANNOT override present parentContextId (must fail closed, 0 /v1/contexts/open calls).
  const openBeforeSpoof = openCount();
  const spoofedStandalone = await restartedManager.forkForWorkerTask({
    taskId: 't_spoofed_standalone',
    scopeId: 'ws:alpha',
    workId: 'work_alpha',
    originKind: 'workstream_schedule',
    parentContextId: 'ctx_revoked_parent',
    capabilityCeiling: { autonomy: 'full', origin: 'workstream_schedule' },
  });
  assert.equal(spoofedStandalone.active, false);
  assert.equal(spoofedStandalone.denied, true);
  assert.equal(spoofedStandalone.reason, 'parent_not_found');
  assert.equal(openCount(), openBeforeSpoof);
  await spoofedStandalone.release();

  // 8. Live parentGrantId propagation + mid-task parent chat release immediately denies child internal memory tools.
  const liveChat = await manager.openForChatSession({ scopeId: 'main', agentLabel: 'acp:codex' });
  const liveTask = { ...persistedTask, id: 't_live_child', capabilityCeiling: { autonomy: 'full', origin: 'user_chat', memoryLineage: liveChat.lineage } };
  const liveAttached = await attachTaskMemoryDelegation(
    { memoryDelegation: manager, resolveWorkId: () => 'work_alpha', engine: { name: 'acp:codex' } },
    liveTask,
    { project: 'alpha' },
    [{ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] }],
  );
  assert.equal(liveAttached.memoryAccessDenied, false);
  assert.equal(liveAttached.lease?.active, true);
  const lastFork = [...mock.requests].reverse().find((r) => r.url === '/v1/contexts/fork');
  assert.equal(lastFork?.body.parentGrantId, liveChat.rootGrantId);
  assert.equal(manager.isTaskMemoryDenied(liveTask.id), false);

  // Releasing parent chat while child task is active marks child's delegated memory authority revoked.
  await liveChat.release();
  assert.equal(manager.isTaskMemoryDenied(liveTask.id), true);
  assert.equal(manager.getTaskMemoryDenialReason(liveTask.id), 'parent_grant_revoked');
  await liveAttached.release();
  assert.equal(manager.isTaskMemoryDenied(liveTask.id), false);

  // 9. executeWorkerTask skips MemoryRecallBridge and strips memory MCPs when parent delegation fails closed.
  let workerRecallCalls = 0;
  const workerPrompts = [];
  const workerMcps = [];
  const wsExec = makeTmpDir(t, 'kith-p0-exec-');
  const execStorage = createSqliteStorage(path.join(wsExec, 'kith.db'), wsExec, { sanitize: redactSecrets, projectSlug: (s) => s.toLowerCase() });
  t.after(() => execStorage.close());
  const execTasks = new TaskStoreService(execStorage.tasks, new EventBus());
  const deniedTask = execTasks.dispatchTask(
    { scopeId: 'ws:alpha', kind: 'research', title: 'Denied worker', payload: { project: 'alpha', objective: 'check memory' } },
    undefined,
    { origin: 'user_chat', memoryLineage: { rootSessionId: 'rs_gone', contextId: 'ctx_gone', invocationId: 'inv_gone', captureRole: 'owner' } },
  ).task;
  await executeWorkerTask(
    {
      workspaceDir: wsExec,
      billing: { record: () => {} },
      maintenance: execStorage.maintenance,
      taskRepo: execStorage.tasks,
      eventBus: new EventBus(),
      engine: {
        name: 'acp:codex',
        async createSession(opts) {
          workerMcps.push(...opts.mcpServers);
          return {
            sessionId: 'denied_sess',
            engine: 'acp:codex',
            async prompt(text) { workerPrompts.push(text); return { text: 'done', stopReason: 'end_turn', toolCalls: 0, durationMs: 2 }; },
            async cancel() {},
            async close() {},
          };
        },
        async dispose() {},
      },
      capabilityServer: { start: async () => {}, stop: async () => {}, getMcpServerConfig: () => ({ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] }) },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
      skills: { readSkill: () => null },
      memory: { readCore: () => '', listLessons: () => [] },
      memoryRecall: { recallForWorkerTask: async () => { workerRecallCalls += 1; return 'SHOULD NOT APPEAR'; } },
      memoryDelegation: restartedManager,
      resolveWorkId: () => 'work_alpha',
      gate: { requestPermission: async () => ({ outcome: 'cancelled', reason: 'test' }), extendBudget: async () => false },
    },
    { task: deniedTask, servers: [{ type: 'http', name: 'kith-memory', url: 'http://127.0.0.1:3000/mcp/kith/memory/work/alpha', headers: [] }], resourceKeys: [], controller: new AbortController(), traceEvents: [] },
    JSON.parse(deniedTask.payloadJson),
  );
  assert.equal(workerRecallCalls, 0);
  assert.equal(workerPrompts.some((p) => p.includes('SHOULD NOT APPEAR')), false);
  assert.deepEqual(workerMcps.map((s) => s.name), ['kith-core']);
});
