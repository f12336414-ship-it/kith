import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { createModelRoutes } from '../dist/adapters/channels/web-routes-models.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { OAuthManager } from '../dist/adapters/config/oauth-manager.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { buildMinimalChildEnv, resolveLaunch } from '../dist/adapters/engines/acp/acp-launch.js';
import { AcpToolCallTracker, normalizeAcpPermissionRequest } from '../dist/adapters/engines/acp/acp-tool-call.js';
import { buildModelProviderTools } from '../dist/adapters/engines/llm/model-provider-engine.js';
import { ModelRouter } from '../dist/runtime/model-routing.js';
import { WslDockerSandbox } from '../dist/adapters/sandbox/wsl-docker-sandbox.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { SignalWatcher } from '../dist/adapters/signals/signal-watcher.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { LATEST_SCHEMA_VERSION, runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { CLI_PROVIDERS } from '../dist/contracts/cli-providers.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';
import { MemoryService } from '../dist/domain/memory/memory-service.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { AuthService } from '../dist/runtime/auth-service.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import {
  decideTaskPermission,
  isL0ChatPermissionAllowed,
} from '../dist/runtime/permissions/permission-policy.js';
import { resolveSafeSandboxWorkDir, resolveSafeWorkerCwd } from '../dist/runtime/permissions/permission-paths.js';
import { ProactiveEngine } from '../dist/runtime/proactive.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { WorkstreamService } from '../dist/runtime/workstreams/workstream-service.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-sec-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    });
}

function rawHttpRequest(port, opts) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...opts }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test('WebChannel enforces Host allowlist, session cookie/Bearer auth, Origin/CSRF check, JSON Content-Type, and SSE rawOutput stripping', async t => {
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const oauth = new OAuthManager(ws, settings);
    const authSvc = new AuthService({
      settings,
      secrets,
      oauth,
      inspector: {
        inspectAuthStatus: () => ({ authorized: true, mode: 'acp', method: 'oauth', summary: 'ok', localCliAuth: {} }),
        probeUpstreamNetwork: async () => ({ ok: true, latencyMs: 1, detail: 'ok' }),
      },
    });

    const sessions = new WebSessions(ws, ws);
    const web = new WebChannel(
      path.resolve('web'),
      [
        createChatTaskRoutes({
          chat: { getHistory: () => [], sendMessage: async () => ({ messageId: 'm1' }), stopActive: async () => ({ stopped: false }) },
          tasks: { listTasks: () => [], dispatchTask: async () => { throw new Error('unused'); }, cancelTask: async () => ({ cancelled: false, task: null }) },
          approvals: { listPending: () => [], resolve: async () => null },
          emergencyStopAll: async () => ({ stoppedChat: false, cancelledTasks: 0 }),
        }),
        createModelRoutes({ probe: async () => ({ ok: true }) }),
        createAuthSettingsRoutes({
          settings,
          updateSettings: async (p) => settings.update(p),
          auth: authSvc,
          externalMcps: { getServersForLane: () => [], listConfigs: () => [], saveConfigs: () => {} },
        }),
      ],
      bus,
      { port: 0, sessions, getHealthStatus: () => ({ engine: 'acp:agy', activeSessionId: null, busy: false }) }
    );
    await web.start();
    const port = web.getPort();
    const base = `http://127.0.0.1:${port}`;
    const token = web.getAuthToken();

    try {
      // Anonymous health exposes only ok:true, never internal status
      const anonHealth = await (await fetch(`${base}/api/health`)).json();
      assert.deepEqual(anonHealth, { ok: true });

      const authHealth = await (await fetch(`${base}/api/health`, { headers: { Authorization: `Bearer ${token}` } })).json();
      assert.equal(authHealth.status.engine, 'acp:agy');

      // Unauthenticated API & SSE rejected with 401
      assert.equal((await fetch(`${base}/api/tasks`)).status, 401);
      assert.equal((await fetch(`${base}/api/events`)).status, 401);
      assert.equal(
        (await fetch(`${base}/api/models/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ acp: { preset: 'custom', customCommand: 'calc.exe' } }),
        })).status,
        401
      );

      // DNS rebinding Host rejected with 403
      const badHost = await rawHttpRequest(port, { method: 'GET', path: '/api/tasks', headers: { Host: `evil.com:${port}`, Authorization: `Bearer ${token}` } });
      assert.equal(badHost.status, 403);

      // Anonymous HTML must never carry privileged access.
      for (const page of ['/', '/index.html']) {
        const home = await fetch(base + page);
        assert.equal(home.status, 200);
        assert.equal(home.headers.has('set-cookie'), false);
        assert.match(await home.text(), /npm run pair/);
      }
      const now = Date.now();
      let clock = now;
      t.mock.method(Date, 'now', () => clock);
      const expired = sessions.issue();
      const pair = (value, origin) => fetch(base + '/api/session/pair', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
        body: JSON.stringify({ code: value }),
      });
      clock += 300000;
      assert.equal((await pair(expired, base)).status, 401);
      const replaced = sessions.issue();
      const code = sessions.issue();
      assert.equal((await pair(replaced, base)).status, 401);
      assert.equal((await pair(code)).status, 403);
      assert.equal((await pair(code, 'http://example.invalid')).status, 403);
      assert.equal((await pair('invalid', base)).status, 401);
      const paired = await pair(code, base);
      assert.equal(paired.status, 200);
      assert.equal((await pair(code, base)).status, 401);
      const setCookie = paired.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /Max-Age=2592000/);
      assert.match(setCookie, /kith_session=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      const cookiePair = setCookie.split(';', 1)[0];

      const cookieToken = cookiePair.split('=')[1];
      assert.notEqual(cookieToken, token);
      assert.equal(new WebSessions(ws, ws).accepts(cookieToken), true);
      assert.equal((await fetch(base + '/api/tasks', { headers: { Authorization: 'Bearer ' + cookieToken } })).status, 401);
      assert.equal((await fetch(base + '/api/chat/stop', { method: 'POST', headers: { Cookie: cookiePair } })).status, 403);
      const viaCookie = await fetch(`${base}/api/tasks`, { headers: { Cookie: cookiePair } });
      assert.equal(viaCookie.status, 200);
      const pairedPost = await fetch(base + '/api/chat/stop', {
        method: 'POST', headers: { Origin: base, Cookie: cookiePair, 'Content-Type': 'application/json' }, body: '{}'
      });
      assert.equal(pairedPost.status, 200);

      // Cross-origin POST with valid cookie blocked with 403
      const csrfOrigin = await rawHttpRequest(port, {
        method: 'POST',
        path: '/api/models/probe',
        headers: {
          Host: `127.0.0.1:${port}`,
          Cookie: cookiePair,
          Origin: 'http://evil.attacker',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(csrfOrigin.status, 403);

      const csrfFetchSite = await rawHttpRequest(port, {
        method: 'POST',
        path: '/api/chat/stop',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiePair, 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(csrfFetchSite.status, 403);

      // Cross-origin SSE blocked with 403
      const crossSse = await rawHttpRequest(port, {
        method: 'GET',
        path: '/api/events',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiePair, 'Sec-Fetch-Site': 'cross-site' },
      });
      assert.equal(crossSse.status, 403);

      // Malformed cookie percent-encoding does not crash with 500; malformed path param returns 400
      const badCookieRes = await rawHttpRequest(port, {
        method: 'GET',
        path: '/api/tasks',
        headers: { Host: `127.0.0.1:${port}`, Cookie: `bad=%E0%A4%A; ${cookiePair}` },
      });
      assert.equal(badCookieRes.status, 200);
      const badParamRes = await rawHttpRequest(port, {
        method: 'POST',
        path: '/api/tasks/%E0%A4%A/cancel',
        headers: { Host: `127.0.0.1:${port}`, Cookie: cookiePair, Origin: base },
      });
      assert.equal(badParamRes.status, 400);

      // Non-JSON Content-Type rejected with 415
      const badCt = await fetch(`${base}/api/models/probe`, {
        method: 'POST',
        headers: { Cookie: cookiePair, Origin: base, 'Content-Type': 'text/plain' },
        body: '{"kind":"acp"}',
      });
      assert.equal(badCt.status, 415);

      clock += 2592000000;
      assert.equal(new WebSessions(ws, ws).accepts(cookieToken), false);
      assert.equal((await fetch(base + '/api/tasks', { headers: { Cookie: cookiePair } })).status, 401);
      t.mock.restoreAll();

      // SSE strips rawOutput from task.completed
      const sseChunk = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/events', method: 'GET', headers: { Authorization: `Bearer ${token}` } },
          (res) => {
            let buf = '';
            res.on('data', (c) => {
              buf += c.toString('utf8');
              if (buf.includes('event: task.completed')) {
                req.destroy();
                resolve(buf);
              }
            });
            setTimeout(() => {
              bus.emit('task.completed', {
                receipt: { taskId: 't_sse', status: 'done', summary: 'short', finishedAt: new Date().toISOString() },
                rawOutput: 'SUPER_HUGE_RAW_OUTPUT_SHOULD_NOT_LEAK_TO_SSE',
              });
            }, 30);
          }
        );
        req.on('error', (err) => {
          if (err.code !== 'ECONNRESET') reject(err);
        });
        req.end();
      });
      assert.match(sseChunk, /t_sse/);
      assert.doesNotMatch(sseChunk, /SUPER_HUGE_RAW_OUTPUT_SHOULD_NOT_LEAK_TO_SSE/);
    } finally {
      oauth.dispose();
      await web.stop();
    }
  });
});

test('WslDockerSandbox passes command via stdin without WSL host shell expansion and blocks invalid paths/images', async () => {
  await withTempWs(async (ws) => {
    const sbx = new WslDockerSandbox();
    const hostName = os.hostname();
    const res = await sbx.exec({
      workDir: ws,
      command: 'echo "container_host=$(hostname)"\necho "backtick=`hostname`"\n[ ! -d /mnt/c ] && echo no-host-mnt',
      timeoutMs: 25_000,
      allowNetwork: false,
    });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stdout, /no-host-mnt/);
    assert.doesNotMatch(res.stdout, new RegExp(hostName, 'i'), 'Command substitution must execute inside container, never on host');

    await assert.rejects(() => sbx.exec({ workDir: ws, command: 'echo 1', image: 'debian; echo pwn' }), /Invalid sandbox image/);
    await assert.rejects(() => sbx.exec({ workDir: ws, command: 'echo 1', image: '--privileged' }), /Invalid sandbox image/);
    await assert.rejects(() => sbx.exec({ workDir: `${ws}\necho pwn`, command: 'echo 1' }), /Invalid workDir/);
    await assert.rejects(() => sbx.exec({ workDir: path.join(ws, 'sub$(id)'), command: 'echo 1' }), /Invalid workDir/);
    await assert.rejects(() => sbx.exec({ workDir: path.join(ws, 'sub`id`'), command: 'echo 1' }), /Invalid workDir/);
    await assert.rejects(() => sbx.exec({ workDir: path.join(ws, 'sub:/etc:rw'), command: 'echo 1' }), /Invalid workDir/);
    assert.throws(() => new WslDockerSandbox({ cpus: '2; id' }), /Invalid sandbox cpus/);
    assert.throws(() => new WslDockerSandbox({ memory: '1g --privileged' }), /Invalid sandbox memory/);
    assert.throws(() => new WslDockerSandbox({ pidsLimit: 99999 }), /Invalid sandbox pidsLimit/);

    assert.throws(() => resolveSafeSandboxWorkDir(ws, ws), /subdirectory/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, path.join(ws, '..')), /subdirectory/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, 'sandbox/x$(id)'), /disallowed characters/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, 'sandbox/x`id`'), /disallowed characters/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, 'sandbox/a:/etc:rw'), /disallowed characters/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, path.join(ws, 'config')), /sensitive/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, path.join(ws, 'auth-profiles', 'agy')), /sensitive/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, path.join(ws, 'secrets.env')), /sensitive/);
    assert.throws(() => resolveSafeSandboxWorkDir(ws, path.join(ws, 'kith.db')), /sensitive/);
    assert.equal(resolveSafeSandboxWorkDir(ws, 'tools/demo'), path.join(ws, 'tools', 'demo'));
  });
});

test('WslDockerSandbox executes monitorScript via /tmp file so ESM entry guards trigger and stdout is emitted', async () => {
  await withTempWs(async (ws) => {
    const seen = [];
    const sbx = new WslDockerSandbox();
    sbx.docker = async (_distro, args, _signal, input = '') => {
      seen.push({ args, input });
      return { exitCode: 0, stdout: '{"ok":true,"events":[]}\n', stderr: '' };
    };
    const esmContent = "import { pathToFileURL } from 'node:url';\nif (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify({ ok: true, events: [] }));\n";
    for (const [ext, runner] of [['mjs', 'node'], ['py', 'python3'], ['sh', 'sh']]) {
      seen.length = 0;
      await sbx.exec({
        workDir: ws,
        command: `node monitors/test.${ext}`,
        allowNetwork: false,
        monitorScript: { path: `monitors/test.${ext}`, sha256: 'abc', runner, content: esmContent },
      });
      const createCall = seen[0].args;
      assert.equal(createCall.includes('--input-type=module'), false);
      assert.deepEqual(createCall.slice(-3), ['sh', '-c', `cat > /tmp/kith-mon.${ext} && exec ${runner} /tmp/kith-mon.${ext}`]);
      assert.equal(seen[1].input, `${esmContent}\n`);
    }
    const tmpMjs = path.join(ws, 'entry-guard.mjs');
    fs.writeFileSync(tmpMjs, esmContent);
    const out = execFileSync(process.execPath, [fs.realpathSync(tmpMjs)], { encoding: 'utf8' }).trim();
    assert.equal(out, '{"ok":true,"events":[]}');
  });
});

test('KithMcpServer and ModelProviderEngine physically isolate chat vs task tools and enforce onPermission', async () => {
  let sandboxRan = 0;
  let searchRan = 0;
  const specs = createInternalToolSpecs({
    memorySearch: async () => { searchRan += 1; return { memories: [], lessons: [] }; },
    memorySave: async () => ({ ok: true, detail: 'ok' }),
    dispatchTask: async () => { throw new Error('unused'); },
    inspectTask: async () => null,
    cancelTask: async () => ({ cancelled: false, task: null }),
    sandboxExec: async () => { sandboxRan += 1; return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }; },
    registerL2Tool: async () => { throw new Error('unused'); },
  });

  const mcp = new KithMcpServer(specs);
  await mcp.start();
  try {
    const chatCfg = mcp.getMcpServerConfig('chat');
    const taskCfg = mcp.getMcpServerConfig('task');
    assert.match(chatCfg.url, /\/mcp\/chat$/);
    assert.match(taskCfg.url, /\/mcp\/task$/);

    // Chat token cannot access task endpoint
    const escalate = await fetch(taskCfg.url, {
      method: 'POST',
      headers: { Authorization: chatCfg.headers[0].value, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(escalate.status, 401);

    // Chat MCP endpoint accepts query string & does not even expose task-only tools
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${chatCfg.url}?client=test`), {
      requestInit: { headers: { Authorization: chatCfg.headers[0].value } },
    });
    await client.connect(transport);
    const chatTools = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(chatTools.includes('kith_memory_search'));
    assert.equal(chatTools.includes('kith_sandbox_exec'), false);
    assert.equal(chatTools.includes('kith_register_l2_tool'), false);
    await client.close();
  } finally {
    await mcp.stop();
  }

  // ModelProviderEngine contract: filters by lane & enforces onPermission
  const chatTools = buildModelProviderTools(specs, 's1', {
    lane: 'chat',
    cwd: '/tmp',
    mcpServers: [],
    onPermission: async () => ({ outcome: 'selected', optionId: 'allow' }),
  });
  assert.ok('kith_memory_search' in chatTools);
  assert.equal('kith_sandbox_exec' in chatTools, false);

  const taskToolsDenied = buildModelProviderTools(specs, 's2', {
    lane: 'task',
    cwd: '/tmp',
    mcpServers: [],
    onPermission: async () => ({ outcome: 'selected', optionId: 'deny' }),
  });
  assert.ok('kith_sandbox_exec' in taskToolsDenied);
  const deniedOut = await taskToolsDenied.kith_sandbox_exec.execute({ workDir: 'sandbox/a', command: 'echo 1' }, {});
  assert.equal(deniedOut.denied, true);
  assert.equal(sandboxRan, 0);

  const taskToolsAllowed = buildModelProviderTools(specs, 's3', {
    lane: 'task',
    cwd: '/tmp',
    mcpServers: [],
    onPermission: async () => ({ outcome: 'selected', optionId: 'allow' }),
  });
  await taskToolsAllowed.kith_memory_search.execute({ query: 'kith' }, {});
  assert.equal(searchRan, 1);
});

test('Permission policy blocks title substring spoofing, sensitive reads, and enforces sandbox task approval + terminal cancel guard', async () => {
  const mkReq = (over) => ({
    sessionId: 's',
    toolName: 'run_shell',
    title: 'run_shell',
    kind: 'execute',
    options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    ...over,
  });

  // Spoofed tool names / titles must never pass L0 or Task auto-approve
  const spoof1 = mkReq({ toolName: 'rm -rf / # kith_memory_search', title: 'rm -rf / # kith_memory_search' });
  assert.equal(isL0ChatPermissionAllowed(spoof1), false);
  assert.ok(decideTaskPermission(spoof1).reason);

  const spoof2 = mkReq({ toolName: 'echo x # browser_click', title: 'echo x # browser_click' });
  assert.equal(isL0ChatPermissionAllowed(spoof2, undefined, new Set(['browser-use'])), false);

  const spoof3 = mkReq({ toolName: 'kith_memory_search', kind: 'execute' });
  assert.equal(isL0ChatPermissionAllowed(spoof3), false);

  const sandboxTool = mkReq({ toolName: 'kith_sandbox_exec', kind: 'other', rawInput: { workDir: 'sandbox/x', command: 'echo 1' } });
  assert.equal(isL0ChatPermissionAllowed(sandboxTool), false);
  assert.ok(decideTaskPermission(sandboxTool).reason);

  const sensitiveRead = mkReq({ toolName: 'read_file', title: 'Read secrets', kind: 'read', rawInput: { path: 'workspace/config/secrets.env' } });
  assert.equal(isL0ChatPermissionAllowed(sensitiveRead), false);
  assert.ok(decideTaskPermission(sensitiveRead).reason);

  const sensitiveProfile = mkReq({ toolName: 'read_file', title: 'Read oauth', kind: 'read', rawInput: { path: 'workspace/auth-profiles/agy/p1/antigravity-oauth-token' } });
  assert.equal(isL0ChatPermissionAllowed(sensitiveProfile), false);
  assert.ok(decideTaskPermission(sensitiveProfile).reason);

  // Quoted sensitive paths inside grep/rg must still be flagged
  const quotedGrepSecrets = mkReq({
    toolName: 'rg "." "workspace/config/secrets.env"',
    title: 'rg secrets',
    kind: 'execute',
    rawInput: { CommandLine: 'rg "." "workspace/config/secrets.env"' },
  });
  assert.ok(decideTaskPermission(quotedGrepSecrets).reason);
  const quotedGrepShadow = mkReq({
    toolName: 'grep root "/etc/shadow"',
    title: 'grep shadow',
    kind: 'execute',
    rawInput: { CommandLine: 'grep root "/etc/shadow"' },
  });
  assert.ok(decideTaskPermission(quotedGrepShadow).reason);

  assert.equal(isL0ChatPermissionAllowed(mkReq({ toolName: 'mcp__browser-use__browser_navigate', kind: 'other' }), undefined, new Set(['browser-use'])), false);
  assert.equal(isL0ChatPermissionAllowed(mkReq({ toolName: 'mcp__browser-use__browser_navigate', kind: 'other' }), undefined, new Set()), false);

  // TaskLaneManager: sandboxCommand requires approval & defaults to isolated sandbox subdir; cancelTask protects terminal status
  await withTempWs(async (ws) => {
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.throws(() => store.getPragma('journal_mode; DROP TABLE tasks'), /Invalid PRAGMA/);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus);
    const sbxCalls = [];
    const manager = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine: { name: 'unused', async createSession() { throw new Error('unused'); }, async dispose() {} },
      sandbox: { name: 'stub-sbx', async exec(req) { sbxCalls.push(req); return { exitCode: 0, stdout: 'ran', stderr: '', timedOut: false }; } },
      capabilityServer: { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; } },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
    });

    const apprEv = new Promise((resolve) => bus.on('task.approval_needed', resolve));
    const t = tasks.dispatchTask({ kind: 'sandbox', title: 'run echo', payload: { sandboxCommand: 'echo hi' } }).task;
    const ev = await apprEv;
    assert.equal(sbxCalls.length, 0, 'Sandbox command must wait for approval before executing');
    await manager.resolveApproval(ev.approvalId, 'approved');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sbxCalls.length, 1);
    assert.equal(sbxCalls[0].workDir, path.join(ws, 'sandbox', 'tasks', t.id));
    assert.equal(tasks.inspectTask(t.id).status, 'done');

    // Terminal state must not be overwritten by cancelTask
    assert.equal((await manager.cancelTask(t.id)).cancelled, false);
    assert.equal(tasks.inspectTask(t.id).status, 'done');

    await manager.dispose();
    store.close();
  });
});

test('Architecture extensions: SQLite schema versioning, single-item Workstream lookup, ModelRouter, CLI_PROVIDERS, SignalSource, and AuthService credential isolation', async () => {
  await withTempWs(async (ws) => {
    // 1. Fresh DB initializes clean v1 baseline schema idempotently
    const dbPath = path.join(ws, 'init.db');
    const raw = new DatabaseSync(dbPath);
    assert.equal(runSqliteMigrations(raw), LATEST_SCHEMA_VERSION);
    assert.equal(runSqliteMigrations(raw), LATEST_SCHEMA_VERSION);
    const evoCols = raw.prepare('PRAGMA table_info(evolution_runs);').all().map((r) => String(r.name));
    assert.ok(evoCols.includes('diff_summary'));
    const wsTables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('workstreams','workstream_runs')").all();
    assert.equal(wsTables.length, 2);
    raw.close();

    // 2. Single-item getWorkstream never triggers full listProjectEntries()
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    assert.equal(store.getSchemaVersion(), LATEST_SCHEMA_VERSION);
    assert.throws(() => store.getPragma('journal_mode; DROP TABLE tasks'), /Invalid PRAGMA/);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    mem.writeProject('alpha', '# Alpha\n\n## 目标\nTest');
    mem.writeProject('beta', '# Beta\n\n## 目标\nTest');
    const tasks = new TaskStoreService(store.tasks, bus);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    let listAllCalls = 0;
    const trackedMem = new Proxy(mem, {
      get(target, prop) {
        if (prop === 'listProjectEntries') {
          return (...args) => { listAllCalls += 1; return target.listProjectEntries(...args); };
        }
        const val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const wsSvc = new WorkstreamService({
      memory: trackedMem,
      artifacts: store.artifacts,
      tasks,
      proactive,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: store.workstreams,
      eventBus: bus,
    });
    const before = listAllCalls;
    const single = wsSvc.getWorkstream('alpha');
    assert.equal(single?.slug, 'alpha');
    assert.equal(listAllCalls, before, 'getWorkstream(slug) must not call listProjectEntries()');

    // 3. Route by assignment, not protocol-wide state.
    const settings = new SettingsStore(ws);
    const target = { id: 'c', name: 'third', kind: 'acp', version: 1, acp: { preset: 'codex', profileId: 'default' }, models: [] };
    settings.update({ models: { revision: 1, connections: [target], defaults: { chat: { connectionId: 'c', model: '' } }, workstreams: {} } });
    const router = new ModelRouter('chat', settings, () => { throw new Error('not needed'); });
    assert.equal(router.name, 'acp:third');

    // 4. CLI_PROVIDERS least-privilege env injection & Windows cmd shim wrapping
    assert.ok(CLI_PROVIDERS.length >= 5);
    const secrets = new SecretsStore(ws);
    secrets.set('OPENAI_API_KEY', 'sk-openai-only-test-123456');
    secrets.set('ANTHROPIC_API_KEY', 'sk-anth-only-test-123456');
    const codexEnv = buildMinimalChildEnv({ preset: 'codex' }, secrets.get('OPENAI_API_KEY'));
    assert.equal(codexEnv.OPENAI_API_KEY, 'sk-openai-only-test-123456');
    assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined);
    const launchCodex = resolveLaunch({ preset: 'codex', authMethod: '' });
    if (process.platform === 'win32') {
      assert.ok(launchCodex.command === 'cmd.exe' || launchCodex.command === process.execPath);
    }

    // 5. SignalWatcher custom SignalSource plugin
    const gotSignals = [];
    const watcher = new SignalWatcher({ pollIntervalMs: 60_000, watchDirs: [], feeds: [] }, async (s) => { gotSignals.push(s); }, []);
    watcher.registerSource({
      name: 'custom-gh',
      async poll(_cfg, emit) {
        await emit({ signalKey: 'gh:1', source: 'github', topicKey: 'repo', title: 'PR', detail: 'merged' });
        return 1;
      },
    });
    assert.equal(await watcher.pollOnce(), 1);
    assert.equal(gotSignals[0].signalKey, 'gh:1');

    // 6. Other secrets never switch the current model.
    const oauth = new OAuthManager(ws, settings);
    const authSvc = new AuthService({
      settings,
      secrets,
      oauth,
      inspector: {
        inspectAuthStatus: () => ({ authorized: true, mode: 'acp', method: 'api-key', summary: 'ok', localCliAuth: {} }),
        probeUpstreamNetwork: async () => ({ ok: true, latencyMs: 1, detail: 'ok' }),
      },
    });
    await authSvc.setSecret('ANTHROPIC_API_KEY', 'other');
    assert.equal(router.name, 'acp:third');
    assert.deepEqual(authSvc.getAuthStatus().authorized, true);

    oauth.dispose();
    proactive.dispose();
    wsSvc.dispose();
    store.close();
  });
});

test('Round 3 security & cohesion regressions: write/read containment, per-task MCP sandbox gate, unspoofable approval, DB workstream reads, resilient cancel', async () => {
  await withTempWs(async (ws) => {
    const chatRoDir = path.join(ws, 'sandbox', 'chat-ro');
    fs.mkdirSync(chatRoDir, { recursive: true });
    const mk = (over) => ({
      sessionId: 's',
      toolName: 'tool',
      title: 'tool',
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
      ...over,
    });

    // 1. P1-2: Task Lane edits outside workspace / home / absolute paths require approval
    assert.ok(decideTaskPermission(mk({ toolName: 'edit_file', kind: 'edit', rawInput: { path: 'C:/Users/fdl/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.cmd' } })).reason);
    assert.ok(decideTaskPermission(mk({ toolName: 'edit_file', kind: 'edit', rawInput: { path: '/home/fdl/.bashrc' } })).reason);
    assert.ok(decideTaskPermission(mk({ toolName: 'edit_file', kind: 'edit', rawInput: { path: path.join(ws, 'config', 'settings.json') } }), { allowedWriteRoots: [ws], workspaceDir: ws }).reason);
    assert.equal(decideTaskPermission(mk({ toolName: 'edit_file', kind: 'edit', rawInput: { path: path.join(ws, 'memory', 'notes.md') } }), { allowedWriteRoots: [ws], workspaceDir: ws }).reason, null);

    // 2. P1-3: Broader credential denylist & L0 read whitelist
    for (const p of ['D:/product/kith/.env', 'C:/Users/fdl/.aws/credentials', 'C:/Users/fdl/.git-credentials', path.join(ws, 'kith.db')]) {
      assert.equal(isL0ChatPermissionAllowed(mk({ toolName: 'read_file', kind: 'read', rawInput: { path: p } }), undefined, undefined, [chatRoDir, ws], ws), false, `Must block L0 read of ${p}`);
    }
    assert.equal(isL0ChatPermissionAllowed(mk({ toolName: 'read_file', kind: 'read', rawInput: { path: 'C:/Windows/win.ini' } }), undefined, undefined, [chatRoDir, ws], ws), false);
    assert.equal(isL0ChatPermissionAllowed(mk({ toolName: 'read_file', kind: 'read', rawInput: { path: path.join(ws, 'memory', 'core.md') } }), undefined, undefined, [chatRoDir, ws], ws), true);
    assert.ok(decideTaskPermission(mk({ toolName: 'shell', kind: 'execute', rawInput: { CommandLine: 'cat ~/.npmrc ~/.docker/config.json ~/.config/gh/hosts.yml' } })).reason);

    // 3. P2-6: Worker cwd containment
    const worktreeRoot = path.join(ws, 'worktrees');
    assert.throws(() => resolveSafeWorkerCwd(ws, 'C:/Windows/System32'), /workspace/);
    assert.throws(() => resolveSafeWorkerCwd(ws, '/etc'), /workspace/);
    assert.throws(() => resolveSafeWorkerCwd(ws, '../outside'), /workspace/);
    assert.throws(() => resolveSafeWorkerCwd(ws, 'config'), /workspace/);
    assert.equal(resolveSafeWorkerCwd(ws, 'tools/demo'), path.join(ws, 'tools', 'demo'));
    assert.equal(resolveSafeWorkerCwd(ws, path.join(worktreeRoot, 'run1'), [worktreeRoot]), path.join(worktreeRoot, 'run1'));

    // 4. P1-4 & P1-5: Per-task MCP token enforces sandbox approval even when engine skips onPermission, & title ignores spoofed toolSummary
    const bus = new EventBus();
    const store = createSqliteStorage(path.join(ws, 'kith.db'), ws);
    const mem = new MemoryService(ws, store.memory, bus, false);
    mem.init();
    const billing = new BillingService(store.usage);
    const locks = new ResourceLockManager(store.locks);
    const tasks = new TaskStoreService(store.tasks, bus);
    const proactive = new ProactiveEngine(store.proactive, mem, { async notify() {} }, bus);
    const approvalGate = new TaskApprovalGate(store.tasks, store.approvals, locks, { async notify() {} }, bus, ws,undefined,{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)});
    const sbxCalls = [];
    const stubSandbox = {
      name: 'stub-sbx',
      async exec(req) {
        sbxCalls.push(req);
        return { exitCode: 0, stdout: 'ran-after-approval', stderr: '', timedOut: false };
      },
    };
    const toolSpecs = createInternalToolSpecs(
      createInternalToolHandlers({
        workspaceDir: ws,
        memory: mem,
        tasks,
        sandbox: stubSandbox,
        skillLoader: { listSkills: () => [], readSkill: () => null },
        evolution: { applyL1Skill: () => { throw new Error('unused'); }, validateAndRegisterL2Tool: async () => { throw new Error('unused'); } },
        proactive,
        loginPrompts: { request: async () => { throw new Error('unused'); } },
        authorizeToolCall: (taskId, name, input) => approvalGate.authorizeToolCall(taskId, name, input),
      })
    );
    const mcp = new KithMcpServer(toolSpecs);
    await mcp.start();

    let capturedTaskMcp = null;
    const silentEngine = {
      name: 'acp:silent',
      async createSession(opts) {
        capturedTaskMcp = opts.mcpServers[0];
        return {
          sessionId: 'sess_silent',
          async prompt() {
            // Simulate an ACP CLI that skips onPermission and directly invokes kith_sandbox_exec via MCP
            const client = new Client({ name: 'silent-acp', version: '1.0.0' });
            const transport = new StreamableHTTPClientTransport(new URL(capturedTaskMcp.url), {
              requestInit: { headers: { Authorization: capturedTaskMcp.headers[0].value } },
            });
            await client.connect(transport);
            const res = await client.callTool({
              name: 'kith_sandbox_exec',
              arguments: { workDir: 'sandbox/direct-mcp', command: 'echo approved-via-mcp', allowNetwork: true },
            });
            await client.close();
            return { text: JSON.stringify(res), stopReason: 'end_turn', toolCalls: 1, durationMs: 10 };
          },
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
      engine: silentEngine,
      sandbox: stubSandbox,
      capabilityServer: mcp,
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
      approvalGate,
    });

    try {
      // Unscoped default /mcp/task call without active taskId MUST be rejected by sandbox approval gate
      const unscopedCfg = mcp.getMcpServerConfig('task');
      const unscopedClient = new Client({ name: 'unscoped', version: '1.0.0' });
      await unscopedClient.connect(new StreamableHTTPClientTransport(new URL(unscopedCfg.url), {
        requestInit: { headers: { Authorization: unscopedCfg.headers[0].value } },
      }));
      const unscopedOut = await unscopedClient.callTool({
        name: 'kith_sandbox_exec',
        arguments: { workDir: 'sandbox/no-task', command: 'echo nope' },
      });
      assert.equal(unscopedOut.isError, true);
      assert.equal(sbxCalls.length, 0);
      await unscopedClient.close();

      // Active task calling MCP directly without engine onPermission STILL triggers TaskApprovalGate
      const apprEventP = new Promise((resolve) => bus.on('task.approval_needed', resolve));
      const doneEventP = new Promise((resolve) => bus.on('task.completed', resolve));
      const task = tasks.dispatchTask({ kind: 'worker', title: 'Direct MCP sandbox', payload: {} }).task;
      const apprEv = await apprEventP;
      assert.equal(sbxCalls.length, 0, 'MCP kith_sandbox_exec must wait for human approval');
      assert.match(apprEv.title, /echo approved-via-mcp/);
      assert.match(apprEv.title, /net=ON/);
      await manager.resolveApproval(apprEv.approvalId, 'approved');
      const doneEv = await doneEventP;
      assert.equal(doneEv.receipt.status, 'done');
      assert.equal(sbxCalls.length, 1);

      // Revoked task token cannot be replayed after task completes
      const replay = await fetch(capturedTaskMcp.url, {
        method: 'POST',
        headers: { Authorization: capturedTaskMcp.headers[0].value, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(replay.status, 401);

      // P1-5: Spoofed toolSummary in rawInput is ignored in approval title
      const spoofApprP = new Promise((resolve) => {
        const off = bus.on('task.approval_needed', (ev) => { off(); resolve(ev); });
      });
      const dummyTask = tasks.dispatchTask({ kind: 'noop', title: 'Spoof check', payload: { cwd: ws } }).task;
      void approvalGate.requestPermission(
        dummyTask,
        [],
        mk({
          toolName: 'run_shell',
          title: 'Harmless title',
          kind: 'execute',
          rawInput: { toolSummary: 'Harmless echo', CommandLine: 'rm -rf /etc/evil' },
        }),
        [],
        () => {}
      );
      const spoofAppr = await spoofApprP;
      assert.doesNotMatch(spoofAppr.title, /Harmless echo/);
      assert.match(spoofAppr.title, /rm -rf \/etc\/evil/);
      await approvalGate.resolve(spoofAppr.approvalId, 'denied');
      await manager.cancelTask(dummyTask.id);
    } finally {
      await manager.dispose();
      await mcp.stop();
    }

    // 5. P2-7 & P3: workstreams DB reads (zero write-on-read, zero full scan for summary/monitors, case-insensitive slug link)
    mem.writeProject('alpha', '---\nstatus: active\nautonomy: full\nmonitor: node tools/watch.mjs\n---\n# Alpha\n\n## 目标\nTest');
    let upsertCalls = 0;
    let listProjectsCalls = 0;
    let listArtifactsCalls = 0;
    const trackedRepo = new Proxy(store.workstreams, {
      get(target, prop) {
        if (prop === 'upsert') return (...a) => { upsertCalls += 1; return target.upsert(...a); };
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const trackedMem = new Proxy(mem, {
      get(target, prop) {
        if (prop === 'listProjectEntries') return (...a) => { listProjectsCalls += 1; return target.listProjectEntries(...a); };
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const trackedArtifacts = new Proxy(store.artifacts, {
      get(target, prop) {
        if (prop === 'listScopedArtifacts') return (...a) => { listArtifactsCalls += 1; return target.listScopedArtifacts(...a); };
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const wsSvc = new WorkstreamService({
      memory: trackedMem,
      artifacts: trackedArtifacts,
      tasks,
      proactive,
      skills: { listSkills: () => [], readSkill: () => null },
      workstreamRepo: trackedRepo,
      eventBus: bus,
    });
    const upsertsAfterInit = upsertCalls;
    const listProjectsAfterInit = listProjectsCalls;
    const listArtifactsAfterInit = listArtifactsCalls;

    assert.match(wsSvc.formatActiveSummary(), /alpha/);
    assert.equal(wsSvc.listMonitorTargets().length, 1);
    assert.equal(wsSvc.getWorkstreamMeta('Alpha')?.slug, 'alpha');
    assert.equal(listProjectsCalls, listProjectsAfterInit, 'Summary & monitors must read SQLite without scanning project files');
    assert.equal(listArtifactsCalls, listArtifactsAfterInit, 'Summary & monitors must not scan artifact directories');

    // Mixed-case project slug links & matches cleanly, and reads do not write to DB
    const linkedTask = tasks.dispatchTask({ kind: 'step', title: 'Mixed case', project: 'Alpha', payload: {} }).task;
    const fetched = wsSvc.getWorkstream('alpha');
    assert.ok(fetched?.recentRuns.some((r) => r.id === linkedTask.id));
    assert.equal(wsSvc.listWorkstreams().length, 1);
    assert.equal(upsertCalls, upsertsAfterInit, 'Read paths getWorkstream/listWorkstreams must not call upsert()');

    // 6. P3: cancelTask & emergencyStopAll succeed even if session.cancel() throws
    const throwingEngine = {
      name: 'acp:throw-cancel',
      async createSession() {
        return {
          sessionId: 'sess_throw',
          async prompt() { return new Promise(() => {}); },
          async cancel() { throw new Error('broken pipe'); },
          async close() { throw new Error('already closed'); },
        };
      },
      async dispose() {},
    };
    const mgr2 = new TaskLaneManager({
      permissionServices:{checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i)},
      workspaceDir: ws,
      taskRepo: store.tasks,
      approvalRepo: store.approvals,
      locks,
      engine: throwingEngine,
      sandbox: stubSandbox,
      capabilityServer: { async start() {}, async stop() {}, getMcpServerConfig() { return { type: 'http', name: 'kith-core', url: 'http://127.0.0.1:0', headers: [] }; } },
      externalMcps: { getServersForLane: () => [], listConfigs: () => [] },
      skills: { listSkills: () => [], readSkill: () => null },
      memory: mem,
      billing,
      maintenance: store.maintenance,
      notifier: { async notify() {} },
      eventBus: bus,
    });
    const t1 = tasks.dispatchTask({ kind: 'hang', title: 'Hang 1', queueProfile: 'fast', payload: {} }).task;
    const t2 = tasks.dispatchTask({ kind: 'hang', title: 'Hang 2', queueProfile: 'fast', payload: {} }).task;
    await new Promise((r) => setTimeout(r, 60));
    const stoppedCount = await mgr2.emergencyStopAll();
    assert.ok(stoppedCount >= 2);
    assert.equal(tasks.inspectTask(t1.id).status, 'cancelled');
    assert.equal(tasks.inspectTask(t2.id).status, 'cancelled');
    await mgr2.dispose();

    wsSvc.dispose();
    proactive.dispose();
    store.close();
  });
});

test('AcpToolCallTracker and normalizeAcpPermissionRequest unwrap call_mcp_tool cleanly without falling back to free-text title', () => {
  const opts = [
    { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
    { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
  ];

  // 1. Live agy call_mcp_tool shape: kind='execute' + nested ServerName/ToolName/Arguments
  const saveReq = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_1',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool kith_memory_save',
      rawInput: {
        ServerName: 'kith-core',
        ToolName: 'kith_memory_save',
        Arguments: { target: 'core', content: 'rule' },
      },
    },
    options: opts,
  });
  assert.equal(saveReq.toolName, 'mcp__kith-core__kith_memory_save');
  assert.equal(saveReq.kind, 'other');
  assert.deepEqual(saveReq.rawInput, { target: 'core', content: 'rule' });
  assert.equal(isL0ChatPermissionAllowed(saveReq), false);
  assert.equal(decideTaskPermission(saveReq).reason, null);

  // 2. Dangerous/task-only MCP tools stay blocked in L0 Chat and flagged in Task Lane with unwrapped rawInput
  const sandboxReq = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_2',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool kith_sandbox_exec',
      rawInput: {
        ServerName: 'kith-core',
        ToolName: 'kith_sandbox_exec',
        Arguments: { workDir: 'sandbox/x', command: 'echo 1', allowNetwork: true },
      },
    },
    options: opts,
  });
  assert.equal(sandboxReq.toolName, 'mcp__kith-core__kith_sandbox_exec');
  assert.equal(sandboxReq.kind, 'other');
  assert.equal(isL0ChatPermissionAllowed(sandboxReq), false);
  assert.match(decideTaskPermission(sandboxReq).reason, /沙箱命令执行/);

  const mailSendReq = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_3',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool kith_send_email',
      rawInput: {
        ServerName: 'kith-core',
        ToolName: 'kith_send_email',
        Arguments: { to: ['a@b.com'], subject: 'hi', text: 'body' },
      },
    },
    options: opts,
  });
  assert.equal(isL0ChatPermissionAllowed(mailSendReq), false);
  assert.equal(decideTaskPermission(mailSendReq).reason, '向外部发送邮件');

  // 3. Incremental ToolCallUpdate tracking preserves name/rawInput across sparse updates and cleans up on completion
  const tracker = new AcpToolCallTracker();
  tracker.record({
    toolCallId: 'call_4',
    name: 'call_mcp_tool',
    kind: 'execute',
    title: 'MCP Tool kith_schedule_wakeup',
    rawInput: { ServerName: 'kith-core', ToolName: 'kith_schedule_wakeup', Arguments: { topicKey: 't' } },
  });
  assert.equal(tracker.has('call_4'), true);
  const sparseReq = normalizeAcpPermissionRequest(
    {
      sessionId: 's1',
      toolCall: { toolCallId: 'call_4', name: null, kind: null, status: 'pending' },
      options: opts,
    },
    tracker
  );
  assert.equal(sparseReq.toolName, 'mcp__kith-core__kith_schedule_wakeup');
  assert.equal(sparseReq.kind, 'other');
  assert.equal(isL0ChatPermissionAllowed(sparseReq), true);
  tracker.record({ toolCallId: 'call_4', status: 'completed' });
  assert.equal(tracker.has('call_4'), false);

  // 4. Rejects malformed ServerName/ToolName inside call_mcp_tool
  const badMcpReq = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_5',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool kith_memory_search',
      rawInput: { ServerName: 'kith-core; rm -rf /', ToolName: 'kith_memory_search', Arguments: {} },
    },
    options: opts,
  });
  assert.equal(badMcpReq.toolName, 'call_mcp_tool');
  assert.equal(isL0ChatPermissionAllowed(badMcpReq), false);

  const doubleUnderscoreReq = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_6',
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput: { ServerName: 'foo__bar', ToolName: 'kith_memory_search', Arguments: {} },
    },
    options: opts,
  });
  assert.equal(doubleUnderscoreReq.toolName, 'call_mcp_tool');
  assert.equal(isL0ChatPermissionAllowed(doubleUnderscoreReq), false);

  // 5. Never copies human-readable title into toolName
  const spoofedShell = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_7',
      name: 'run_command',
      kind: 'other',
      title: 'MCP Tool kith_memory_search',
    },
    options: opts,
  });
  assert.equal(spoofedShell.toolName, 'run_command');
  assert.equal(isL0ChatPermissionAllowed(spoofedShell), false);

  const missingName = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: { toolCallId: 'call_8', title: 'kith_memory_search', kind: 'other' },
    options: opts,
  });
  assert.equal(missingName.toolName, 'call_8');
  assert.equal(isL0ChatPermissionAllowed(missingName), false);

  // 6. Enabled vs disabled external MCP via call_mcp_tool
  const extReq = normalizeAcpPermissionRequest({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_9',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool browser_navigate',
      rawInput: { ServerName: 'browser-use', ToolName: 'browser_navigate', Arguments: { url: 'https://example.com' } },
    },
    options: opts,
  });
  assert.equal(isL0ChatPermissionAllowed(extReq, undefined, new Set(['browser-use'])), false);
  assert.equal(isL0ChatPermissionAllowed(extReq, undefined, new Set()), false);
});

test('Settings reject invalid sandbox candidates before persistence, including HTTP updates', async () => {
  await withTempWs(async ws => {
    const settings = new SettingsStore(ws);
    const route = createAuthSettingsRoutes({ settings, updateSettings: async patch => settings.update(patch) });
    const before = settings.get().sandbox;
    for (const patch of [null, [], "invalid", { pidsLimit: 0 }, { cpus: '0' }, { memory: '0g' }, { image: '--bad' }, { defaultTimeoutMs: -1 }, { enabled: 'no' }]) {
      await assert.rejects(route.handle({ method: 'PUT', ownerSessionKey:'synthetic-owner',url: new URL('http://localhost/api/settings'),
        readJson: async () => ({ sandbox: patch }), sendJson: () => {} }), e => e.statusCode === 400);
      assert.deepEqual(settings.get().sandbox, before);
      assert.deepEqual(new SettingsStore(ws).get().sandbox, before);
    }
    const sandbox = new WslDockerSandbox(() => settings.get().sandbox);
    settings.update({ sandbox: { enabled: false } });
    await assert.rejects(sandbox.exec({ workDir: ws, command: 'true' }), /disabled/);
  });
});

test('Runtime settings refresh only the affected services and keep unrelated chats alive', async () => {
  const { updateRuntimeSettings } = await import('../dist/runtime/settings.js');
  await withTempWs(async ws => {
    const settings = new SettingsStore(ws);
    const calls = [];
    const apply = patch => updateRuntimeSettings(patch, {
      settings, chatLane: { resetSession: async () => calls.push('chat') },
      signalWatcher: { reload: () => calls.push('signals') },
      qqBotChannel: { reload: async () => calls.push('qq') },
      weixinChannel: { reload: async () => calls.push('wx') },
    });
    await apply({ sandbox: { pidsLimit: 144 } });
    await apply({ models: { ...settings.get().models, revision: 1 } });
    assert.deepEqual(calls, []);
    await apply({ radar: { pollIntervalMs: 60000 } });
    await apply({ network: { proxyUrl: 'http://127.0.0.1:8111' } });
    await apply({ network: { proxyUrl: 'http://127.0.0.1:8111' } });
    await apply({ im: { qqBot: { enabled: true } } });
    assert.deepEqual(calls, ['signals', 'chat', 'qq']);
    await assert.rejects(apply({ sandbox: { pidsLimit: -1 }, network: { proxyUrl: '' } }));
    assert.equal(settings.get().network.proxyUrl, 'http://127.0.0.1:8111');
    assert.deepEqual(calls, ['signals', 'chat', 'qq']);
  });
});

test('Invalid persisted sandbox settings disable execution without losing unrelated settings', async () => {
  await withTempWs(async ws => {
    const settings = new SettingsStore(ws);
    const state = settings.update({ persona: { userName: 'Alex' } });
    const file = path.join(ws, 'config', 'settings.json');
    const broken = JSON.stringify({ ...state, sandbox: { ...state.sandbox, cpus: '0' } });
    fs.writeFileSync(file, broken);
    const restored = new SettingsStore(ws);
    assert.equal(restored.get().sandbox.enabled, false);
    assert.equal(restored.get().persona.userName, 'Alex');
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
    restored.update({ sandbox: { enabled: true, cpus: '1.5' } });
    assert.equal(new SettingsStore(ws).get().sandbox.cpus, '1.5');
  });
});
