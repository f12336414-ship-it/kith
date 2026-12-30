import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CdpBrowserDriver, assertSafeNavigationUrl } from '../dist/adapters/browser/cdp-browser-driver.js';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { isTrustedMcpTool } from '../dist/runtime/permissions/permission-match.js';
import { taskResources, connectBrowser } from '../dist/runtime/tasks/task-resources.js';
import { ModelService } from '../dist/runtime/model-service.js';
import { executeWorkerTask } from '../dist/runtime/tasks/task-executors.js';
import { EventBus } from '../dist/kernel/event-bus.js';

function encodeServerTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65536) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2);
    return Buffer.concat([hdr, payload]);
  }
  const hdr = Buffer.alloc(10);
  hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([hdr, payload]);
}

function decodeClientFrames(buf) {
  const msgs = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos); pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos)); pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    let payload = buf.subarray(pos + maskLen, pos + maskLen + len);
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      const unmasked = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i % 4];
      payload = unmasked;
    }
    offset = pos + maskLen + len;
    if (opcode === 0x01) msgs.push(payload.toString('utf8'));
  }
  return { msgs, rest: buf.subarray(offset) };
}

async function startMockCdp() {
  let port = 0;
  let seq = 10;
  const recorded = [];
  const sockets = new Set();
  const fakePng = Buffer.from('fake-png-bytes').toString('base64');
  const tabs = [
    { id: 'human_tab', type: 'page', title: 'CSDN Creator', url: 'https://mp.csdn.net/' },
  ];
  let spawnTabOnClick = false;
  const addTab = (url, title = 'New Page') => {
    const tab = { id: `tab_${++seq}`, type: 'page', title, url };
    tabs.push(tab);
    return tab;
  };
  const withWs = (t) => ({ ...t, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}` });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock` }));
      return;
    }
    if (u.pathname === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tabs.map(withWs)));
      return;
    }
    if (u.pathname === '/json/new') {
      const targetUrl = decodeURIComponent(u.search.slice(1) || 'about:blank');
      const tab = addTab(targetUrl);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(withWs(tab)));
      return;
    }
    if (u.pathname.startsWith('/json/close/')) {
      const id = decodeURIComponent(u.pathname.slice('/json/close/'.length));
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx >= 0) tabs.splice(idx, 1);
      res.writeHead(idx >= 0 ? 200 : 404);
      res.end(idx >= 0 ? 'Target is closing' : 'Not found');
      return;
    }
    if (u.pathname.startsWith('/json/activate/')) {
      recorded.push({ http: 'activate', path: u.pathname });
      res.writeHead(200); res.end('Activated'); return;
    }
    res.writeHead(404); res.end();
  });

  server.on('upgrade', (req, socket) => {
    const pageId = String(req.url || '').split('/').pop();
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { msgs, rest } = decodeClientFrames(buf);
      buf = rest;
      for (const raw of msgs) {
        const msg = JSON.parse(raw);
        recorded.push({ pageId, method: msg.method, params: msg.params });
        const reply = (result) => socket.write(encodeServerTextFrame(JSON.stringify({ id: msg.id, result })));
        const curTab = () => tabs.find((t) => t.id === pageId) || tabs[0];
        if (msg.method === 'Target.createTarget') {
          const tab = addTab(msg.params.url, 'Background Tab');
          reply({ targetId: tab.id });
        } else if (msg.method === 'Page.navigate') {
          const t = curTab(); if (t) t.url = msg.params.url;
          reply({ frameId: 'f1' });
        } else if (msg.method === 'Page.getNavigationHistory') {
          reply({ currentIndex: 1, entries: [{ id: 1, url: 'https://mp.csdn.net/' }, { id: 2, url: 'https://i.cnblogs.com/' }] });
        } else if (msg.method === 'Page.navigateToHistoryEntry') {
          const t = curTab(); if (t) t.url = 'https://mp.csdn.net/';
          reply({});
        } else if (msg.method === 'Page.captureScreenshot') {
          reply({ data: fakePng });
        } else if (msg.method === 'Input.dispatchMouseEvent' && msg.params?.type === 'mouseReleased' && spawnTabOnClick) {
          spawnTabOnClick = false;
          addTab('https://example.com/opened', 'Opened Popup');
          reply({});
        } else if (msg.method === 'DOM.describeNode') {
          reply({ node: { backendNodeId: 42 } });
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression || '');
          if (expr === 'document.readyState') reply({ result: { value: 'complete' } });
          else if (expr.includes('location.href, title: document.title')) {
            const t = curTab();
            reply({ result: { value: { url: t?.url || '', title: t?.title || '' } } });
          } else if (expr.includes('data-kith-idx') && expr.includes('elements.push')) {
            const t = curTab();
            reply({ result: { value: { url: t?.url || '', title: t?.title || '', scroll: { x: 0, y: 0, width: 1200, height: 2400, viewportWidth: 1180, viewportHeight: 820 }, elements: [{ index: 0, tag: 'button', text: 'Next', inViewport: true }] } } });
          } else if (expr.includes('selectorMatched')) {
            const t = curTab();
            reply({ result: { value: { url: t?.url || '', title: t?.title || '', selectorMatched: true, text: 'Hello creator dashboard', totalChars: 23, truncated: false, links: [{ text: 'Docs', href: 'https://example.com/docs' }] } } });
          } else if (expr.includes('scrollIntoView')) {
            reply({ result: { value: { found: true, x: 100, y: 200, tag: 'button', isInput: true, isEditable: true, clearedViaDom: true } } });
          } else if (expr.includes('selectedIndex = matchIdx')) {
            reply({ result: { value: { ok: true, value: 'ai', label: 'AI' } } });
          } else if (expr.includes('atBottom')) {
            reply({ result: { value: { scrollY: 600, scrollHeight: 2400, clientHeight: 820, atBottom: false } } });
          } else if (expr.includes('needle =')) {
            reply({ result: { value: true } });
          } else if (expr.includes('__kithVal')) {
            reply({ result: { value: { type: 'number', value: 42 } } });
          } else if (expr.startsWith('document.querySelector(')) {
            reply({ result: { objectId: 'obj_file_1' } });
          } else {
            reply({ result: { value: null } });
          }
        } else {
          reply({});
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  return {
    cdpUrl: `http://127.0.0.1:${port}`,
    recorded,
    tabs,
    setSpawnTabOnClick: (v) => { spawnTabOnClick = v; },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('CdpBrowserDriver covers full navigation, extraction, interaction, screenshot, upload, and security guards', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-bmcp-'));
  const uploadFile = path.join(ws, 'drafts', 'article.md');
  fs.mkdirSync(path.dirname(uploadFile), { recursive: true });
  fs.writeFileSync(uploadFile, '# Draft');
  fs.mkdirSync(path.join(ws, 'config'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'config', 'secrets.env'), 'TOKEN=secret');
  const cdp = await startMockCdp();
  t.after(async () => {
    await cdp.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  const driver = new CdpBrowserDriver({ cdpUrl: cdp.cdpUrl, workspaceDir: ws });

  // Refuses closing last tab
  await assert.rejects(() => driver.closeTab('human_tab'), /last remaining/);

  // Navigate creates owned background tab without clobbering human_tab
  const nav1 = await driver.navigate('https://i.cnblogs.com/', 0);
  assert.equal(nav1.url, 'https://i.cnblogs.com/');
  assert.notEqual(nav1.tabId, 'human_tab');
  assert.equal(cdp.tabs[0].url, 'https://mp.csdn.net/');
  assert.ok(cdp.recorded.some((r) => r.method === 'Target.createTarget' && r.params?.background === true));
  assert.ok(!cdp.recorded.some((r) => r.http === 'activate'));

  // Subsequent navigate reuses owned tab
  const nav2 = await driver.navigate('https://mp.csdn.net/mp_blog/manage/article', 0);
  assert.equal(nav2.tabId, nav1.tabId);

  const back = await driver.goBack(0);
  assert.equal(back.tabId, nav1.tabId);

  const state = await driver.getState(50);
  assert.equal(state.elements[0].text, 'Next');

  const ext = await driver.extract({ selector: 'main' });
  assert.equal(ext.text, 'Hello creator dashboard');
  assert.equal(ext.links[0].href, 'https://example.com/docs');

  const snap = await driver.snapshot();
  assert.equal(snap.elements.length, 1);
  assert.equal(snap.text, 'Hello creator dashboard');

  const scr = await driver.scroll({ direction: 'down', amount: 600 });
  assert.equal(scr.scrollY, 600);

  const waited = await driver.wait({ text: 'Hello', timeoutMs: 500 });
  assert.equal(waited.matched, true);

  // Screenshot inline and saved inside workspace/artifacts/
  const shot = await driver.screenshot({ format: 'png', path: 'shots/page.png' });
  assert.equal(shot.artifactPath, 'shots/page.png');
  assert.equal(shot.markdown, '![screenshot](/api/artifacts?path=shots%2Fpage.png&raw=1)');
  assert.ok(fs.existsSync(path.join(ws, 'artifacts', 'shots', 'page.png')));

  // Click adopts newly spawned popup tab
  cdp.setSpawnTabOnClick(true);
  const clicked = await driver.click({ index: 0 });
  assert.equal(clicked.openedNewTab, true);
  assert.equal(clicked.url, 'https://example.com/opened');

  const typed = await driver.type({ index: 0, text: 'hello', clear: true, submit: true });
  assert.equal(typed.ok, true);
  assert.ok(cdp.recorded.some((r) => r.method === 'Input.insertText' && r.params?.text === 'hello'));

  assert.equal((await driver.pressKey('Enter')).ok, true);
  assert.equal((await driver.select({ index: 0, label: 'AI' })).value, 'ai');
  assert.equal((await driver.upload({ selector: 'input[type="file"]', filePath: 'drafts/article.md' })).files, 1);
  assert.ok(cdp.recorded.some((r) => r.method === 'DOM.setFileInputFiles' && r.params?.backendNodeId === 42));
  assert.equal((await driver.evaluate('20 + 22')).value.value, 42);

  // Close & select tab helpers
  const list = await driver.listTabs();
  assert.equal(list.tabs.length, 3);
  await driver.selectTab(undefined, 0);
  assert.equal((await driver.closeTab(nav1.tabId)).closed, true);

  // Security guards
  for (const badUrl of [
    'http://127.0.0.1:3190/',
    'http://localhost:9222/json/list',
    'http://[::1]:3190/',
    'http://169.254.169.254/latest/meta-data',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ]) {
    assert.throws(() => assertSafeNavigationUrl(badUrl));
    await assert.rejects(() => driver.navigate(badUrl, 0));
    await assert.rejects(() => driver.newTab(badUrl));
  }
  await assert.rejects(() => driver.screenshot({ path: '../config/secrets.env' }));
  await assert.rejects(() => driver.screenshot({ path: '/tmp/outside.png' }));
  for (const badFile of ['config/secrets.env', 'auth-profiles/a', 'browser-profile/Cookies', '/etc/passwd']) {
    await assert.rejects(() => driver.upload({ filePath: badFile }));
  }
});

test('kith-browser stdio MCP server exposes all 15 tools and handles errors cleanly', async (t) => {
  const cdp = await startMockCdp();
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-bmcp-stdio-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('dist/adapters/browser/cdp-browser-mcp.js')],
    env: { ...process.env, BU_CDP_URL: cdp.cdpUrl, KITH_WORKSPACE_DIR: ws },
  });
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  t.after(async () => {
    await client.close().catch(() => {});
    await cdp.close();
    fs.rmSync(ws, { recursive: true, force: true });
  });

  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 15);
  assert.ok(tools.some((x) => x.name === 'browser_navigate'));
  assert.ok(tools.some((x) => x.name === 'browser_extract'));
  assert.ok(tools.some((x) => x.name === 'browser_evaluate'));

  const tabsRes = await client.callTool({ name: 'browser_tabs', arguments: { action: 'list' } });
  const tabsJson = JSON.parse(tabsRes.content[0].text);
  assert.equal(tabsJson.tabs[0].url, 'https://mp.csdn.net/');

  const extRes = await client.callTool({ name: 'browser_extract', arguments: {} });
  assert.equal(JSON.parse(extRes.content[0].text).text, 'Hello creator dashboard');

  const stateRes = await client.callTool({ name: 'browser_get_state', arguments: { maxElements: 10 } });
  assert.equal(JSON.parse(stateRes.content[0].text).elements[0].text, 'Next');

  const blocked = await client.callTool({ name: 'browser_navigate', arguments: { url: 'http://127.0.0.1:3190/' } });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /Blocked navigation/);
});

test('ExternalMcpManager.ensureBuiltinBrowser, taskResources, ModelService, permissions, and ensureBrowserRunning integrate cleanly', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-bmcp-int-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const mcps = new ExternalMcpManager(ws, { get: () => undefined });
  mcps.ensureBuiltinBrowser({ command: '/old/node', scriptPath: '/old/mcp.js', cdpUrl: 'http://127.0.0.1:9222', workspaceDir: ws });
  let cfg = mcps.listConfigs();
  assert.equal(cfg.length, 1);
  assert.equal(cfg[0].name, 'kith-browser');
  assert.deepEqual(cfg[0].tags, ['browser', 'web']);
  assert.deepEqual(cfg[0].allowedLanes, ['task']);
  assert.equal(cfg[0].enabled, true);

  // Respects user disabling while refreshing moved paths
  cfg[0].enabled = false;
  mcps.saveConfigs(cfg);
  mcps.ensureBuiltinBrowser({ command: '/new/node', scriptPath: '/new/mcp.js', cdpUrl: 'http://127.0.0.1:9222', workspaceDir: ws });
  cfg = mcps.listConfigs();
  assert.equal(cfg[0].enabled, false);
  assert.equal(cfg[0].command, '/new/node');
  assert.equal(cfg[0].args[0], '/new/mcp.js');

  // Does not override existing browser-use/playwright server
  const ws2 = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-bmcp-ext-'));
  t.after(() => fs.rmSync(ws2, { recursive: true, force: true }));
  const mcps2 = new ExternalMcpManager(ws2, { get: () => undefined });
  mcps2.saveConfigs([{ name: 'browser-use', transport: 'stdio', command: 'bu', args: ['--mcp'], allowedLanes: ['task'], tags: ['browser'], riskLevel: 'medium', enabled: true }]);
  mcps2.ensureBuiltinBrowser({ command: '/new/node', scriptPath: '/new/mcp.js', cdpUrl: 'http://127.0.0.1:9222', workspaceDir: ws2 });
  assert.equal(mcps2.listConfigs().length, 1);
  assert.equal(mcps2.listConfigs()[0].name, 'browser-use');

  // taskResources + connectBrowser + ModelService.list()
  cfg[0].enabled = true;
  mcps.saveConfigs(cfg);
  const shared = taskResources({ kind: 'research', payloadJson: '{}' }, mcps);
  assert.deepEqual(shared.keys, ['browser:default', 'browser:endpoint:http://127.0.0.1:9222']);
  assert.equal(shared.servers[0].name, 'kith-browser');
  const named = taskResources({ kind: 'research', payloadJson: JSON.stringify({ _model: { browserProfile: 'writer' } }) }, mcps);
  await connectBrowser(named, async () => 'http://127.0.0.1:19222');
  const namedEnv = Object.fromEntries(named.servers[0].env.map((v) => [v.name, v.value]));
  assert.equal(namedEnv.BU_CDP_URL, 'http://127.0.0.1:19222');
  assert.equal(namedEnv.BU_NAME, 'kith-writer');

  const conn = { id: 'c1', version: 1, name: 'croa', kind: 'acp', models: ['m1'], maxTasks: 1, verifiedAt: '2026-01-01T00:00:00Z', acp: { preset: 'agy', profileId: 'default' } };
  const models = new ModelService({
    settings: { get: () => ({ models: { revision: 1, connections: [conn], defaults: { chat: { connectionId: 'c1', model: 'm1' }, task: { connectionId: 'c1', model: 'm1' } }, workstreams: {} }, network: { proxyUrl: '' } }), detectAcpClis: () => [] },
    keys: { get: () => undefined }, factory: () => { throw new Error('unused'); },
    oauth: { listProfiles: () => [] }, mcps, tasks: { listActive: () => [] }, workstreams: { list: () => [], getBySlug: () => null }, onChange: () => {},
  });
  assert.equal(models.list().connections[0].browser, true);

  // Permission gates
  assert.equal(isTrustedMcpTool({ toolName: 'browser_navigate', kind: 'other', rawInput: {}, options: [] }, new Set(['kith-browser'])), false);
  assert.equal(decideTaskPermission({ toolName: 'mcp__kith-browser__browser_extract', kind: 'other', rawInput: {}, options: [] }, { readOnly: true,trustedBrowserServers:new Set(['kith-browser']) }).decision, 'allow');
  assert.equal(decideTaskPermission({ toolName: 'mcp__kith-browser__browser_navigate', kind: 'other', rawInput: { url: 'https://mp.csdn.net/' }, options: [] }, { scopeId: 'ws:discovery', readOnly: true,trustedBrowserServers:new Set(['kith-browser']) }).decision, 'allow');
  assert.equal(decideTaskPermission({ toolName: 'mcp__kith-browser__browser_navigate', kind: 'other', rawInput: { url: 'http://127.0.0.1:3190/' }, options: [] }).decision, 'deny');
  for (const mut of ['browser_click', 'browser_type', 'browser_evaluate', 'browser_upload']) {
    assert.equal(decideTaskPermission({ toolName: `mcp__kith-browser__${mut}`, kind: 'other', rawInput: {}, options: [] }, { readOnly: true,trustedBrowserServers:new Set(['kith-browser']) }).decision, 'deny', mut);
  }
  assert.equal(decideTaskPermission({ toolName: 'mcp__kith-browser__browser_upload', kind: 'other', rawInput: { files: ['config/secrets.env'] }, options: [] }).decision, 'deny');
  assert.equal(decideTaskPermission({ toolName: 'mcp__kith-browser__browser_screenshot', kind: 'other', rawInput: { path: '../config/secrets.env' }, options: [] }).decision, 'deny');

  // executeWorkerTask calls ensureBrowserRunning before beginBrowserLease for default browser
  const order = [];
  const bus = new EventBus();
  const outcome = await executeWorkerTask(
    {
      workspaceDir: ws,
      billing: { record() {} },
      maintenance: { offloadArtifact: () => undefined, rewriteInlineImages: (s) => s },
      taskRepo: { updateCheckpoint() {} },
      eventBus: bus,
      capabilityServer: { getMcpServerConfig: () => ({ type: 'http', name: 'kith-core', url: 'http://127.0.0.1:1/mcp/task', headers: [] }) },
      externalMcps: mcps,
      skills: { readSkill: () => null },
      memory: { readCore: () => '', listLessons: () => [] },
      ensureBrowserRunning: async (url) => { order.push(`ensure:${url}`); },
      beginBrowserLease: async (url) => { order.push(`lease:${url}`); return async () => {}; },
      engine: {
        name: 'stub',
        async createSession() {
          return {
            engine: 'stub',
            async prompt() { return { text: 'ok', stopReason: 'end_turn', toolCalls: 0, durationMs: 5 }; },
            async cancel() {},
            async close() {},
          };
        },
      },
      gate: { requestPermission: async () => ({ outcome: 'cancelled', reason: 'unused' }), extendBudget: async () => false },
    },
    {
      task: { id: 't1', scopeId: 'main', kind: 'research', title: 'Test', queueProfile: 'workspace', status: 'running', idempotencyKey: 'k1', sideEffect: false, payloadJson: JSON.stringify({ _model: { connectionId: 'c1', version: 1, name: 'croa', model: 'm1', source: 'default' } }), createdAt: '', updatedAt: '' },
      servers: shared.servers,
      resourceKeys: shared.keys,
      allowedWriteRoots: [ws],
      traceEvents: [],
      controller: new AbortController(),
    },
    {}
  );
  assert.equal(outcome.ok, true);
  assert.deepEqual(order, ['ensure:http://127.0.0.1:9222', 'lease:http://127.0.0.1:9222']);
});
