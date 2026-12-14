import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { AcpEngine } from '../dist/adapters/engines/acp/acp-engine.js';
import { ModelProviderEngine } from '../dist/adapters/engines/llm/model-provider-engine.js';
import { LangfuseObserver } from '../dist/adapters/observability/langfuse-observer.js';
import { SCHEMA_SQL } from '../dist/adapters/storage/sqlite-schema.js';
import { SqliteUsageStore } from '../dist/adapters/storage/sqlite-usage-store.js';
import { BillingService } from '../dist/domain/billing/billing-service.js';

const fakeSecrets = { get: () => 'synthetic-key' };
const sessionOptions = {
  cwd: '.', mcpServers: [], onPermission: async () => ({ outcome: 'selected', optionId: 'allow' }),
};

function modelSettings(baseUrl = 'http://127.0.0.1:1/v1') {
  return { provider: 'openai-compatible', model: 'stub', baseUrl, apiKeySecretName: 'FAKE' };
}

function chunk(delta, finishReason = null) {
  return { id: 'demo', model: 'stub', created: 1234, choices: [{ index: 0, delta, finish_reason: finishReason }] };
}

function sse(chunks) {
  const body = chunks.map((item) => 'data: ' + JSON.stringify(item) + '\n\n').join('') + 'data: [DONE]\n\n';
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

function toolResponse(name) {
  return sse([
    chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: '{}' } }] }),
    chunk({}, 'tool_calls'),
  ]);
}

function textResponse(text = 'OK') {
  return sse([chunk({ content: text }), chunk({}, 'stop')]);
}

test('direct model accepts JSON text and commits successful tool messages without replaying a failed attachment', async (t) => {
  // Let Node 22 deliver module-load warnings before capturing model-call errors.
  await new Promise(resolve => setImmediate(resolve));
  const requests = [];
  const fetch = globalThis.fetch;
  const consoleErrors = [];
  const oldConsoleError = console.error;
  console.error = (...args) => consoleErrors.push(args);
  globalThis.fetch = async (url, init) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    const body = JSON.parse(init.body);
    requests.push(body.messages);
    if (requests.length === 1) return toolResponse('demo_read');
    if (body.messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url'))) {
      return Response.json({ error: { message: 'upstream private excerpt', type: 'invalid_request_error' } }, {
        status: 400, headers: { 'x-request-id': 'req_demo' },
      });
    }
    return textResponse();
  };
  const engine = new ModelProviderEngine(modelSettings(), fakeSecrets, [
    { name: 'demo_read', lane: 'chat', description: 'Read demo data', parameters: {}, execute: async () => ({ value: 'saved tool result' }) },
  ]);
  t.after(async () => {
    globalThis.fetch = fetch;
    console.error = oldConsoleError;
    await engine.dispose();
  });
  const session = await engine.createSession(sessionOptions);
  const json = { name: 'settings.json', mimeType: 'application/json', dataBase64: Buffer.from('{"test":true}').toString('base64') };
  assert.equal((await session.prompt('Read the attachment.', undefined, [json])).text, 'OK');
  assert.match(JSON.stringify(requests[0]), /Attachment settings\.json/);
  assert.ok(requests[1].some((message) => message.role === 'tool'));
  const image = { name: 'pixel.png', mimeType: 'image/png', dataBase64: Buffer.from('placeholder').toString('base64') };
  await assert.rejects(session.prompt('Will fail', undefined, [image]), (error) => {
    assert.match(error.message, /HTTP 400.*req_demo/);
    assert.doesNotMatch(error.message, /private excerpt/);
    assert.equal(error.requestBodyValues, undefined);
    return true;
  });
  assert.equal((await session.prompt('Text-only recovery')).text, 'OK');
  assert.ok(requests[3].some((message) => message.role === 'tool' && message.content.includes('saved tool result')));
  assert.doesNotMatch(JSON.stringify(requests[3]), /Will fail|image_url/);
  assert.deepEqual(consoleErrors, []);
});

test('direct model cancellation invalidates pending permission before tool execution', { timeout: 5000 }, async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => toolResponse('demo_tool');
  const started = Promise.withResolvers();
  const decision = Promise.withResolvers();
  const permissionCompleted = Promise.withResolvers();
  let invoked = 0;
  const engine = new ModelProviderEngine(modelSettings(), fakeSecrets, [
    { name: 'demo_tool', lane: 'task', description: 'No side effects', parameters: {}, execute: async () => ++invoked },
  ]);
  t.after(async () => {
    globalThis.fetch = original;
    decision.resolve({ outcome: 'cancelled' });
    await engine.dispose();
  });
  const session = await engine.createSession({
    ...sessionOptions, lane: 'task', async onPermission(_req, signal) {
      started.resolve(signal);
      const allowed = await decision.promise;
      permissionCompleted.resolve();
      return allowed;
    },
  });
  const prompting = session.prompt('Read demo data.');
  const signal = await started.promise;
  await session.cancel();
  assert.equal((await prompting).stopReason, 'cancelled');
  assert.equal(signal.aborted, true);
  decision.resolve({ outcome: 'selected', optionId: 'allow' });
  await permissionCompleted.promise;
  await new Promise(setImmediate);
  assert.equal(invoked, 0);
});

test('direct model exposes terminal failed status for a tool error', async (t) => {
  let count = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => ++count === 1 ? toolResponse('demo_read') : textResponse();
  const engine = new ModelProviderEngine(modelSettings(), fakeSecrets, [
    { name: 'demo_read', lane: 'chat', description: 'Read demo data', parameters: {},
      execute: async () => { throw new Error('synthetic tool failure'); } },
  ]);
  t.after(async () => {
    globalThis.fetch = original;
    await engine.dispose();
  });
  const updates = [];
  const session = await engine.createSession(sessionOptions);
  await session.prompt('Read demo data.', { onToolUpdate: (_id, _name, status) => updates.push(status) });
  assert.deepEqual(updates, ['running', 'failed']);
});

test('probe and inference use the configured HTTP proxy', async (t) => {
  const seen = [];
  const sockets = new Set();
  const provider = http.createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    const request = JSON.parse(body);
    seen.push(request.stream);
    if (request.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      const body = await textResponse().text();
      res.end(body);
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: 'demo', model: 'stub', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }));
    }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const target = '127.0.0.1:' + provider.address().port;
  const proxy = http.createServer((_req, res) => res.writeHead(400).end());
  let proxyCount = 0;
  proxy.on('connect', (req, client, initial) => {
    if (req.url !== target) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    proxyCount += 1;
    const upstream = net.connect(provider.address().port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (initial.length) upstream.write(initial);
      client.pipe(upstream).pipe(client);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
    }
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([proxy, provider].map((server) => new Promise((resolve) => server.close(resolve))));
  });
  const engine = new ModelProviderEngine(modelSettings('http://' + target + '/v1'), fakeSecrets, [], 'http://127.0.0.1:' + proxy.address().port);
  t.after(() => engine.dispose());
  assert.equal((await engine.testConnection()).ok, true);
  const session = await engine.createSession(sessionOptions);
  assert.equal((await session.prompt('Say OK.')).text, 'OK');
  assert.deepEqual(seen.map(Boolean), [false, true]);
  assert.equal(proxyCount, 2);
});

test('stalled ACP processes are collected both on the probe deadline and on dispose during initialization', { timeout: 15_000 }, async (t) => {
  const stalled = { preset: 'custom', customCommand: process.execPath, customArgs: ['--eval=process.stdin.resume()'] };
  const children = [];
  const spawn = childProcess.spawn;
  childProcess.spawn = (...args) => {
    const child = spawn(...args);
    children.push(child);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();

    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
  const timeoutEngine = new AcpEngine(stalled, undefined, undefined, 100);
  const checked = await timeoutEngine.testConnection();
  assert.equal(checked.ok, false);
  assert.match(checked.detail, /timeout/i);
  assert.equal(children.length, 1);
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null, 'ACP process still running after cleanup');

  const disposingEngine = new AcpEngine(stalled, undefined, undefined, 10_000);
  const pending = assert.rejects(disposingEngine.createSession(sessionOptions), /session closed/i);
  assert.equal(children.length, 2);
  await disposingEngine.dispose();
  await pending;
  assert.ok(children[1].exitCode !== null || children[1].signalCode !== null, 'ACP process still running after cleanup');
});

test('Langfuse treats acknowledged, partially rejected and fully rejected trace batches distinctly', async (t) => {
  const original = globalThis.fetch;
  let rejectedSpans = 0;
  globalThis.fetch = async (_url, options) => {
    const parsed = JSON.parse(options.body);
    assert.equal(parsed.resourceSpans[0].scopeSpans[0].spans.length, 2);
    return Response.json({ partialSuccess: { rejectedSpans: String(rejectedSpans), errorMessage: 'private remote error' } });
  };
  t.after(() => { globalThis.fetch = original; });
  const observer = new LangfuseObserver({
    get: () => ({ observability: { langfuseEnabled: true, langfuseBaseUrl: 'http://127.0.0.1:1' } }),
  }, fakeSecrets);
  const at = new Date().toISOString();
  const trace = { traceId: 'test', sessionId: 'test', lane: 'chat', engine: 'stub', input: 'in', output: 'out', startedAt: at, endedAt: at, durationMs: 0, toolCalls: [], steps: [] };
  assert.deepEqual(await observer.recordTurnTrace(trace), { exported: true });
  rejectedSpans = 1;
  assert.deepEqual(await observer.recordTurnTrace(trace), { exported: false, error: 'OTLP rejected 1 of 2 spans.' });
  rejectedSpans = 2;
  assert.deepEqual(await observer.recordTurnTrace(trace), { exported: false, error: 'OTLP rejected 2 of 2 spans.' });
});

test('usage summary aggregates all tokens and separates API vs subscription totals', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(SCHEMA_SQL);
  const usage = new BillingService(new SqliteUsageStore(db));
  usage.record({ lane: 'chat', engine: 'acp:stub', model: 'gemini-4-neon', billingMode: 'acp_subscription', inputTokens: 90, outputTokens: 30, toolCalls: 1, durationMs: 8 });
  usage.record({ lane: 'chat', engine: 'api:stub', billingMode: 'api_token', inputTokens: 40, outputTokens: 10, toolCalls: 1, durationMs: 12 });
  const totals = usage.summary();
  assert.equal(totals.totalInputTokens, 130);
  assert.equal(totals.totalOutputTokens, 40);
  assert.equal(totals.apiInputTokens, 40);
  assert.equal(totals.apiOutputTokens, 10);
  assert.equal(totals.subscriptionInputTokens, 90);
  assert.equal(totals.subscriptionOutputTokens, 30);
  assert.equal(totals.totalToolCalls, 2);
  assert.equal(totals.totalCalls, 2);
  assert.equal(totals.totalDurationMs, 20);
  assert.equal(totals.daily.length, 1);
  assert.equal(totals.daily[0].calls, 2);
  assert.equal(totals.daily[0].inputTokens, 130);
  assert.equal(totals.daily[0].outputTokens, 40);
  assert.equal(totals.byLane.length, 1);
  assert.equal(totals.byLane[0].key, 'chat');
  assert.equal(totals.byLane[0].inputTokens, 130);
  assert.equal(totals.byModel[0].key, 'gemini-4-neon');
  assert.equal(totals.byModel[1].key, 'api:stub');
});
