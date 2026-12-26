import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createMemoryServiceRoutes } from '../dist/adapters/channels/web-routes-memory-service.js';
import { MemoryHttpClient } from '../dist/adapters/memory/memory-http-client.js';
import { DEFAULT_MEMORY_SERVICE_SETTINGS } from '../dist/contracts/settings-types.js';
import { MemoryRecallBridge } from '../dist/runtime/memory/memory-recall-bridge.js';

function makeSecrets(map = {}) {
  return {
    get: (k) => map[k] ?? {
      MEMORY_SYNC_TOKEN: 'sync_tok',
      MEMORY_SUPERVISOR_TOKEN: 'sup_tok',
      GW_KEY_KITH_MEM_SUPERVISOR: 'gw_sup',
      GW_KEY_KITH_MEM_WORK_ALPHA: 'gw_alpha',
    }[k],
  };
}

async function invokeRoute(module, method, pathWithQuery) {
  let statusCode = 0;
  let payload = null;
  const url = new URL(`http://127.0.0.1:3190${pathWithQuery}`);
  const handled = await module.handle({
    method,
    url,
    readJson: async () => ({}),
    sendJson: (status, body) => { statusCode = status; payload = body; },
  });
  assert.equal(handled, true);
  return { statusCode, payload };
}

test('Bug 3: MemoryRecallBridge propagates sidecarBudgetMs and MemoryHttpClient forwards sidecar_budget_ms', async () => {
  const seenArgs = [];
  const client = new MemoryHttpClient({
    baseUrl: 'http://127.0.0.1:3195',
    mcpGatewayUrl: 'http://127.0.0.1:3000/mcp/kith/memory',
    secrets: makeSecrets(),
    fetchImpl: async (_url, init) => {
      const rpc = JSON.parse(String(init.body));
      seenArgs.push(rpc.params.arguments);
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              items: [{ targetKind: 'memory', id: 'm1', revision: 1, kind: 'fact', text: 'primary hit', basis: 'user_explicit', historicalOnly: false, sourceEventIds: [], artifactIds: [], occurredAt: '2026-12-01T00:00:00Z', source: 'primary' }],
              recentUnextractedEvents: [],
              suppressedStaleMemoryIds: [],
              committedSeq: 10,
              indexedThrough: 10,
              extractedThrough: 10,
              indexLagSeq: 0,
              tailScanned: false,
              engineStatus: 'ok',
              degraded: false,
              sidecarStatus: 'ok',
              sidecarLatencyMs: 25,
            }),
          }],
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const bridge = new MemoryRecallBridge({
    client: { recall: (req, opts) => client.recall(req, { role: 'supervisor' }, opts) },
    getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700 }),
  });

  const chatRes = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: 'primary' });
  assert.ok(chatRes?.includes('primary hit'));
  assert.equal(seenArgs[0].sidecar_budget_ms, 450);

  const workerRes = await bridge.recallForWorkerTask({ scopeId: 'ws:alpha', query: 'primary' });
  assert.ok(workerRes?.includes('primary hit'));
  assert.equal(seenArgs[1].sidecar_budget_ms, 450);

  const tel = client.getTelemetry();
  assert.equal(tel.semantic.ok, true);
  assert.equal(tel.semantic.lastLatencyMs, 25);
  assert.equal(tel.mcpRead.supervisor.ok, true);
});

test('Bug 3: control, fast-error, and slow-900ms recall degrade cleanly inside 700ms preserving primary hit', async () => {
  const modeRef = { mode: 'control' };
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const budget = rpc.params?.arguments?.sidecar_budget_ms ?? 500;

    let sidecarStatus = 'ok';
    let degraded = false;
    if (modeRef.mode === 'fast-error') {
      sidecarStatus = 'error';
      degraded = true;
    } else if (modeRef.mode === 'slow-900ms') {
      const waitMs = Math.min(900, budget);
      await new Promise((r) => setTimeout(r, waitMs));
      if (900 > budget) {
        sidecarStatus = 'timeout';
        degraded = true;
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            items: [{ targetKind: 'memory', id: 'm-pri', revision: 1, kind: 'decision', text: 'SQLite primary decision', basis: 'user_explicit', historicalOnly: false, sourceEventIds: ['e1'], artifactIds: [], occurredAt: '2026-12-20T00:00:00Z', source: 'primary' }],
            recentUnextractedEvents: [],
            suppressedStaleMemoryIds: [],
            committedSeq: 5,
            indexedThrough: 5,
            extractedThrough: 5,
            indexLagSeq: 0,
            tailScanned: false,
            engineStatus: 'ok',
            degraded,
            sidecarStatus,
            sidecarLatencyMs: modeRef.mode === 'slow-900ms' ? budget : 10,
          }),
        }],
      },
    }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const client = new MemoryHttpClient({
      baseUrl: `http://127.0.0.1:${port}`,
      mcpGatewayUrl: `http://127.0.0.1:${port}/mcp/kith/memory`,
      secrets: makeSecrets(),
    });
    const bridge = new MemoryRecallBridge({
      client: { recall: (req, opts) => client.recall(req, { role: 'supervisor' }, opts) },
      getSettings: () => ({ ...DEFAULT_MEMORY_SERVICE_SETTINGS, enabled: true, autoRecall: true, primaryTimeoutMs: 150, semanticTimeoutMs: 700 }),
    });

    // Control
    modeRef.mode = 'control';
    const cBlock = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'c1', query: 'SQLite' });
    assert.ok(cBlock?.includes('SQLite primary decision'));
    assert.equal(client.getTelemetry().semantic.ok, true);

    // Fast error
    modeRef.mode = 'fast-error';
    const eBlock = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 'e1', query: 'SQLite' });
    assert.ok(eBlock?.includes('SQLite primary decision'));
    assert.equal(client.getTelemetry().semantic.ok, false);
    assert.equal(client.getTelemetry().semantic.status, 'error');

    // Slow 900ms -> bounded by sidecarBudgetMs (450ms), returns primary hit inside 700ms with degraded=true
    modeRef.mode = 'slow-900ms';
    const t0 = Date.now();
    const sBlock = await bridge.recallForChatTurn({ scopeId: 'main', sessionId: 's1', query: 'SQLite' });
    const elapsed = Date.now() - t0;
    assert.ok(sBlock?.includes('SQLite primary decision'));
    assert.ok(elapsed < 700, `expected <700ms, got ${elapsed}ms`);
    assert.equal(client.getTelemetry().semantic.status, 'timeout');
    assert.equal(client.getTelemetry().semantic.ok, false);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('gateway-offline health returns HTTP 200 with ok=false, mcpRead.ok=false, sync.ok=true, never bypassing gateway', async () => {
  const seenUrls = [];
  const client = new MemoryHttpClient({
    baseUrl: 'http://127.0.0.1:3195',
    mcpGatewayUrl: 'http://127.0.0.1:3000/mcp/kith/memory',
    secrets: makeSecrets(),
    fetchImpl: async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u === 'http://127.0.0.1:3195/v1/health') {
        return new Response(JSON.stringify({
          ok: true,
          committedSeq: 42,
          indexLagSeq: 0,
          engineStatus: 'ok',
          sidecar: { configured: true, status: 'ok', lastLatencyMs: 18 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u === 'http://127.0.0.1:3000/mcp/kith/memory/supervisor') {
        throw new Error('ECONNREFUSED gateway offline');
      }
      throw new Error(`Unexpected bypass URL: ${u}`);
    },
  });

  const route = createMemoryServiceRoutes({
    isEnabled: () => true,
    getClient: () => client,
    syncNow: async () => ({}),
    getOutboxStats: () => ({ pending: 1, sending: 0, acked: 10, conflict: 0, failed: 0, lastCursorSeq: 42 }),
  });

  const { statusCode, payload } = await invokeRoute(route, 'GET', '/api/memory/v2/health');
  assert.equal(statusCode, 200);
  assert.equal(payload.enabled, true);
  assert.equal(payload.ok, false);
  assert.equal(payload.degraded, true);
  assert.equal(payload.subsystems.sync.ok, true);
  assert.equal(payload.subsystems.sync.committedSeq, 42);
  assert.equal(payload.subsystems.sync.pending, 1);
  assert.equal(payload.subsystems.mcpRead.ok, false);
  assert.equal(payload.subsystems.mcpRead.viaGateway, true);
  assert.equal(payload.subsystems.mcpRead.roles.supervisor.ok, false);
  assert.equal(payload.subsystems.semantic.ok, true);
  assert.ok(!seenUrls.includes('http://127.0.0.1:3195/mcp'), 'must never bypass MCP gateway');

  // Unconfigured optional routes return 503
  assert.equal((await invokeRoute(route, 'POST', '/api/memory/v2/sync-workstreams')).statusCode, 503);
  assert.equal((await invokeRoute(route, 'GET', '/api/memory/v2/permission-audit')).statusCode, 503);
});

test('health rolls up outbox conflicts, outbox failures, and work role read failures to top-level degraded=true', async () => {
  const cases = [
    { name: 'clean', outbox: { pending: 0, sending: 0, acked: 5, conflict: 0, failed: 0, lastCursorSeq: 10 }, mcpRead: {}, expectDegraded: false, expectSyncStatus: 'ok', expectMcpDegraded: false },
    { name: 'outbox-conflict', outbox: { pending: 0, sending: 0, acked: 5, conflict: 1, failed: 0, lastCursorSeq: 10 }, mcpRead: {}, expectDegraded: true, expectSyncStatus: 'degraded', expectMcpDegraded: false },
    { name: 'outbox-failed', outbox: { pending: 0, sending: 0, acked: 5, conflict: 0, failed: 2, lastCursorSeq: 10 }, mcpRead: {}, expectDegraded: true, expectSyncStatus: 'degraded', expectMcpDegraded: false },
    { name: 'work-read-failed', outbox: { pending: 0, sending: 0, acked: 5, conflict: 0, failed: 0, lastCursorSeq: 10 }, mcpRead: { 'work:test': { ok: false, lastError: 'HTTP 401' } }, expectDegraded: true, expectSyncStatus: 'ok', expectMcpDegraded: true },
  ];

  for (const c of cases) {
    const client = {
      health: async () => ({ ok: true, committedSeq: 10, indexLagSeq: 0, engineStatus: 'ok', sidecar: { configured: true, status: 'ok' } }),
      probeMcp: async () => ({ ok: true, viaGateway: true, tools: ['memory_recall'], toolCount: 1, roleKey: 'supervisor', checkedAt: new Date().toISOString() }),
      getTelemetry: () => ({ sync: { ok: true }, mcpRead: c.mcpRead, semantic: { ok: true, status: 'ok' } }),
    };
    const route = createMemoryServiceRoutes({
      isEnabled: () => true,
      getClient: () => client,
      syncNow: async () => ({}),
      getOutboxStats: () => c.outbox,
    });
    const { statusCode, payload } = await invokeRoute(route, 'GET', '/api/memory/v2/health');
    assert.equal(statusCode, 200, c.name);
    assert.equal(payload.degraded, c.expectDegraded, `${c.name}: degraded`);
    assert.equal(payload.subsystems.sync.status, c.expectSyncStatus, `${c.name}: sync.status`);
    assert.equal(payload.subsystems.mcpRead.degraded, c.expectMcpDegraded, `${c.name}: mcpRead.degraded`);
  }
});
