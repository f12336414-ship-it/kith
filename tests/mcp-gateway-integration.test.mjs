import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { bridgeHttpMcpServers } from '../dist/adapters/engines/acp/acp-launch.js';
import { connectExternalMcpTools } from '../dist/adapters/engines/llm/mcp-tool-bridge.js';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { browserServers } from '../dist/runtime/model-routing.js';
import { resolveTaskBrowserCdpUrl, taskResources } from '../dist/runtime/tasks/task-resources.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSecrets(map) {
  return { get: (k) => map[k] };
}

test('MemoryHttpClient routes MCP via mcpGatewayUrl with SSE parsing and keeps REST on baseUrl', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), method: init.method, auth: init.headers.Authorization, accept: init.headers.Accept });
    const u = String(url);
    if (u.includes('/v1/health')) {
      return new Response(JSON.stringify({ ok: true, committedSeq: 12 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.includes('/mcp/kith/memory/')) {
      const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ items: [], routedTo: u }) }] } })}\n\n`;
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('not found', { status: 404 });
  };

  const client = new MemoryHttpClient({
    baseUrl: 'http://127.0.0.1:3195',
    mcpGatewayUrl: 'http://127.0.0.1:3000/mcp/kith/memory/',
    secrets: makeSecrets({
      MEMORY_SYNC_TOKEN: 'sync_tok',
      GW_KEY_KITH_MEM_SUPERVISOR: 'gw_sup',
      GW_KEY_KITH_MEM_MUTATOR: 'gw_mut',
      GW_KEY_KITH_MEM_WORK_CSDN_OPS: 'gw_csdn',
    }),
    fetchImpl,
  });

  const h = await client.health();
  assert.equal(h.committedSeq, 12);
  const sup = await client.recall({ query: 'abc' }, { role: 'supervisor' });
  assert.equal(sup.routedTo, 'http://127.0.0.1:3000/mcp/kith/memory/supervisor');
  const work = await client.recall({ query: 'abc' }, { role: 'work', workSlug: 'csdn-ops' });
  assert.equal(work.routedTo, 'http://127.0.0.1:3000/mcp/kith/memory/work/csdn-ops');
  const mut = await client.forget({ targetKind: 'event', targetId: 'e1', operationId: 'op1' }, { role: 'mutator' });
  assert.equal(mut.routedTo, 'http://127.0.0.1:3000/mcp/kith/memory/mutator');

  assert.equal(seen[0].url, 'http://127.0.0.1:3195/v1/health');
  assert.equal(seen[0].auth, 'Bearer sync_tok');
  assert.equal(seen[1].auth, 'Bearer gw_sup');
  assert.equal(seen[1].accept, 'application/json, text/event-stream');
  assert.equal(seen[2].auth, 'Bearer gw_csdn');
  assert.equal(seen[3].auth, 'Bearer gw_mut');
});

test('ExternalMcpManager preserves HTTP gateway kith-browser; taskResources and browserServers support api and non-http acp', () => {
  const ws = tmpDir('kith-gw-mcp-');
  try {
    const mcps = new ExternalMcpManager(ws, makeSecrets({ GW_AUTH_KITH_BROWSER: 'Bearer gw_br' }));
    mcps.saveConfigs([{
      name: 'kith-browser',
      transport: 'http',
      url: 'http://127.0.0.1:3000/mcp/browser',
      headerSecrets: { Authorization: 'GW_AUTH_KITH_BROWSER' },
      env: { BU_CDP_URL: 'http://127.0.0.1:9222' },
      allowedLanes: ['task'],
      tags: ['browser', 'web'],
      riskLevel: 'medium',
      enabled: true,
    }]);
    mcps.ensureBuiltinBrowser({ command: '/node', scriptPath: '/mcp.js', cdpUrl: 'http://127.0.0.1:9222', workspaceDir: ws });
    const after = mcps.listConfigs();
    assert.equal(after.length, 1);
    assert.equal(after[0].transport, 'http');
    assert.equal(after[0].url, 'http://127.0.0.1:3000/mcp/browser');

    const task = {
      id: 't1', kind: 'research', title: 'browse', scopeId: 'main',
      payloadJson: JSON.stringify({ mcpTags: ['browser'] }),
      queueProfile: 'fast', sideEffect: false, status: 'pending',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const mounts = taskResources(task, mcps);
    assert.equal(mounts.servers.length, 1);
    assert.equal(mounts.servers[0].type, 'http');
    assert.equal(resolveTaskBrowserCdpUrl(mounts), 'http://127.0.0.1:9222');

    const apiTarget = { id: 'a1', name: 'API', kind: 'api', version: 1, models: ['m'], maxTasks: 2, provider: 'openai', baseUrl: '', httpMcp: false };
    const acpNoHttp = { id: 'c1', name: 'ACP', kind: 'acp', version: 1, models: [], maxTasks: 2, httpMcp: false, acp: { preset: 'custom', customCommand: 'x' } };
    assert.equal(browserServers(mcps, apiTarget).length, 1);
    assert.equal(browserServers(mcps, acpNoHttp).length, 1);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('connectExternalMcpTools connects to HTTP MCP, enforces onPermission, and mcp-stdio-shim bridges SSE with env auth', async () => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { z } = await import('zod');

  let authSeen = null;
  let calls = 0;
  const httpSrv = http.createServer(async (req, res) => {
    authSeen = req.headers.authorization;
    if (authSeen !== 'Bearer gw_secret') { res.writeHead(401); res.end('Unauthorized'); return; }
    const mcp = new McpServer({ name: 'demo', version: '0.1.0' });
    mcp.registerTool('echo_sum', { description: 'Add two numbers', inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => {
      calls += 1;
      return { content: [{ type: 'text', text: JSON.stringify({ sum: a + b }) }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise((r) => httpSrv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${httpSrv.address().port}/mcp`;

  try {
    // 1. ModelProviderEngine MCP tool bridge + permission allow/deny
    let allow = false;
    const bridge = await connectExternalMcpTools(
      [{ type: 'http', name: 'gw-demo', url, headers: [{ name: 'Authorization', value: 'Bearer gw_secret' }] }],
      'sess_1',
      {
        onPermission: async () => allow
          ? { outcome: 'selected', optionId: 'allow' }
          : { outcome: 'selected', optionId: 'deny' },
      },
    );
    try {
      assert.deepEqual(bridge.warnings, []);
      const t = bridge.tools.mcp__gw_demo__echo_sum ?? bridge.tools['mcp__gw-demo__echo_sum'];
      assert.ok(t, `expected mcp__gw-demo__echo_sum, got ${Object.keys(bridge.tools)}`);
      const denied = await t.execute({ a: 2, b: 3 }, { toolCallId: 'c1', messages: [] });
      assert.equal(denied.denied, true);
      assert.equal(calls, 0);
      allow = true;
      const ok = await t.execute({ a: 2, b: 3 }, { toolCallId: 'c2', messages: [] });
      assert.deepEqual(ok, { sum: 5 });
      assert.equal(calls, 1);
    } finally {
      await bridge.close();
    }

    // 2. bridgeHttpMcpServers + compiled mcp-stdio-shim.js
    const shimPath = path.resolve('dist/adapters/capabilities/mcp-stdio-shim.js');
    const bridged = bridgeHttpMcpServers(
      [{ type: 'http', name: 'gw-demo', url, headers: [{ name: 'Authorization', value: 'Bearer gw_secret' }] }],
      shimPath,
    );
    assert.equal(bridged.length, 1);
    assert.equal('type' in bridged[0], false);
    assert.equal(bridged[0].args.join(' ').includes('gw_secret'), false, 'secret must NEVER be in CLI args');
    const envObj = Object.fromEntries(bridged[0].env.map((e) => [e.name, e.value]));
    const child = spawn(bridged[0].command, bridged[0].args, { env: { ...process.env, ...envObj }, stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = readline.createInterface({ input: child.stdout });
    const nextMsg = () => new Promise((resolve) => rl.once('line', (l) => resolve(JSON.parse(l))));
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
      const initRes = await nextMsg();
      assert.equal(initRes.id, 1);
      assert.equal(initRes.result.serverInfo.name, 'demo');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo_sum', arguments: { a: 7, b: 8 } } }) + '\n');
      const callRes = await nextMsg();
      assert.deepEqual(JSON.parse(callRes.result.content[0].text), { sum: 15 });
      assert.equal(authSeen, 'Bearer gw_secret');
    } finally {
      child.stdin.end();
      await new Promise((r) => child.once('exit', r));
    }
  } finally {
    await new Promise((r) => httpSrv.close(r));
  }
});
