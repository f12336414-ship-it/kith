import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdpLiveView } from '../dist/adapters/browser/cdp-live-view.js';
import { BrowserSessionCoordinator } from '../dist/adapters/browser/browser-session-coordinator.js';
import { LoginPromptManager } from '../dist/runtime/sessions/login-prompt-manager.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import {
  buildBrowserLaunchArgs,
  LocalBrowserLauncher,
  resolveWindowsProfileDir,
} from '../dist/adapters/browser/local-browser-launcher.js';
import { isWindowsHostBrowserMode, resolveWindowsHostConfig } from '../dist/adapters/browser/browser-launch-config.js';
import { matchSiteAuthCookie, probeBrowserSiteSessions } from '../dist/adapters/browser/site-session-probe.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { createBrowserRoutes } from '../dist/adapters/channels/web-routes-browser.js';
import { EventBus } from '../dist/kernel/event-bus.js';

function encodeServerTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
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
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      break;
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

const mockBrowserId='a1234567-1234-1234-1234-123456789abc';
async function startMockCdpServer(cookies = [],options={}) {
  const recorded = [];
  const sockets = new Set();
  const fakeJpegB64 = Buffer.from('fake-jpeg-frame').toString('base64');
  let port = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Browser: 'MockChrome/130.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${mockBrowserId}`,
      }));
      return;
    }
    if (u.pathname === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        {
          id: 'tab_1',
          type: 'page',
          title: 'X / Home',
          url: 'https://x.com/home',
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab_1`,
        },
      ]));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  server.on('upgrade', (req, socket) => {
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { msgs, rest } = decodeClientFrames(buf);
      buf = rest;
      for (const raw of msgs) {
        const msg = JSON.parse(raw);
        recorded.push({ method: msg.method, params: msg.params });
        if (msg.method === 'Page.captureScreenshot') {
          socket.write(encodeServerTextFrame(JSON.stringify({ id: msg.id, result: { data: fakeJpegB64 } })));
        } else if(msg.method==='Target.getBrowserContexts'){
          socket.write(encodeServerTextFrame(JSON.stringify({id:msg.id,result:{browserContextIds:options.contextIds??[]}})));
        } else if(msg.method==='Storage.setCookies'){
          socket.write(encodeServerTextFrame(JSON.stringify({id:msg.id,error:{message:'cookie writes forbidden in fixture'}})));
        } else if(msg.method==='Storage.getCookies'||msg.method==='Network.getAllCookies'){
          const response=options.cookieError?{id:msg.id,error:{message:'cookie metadata unavailable'}}:{id:msg.id,result:{cookies}};
          socket.write(encodeServerTextFrame(JSON.stringify(response)));
        } else if (msg.method === 'Page.startScreencast') {
          socket.write(encodeServerTextFrame(JSON.stringify({ id: msg.id, result: {} })));
          socket.write(encodeServerTextFrame(JSON.stringify({
            method: 'Page.screencastFrame',
            params: { sessionId: 7, data: fakeJpegB64, metadata: { deviceWidth: 1180, deviceHeight: 820 } },
          })));
        } else {
          socket.write(encodeServerTextFrame(JSON.stringify({ id: msg.id, result: {} })));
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
    fakeJpegB64,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('buildBrowserLaunchArgs appends headless flags when headless=true and keeps URL last', () => {
  const args = buildBrowserLaunchArgs({
    cdpPort: 9222,
    profileDir: '/tmp/prof',
    url: 'https://x.com/',
    proxyUrl: 'http://127.0.0.1:17897',
    headless: true,
  });
  assert.equal(args.includes('--headless=new'), true);
  assert.equal(args.includes('--disable-blink-features=AutomationControlled'), true);
  assert.equal(args.includes('--proxy-server=http://127.0.0.1:17897'), true);
  assert.equal(args.at(-1), 'https://x.com/');
});

test('buildBrowserLaunchArgs desktop and userAgent flags keep URL last', () => {
  const args = buildBrowserLaunchArgs({
    cdpPort: 9223,
    profileDir: 'C:\\Users\\fdl\\AppData\\Local\\Kith\\BrowserProfile',
    url: 'https://x.com/',
    headless: false,
    hideAutomation: true,
    disableDevShm: false,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0',
  });
  assert.equal(args.includes('--headless=new'), false);
  assert.equal(args.includes('--disable-dev-shm-usage'), false);
  assert.equal(args.includes('--disable-blink-features=AutomationControlled'), true);
  assert.equal(args.includes('--remote-debugging-port=9223'), true);
  assert.equal(args.includes('--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0'), true);
  assert.equal(args.at(-1), 'https://x.com/');
});

test('isWindowsHostBrowserMode and resolveWindowsHostConfig default to background mode and isolate WSL proxy env', () => {
  assert.equal(isWindowsHostBrowserMode({ KITH_BROWSER_MODE: 'windows-host' }, 'linux'), true);
  assert.equal(isWindowsHostBrowserMode({ KITH_BROWSER_MODE: 'windows-host' }, 'win32'), false);
  assert.equal(isWindowsHostBrowserMode({ KITH_BROWSER_MODE: 'embedded' }, 'linux'), false);

  const cfgDefault = resolveWindowsHostConfig({
    HTTP_PROXY: 'http://127.0.0.1:17897',
    HTTPS_PROXY: 'http://127.0.0.1:17897',
    KITH_BROWSER_WIN_PROFILE_DIR: 'C:\\KithProfile',
  });
  assert.equal(cfgDefault.cdpPort, 9223);
  assert.equal(cfgDefault.profileDir, 'C:\\KithProfile');
  assert.equal(cfgDefault.proxyUrl, undefined);
  assert.equal(cfgDefault.background, true);
  assert.equal(cfgDefault.userAgent?.includes('Windows NT 10.0; Win64; x64'), true);
  assert.equal(cfgDefault.userAgent?.includes('HeadlessChrome'), false);

  const cfgCustom = resolveWindowsHostConfig({
    HTTP_PROXY: 'http://127.0.0.1:17897',
    KITH_BROWSER_WIN_CDP_PORT: '9225',
    KITH_BROWSER_WIN_PROXY: 'http://127.0.0.1:7897',
    KITH_BROWSER_WIN_PROFILE_DIR: 'C:\\CustomProfile',
    KITH_BROWSER_WIN_BACKGROUND: '0',
  });
  assert.equal(cfgCustom.cdpPort, 9225);
  assert.equal(cfgCustom.proxyUrl, 'http://127.0.0.1:7897');
  assert.equal(cfgCustom.background, false);
  assert.equal(cfgCustom.userAgent, undefined);
});

test('CdpLiveView + WebChannel routes enforce auth/allowlist and stream/stop screencast cleanly', async () => {
  const cdp = await startMockCdpServer();
  const webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-bv-web-'));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html></html>');

  const launcher = {
    cdpUrl: cdp.cdpUrl,
    mode: 'xvfb',
    async isRunning() { return true; },
    async openUrl(url) { return { launched: true, alreadyRunning: true, cdpUrl: cdp.cdpUrl, message: `opened ${url}` }; },
  };
  const liveView = new CdpLiveView(launcher);
  const bus = new EventBus();
  const web = new WebChannel(webDir, [createBrowserRoutes(liveView)], bus, { port: 0, authToken: 'bv-tok' });
  await web.start();

  try {
    const base = `http://127.0.0.1:${web.getPort()}`;
    const unauth = await fetch(`${base}/api/browser/state`);
    assert.equal(unauth.status, 401);

    const headers = { Authorization: 'Bearer bv-tok', 'Content-Type': 'application/json' };
    const stateRes = await fetch(`${base}/api/browser/state`, { headers });
    assert.equal(stateRes.status, 200);
    const { state } = await stateRes.json();
    assert.equal(state.running, true);
    assert.equal(state.mode, 'xvfb');
    assert.equal(state.tabs[0].url, 'https://x.com/home');

    // Subscribe via SSE, observe tabs + frame + screencastFrameAck, then disconnect and verify stopScreencast
    const ctrl = new AbortController();
    const sseRes = await fetch(`${base}/api/browser/stream`, { headers: { Authorization: 'Bearer bv-tok' }, signal: ctrl.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && (!sseBuf.includes('event: frame') || !sseBuf.includes(cdp.fakeJpegB64))) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }
    assert.match(sseBuf, /event: tabs/);
    assert.match(sseBuf, /event: frame/);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(cdp.recorded.some((r) => r.method === 'Page.screencastFrameAck'), true);

    ctrl.abort();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(cdp.recorded.some((r) => r.method === 'Page.stopScreencast'), true);

    for (const targetId of [undefined, 'closed_tab']) {
      const refused = await fetch(`${base}/api/browser/action`, {
        method: 'POST', headers, body: JSON.stringify({ action: 'text', targetId, text: 'wrong target' }),
      });
      assert.equal(refused.ok, false);
      assert.equal(cdp.recorded.some((r) => r.method === 'Input.insertText' && r.params?.text === 'wrong target'), false);
    }
    // Dispatch valid actions
    const clickRes = await fetch(`${base}/api/browser/action`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'click', targetId: 'tab_1', x: 120, y: 240 }),
    });
    assert.equal(clickRes.status, 200);
    const textRes = await fetch(`${base}/api/browser/action`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'text', targetId: 'tab_1', text: '验证码123' }),
    });
    assert.equal(textRes.status, 200);
    const navRes = await fetch(`${base}/api/browser/action`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'navigate', targetId: 'tab_1', url: 'https://mp.csdn.net/' }),
    });
    assert.equal(navRes.status, 200);
    assert.equal(cdp.recorded.some((r) => r.method === 'Input.insertText' && r.params?.text === '验证码123'), true);
    assert.equal(cdp.recorded.some((r) => r.method === 'Page.navigate' && r.params?.url === 'https://mp.csdn.net/'), true);

    // Reject disallowed protocol and unknown actions
    const badUrlRes = await fetch(`${base}/api/browser/action`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'navigate', targetId: 'tab_1', url: 'javascript:alert(1)' }),
    });
    assert.equal(badUrlRes.status, 400);
    const badActRes = await fetch(`${base}/api/browser/action`, {
      method: 'POST', headers, body: JSON.stringify({ action: 'eval_js', code: '1+1' }),
    });
    assert.equal(badActRes.status, 400);

    const open = await fetch(`${base}/api/browser/stream?targetId=tab_1`, { headers });
    assert.equal(open.status, 200);
    const readerOnShutdown = open.body.getReader();
    await readerOnShutdown.read();
    let timeout;
    try {
      await Promise.race([
        web.stop(),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Live view blocked shutdown')), 2500); }),
      ]);
    } finally {
      clearTimeout(timeout);
      await readerOnShutdown.cancel().catch(() => undefined);
    }
  } finally {
    await web.stop();
    await cdp.close();
    fs.rmSync(webDir, { recursive: true, force: true });
  }
});

test('matchSiteAuthCookie distinguishes auth cookies from guest and expired cookies', () => {
  const nowSec = 2_000_000_000;
  assert.equal(matchSiteAuthCookie('https://x.com/', [
    { name: 'guest_id', domain: '.x.com', expires: nowSec + 3600 },
    { name: 'ct0', domain: '.x.com', expires: nowSec + 3600 },
  ], nowSec), null);
  assert.equal(matchSiteAuthCookie('https://x.com/', [
    { name: 'auth_token', domain: '.x.com', expires: nowSec + 3600, httpOnly: true },
  ], nowSec), 'auth_token');
  assert.equal(matchSiteAuthCookie('https://x.com/', [
    { name: 'auth_token', domain: '.x.com', expires: nowSec - 10 },
  ], nowSec), null);

  assert.equal(matchSiteAuthCookie('https://mp.csdn.net/', [
    { name: 'uuid_tt_dd', domain: '.csdn.net' },
  ], nowSec), null);
  assert.equal(matchSiteAuthCookie('https://mp.csdn.net/', [
    { name: 'UserToken', domain: '.csdn.net', expires: nowSec + 3600 },
  ], nowSec), 'UserToken');

  assert.equal(matchSiteAuthCookie('https://custom.example.com/', [
    { name: 'portal_sid', domain: 'custom.example.com', httpOnly: true },
  ], nowSec), 'portal_sid');
});

test('probeBrowserSiteSessions clears stale badges, preserves tokens, and wires verify route without leaking cookies', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const cdp = await startMockCdpServer([
    { name: 'uuid_tt_dd', domain: '.csdn.net', value: 'guest-only-secret' },
    { name: 'sessionid', domain: '.douyin.com', expires: future, value: 'super-secret-douyin-val', httpOnly: true },
  ]);
  try {
    let current = {
      acp: { preset: 'agy' },
      sites: [
        { id: 'github', name: 'GitHub', url: 'https://github.com/', authMode: 'token', secretPrefix: 'GITHUB' },
        { id: 'csdn', name: 'CSDN', url: 'https://mp.csdn.net/', authMode: 'browser', secretPrefix: 'CSDN', lastVerifiedAt: '2026-12-11T03:11:00.000Z' },
        { id: 'x', name: 'X', url: 'https://x.com/', authMode: 'browser', secretPrefix: 'X', lastVerifiedAt: '2026-12-10T07:07:00.000Z' },
        { id: 'douyin', name: '抖音创作者', url: 'https://creator.douyin.com/', authMode: 'browser', secretPrefix: 'DOUYIN' },
      ],
    };
    const settings = {
      get: () => current,
      update: (patch) => { current = { ...current, ...patch }; return current; },
      detectAcpClis: () => [],
    };
    const secrets = { get: (k) => (k === 'GITHUB_TOKEN' ? 'tok-ok' : k === 'X_PASSWORD' ? 'pw-not-session' : undefined), pick: () => ({}), set: () => undefined, remove: () => undefined, listMasked: () => [] };
    const launcher = { cdpUrl: cdp.cdpUrl, isRunning: async () => true, ensureRunning: async () => true, openUrl: async () => ({ launched: true, alreadyRunning: true, cdpUrl: cdp.cdpUrl, message: 'ok' }) };

    const report = await probeBrowserSiteSessions({ launcher, settings, secrets });
    assert.equal(report.browserRunning, true);
    assert.deepEqual(report.needsLogin, ['CSDN', 'X']);
    assert.equal(current.sites.find((s) => s.id === 'csdn').lastVerifiedAt, undefined);
    assert.equal(current.sites.find((s) => s.id === 'x').lastVerifiedAt, undefined);
    assert.equal(Boolean(current.sites.find((s) => s.id === 'douyin').lastVerifiedAt), true);
    assert.equal(JSON.stringify({ report, current }).includes('super-secret-douyin-val'), false);

    const route = createAuthSettingsRoutes({
      settings,
      updateSettings: async (p) => settings.update(p),
      auth: {},
      externalMcps: { listConfigs: () => [], saveConfigs: () => undefined, getServersForLane: () => [] },
      verifyBrowserSites: (ensure) => probeBrowserSiteSessions({ launcher, settings, secrets, ensureBrowser: ensure }),
    });
    let sent;
    const handled = await route.handle({
      method: 'POST',
      url: new URL('http://127.0.0.1/api/sites/verify-browser'),ownerSessionKey:'synthetic-owner',
      readJson: async () => ({ ensureBrowser: true }),
      sendJson: (code, data) => { sent = { code, data }; },
    });
    assert.equal(handled, true);
    assert.equal(sent.code, 200);
    assert.equal(sent.data.browserRunning, true);
    assert.deepEqual(sent.data.needsLogin, ['CSDN', 'X']);
  } finally {
    await cdp.close();
  }
});

test('Isolated browser profiles fail closed on foreign port and normalize Windows path without --enable-automation', async () => {
  const cdp = await startMockCdpServer([]);
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-prof-'));
  try {
    const port = Number(new URL(cdp.cdpUrl).port);
    // A foreign browser with no host launch receipt must be refused.
    const launcher = new LocalBrowserLauncher(wsDir, port, undefined, 'foreign');
    assert.equal(await launcher.isRunning(), false);
    assert.equal(await launcher.ensureRunning(), false);

    assert.equal(resolveWindowsProfileDir('C:\\KithProfile\\', 'writer'), 'C:\\KithProfiles\\writer');
    assert.equal(resolveWindowsProfileDir('C:\\KithProfile\\', ''), 'C:\\KithProfile');
    const args = buildBrowserLaunchArgs({ cdpPort: 9223, profileDir: 'C:\\KithProfiles\\writer', url: 'https://x.com/', headless: true });
    assert.equal(args.includes('--enable-automation'), false);
  } finally {
    await cdp.close();
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('CdpLiveView ensureTarget reconciles dead targets, decodes HTML entity titles, self-heals streams, and binds LoginPromptManager leases', async () => {
  let seq = 1;
  let running = true;
  const tabs = [
    { id: 'tab_juejin', type: 'page', title: '文章管理 - 创作者中心', url: 'https://juejin.cn/creator/content/article/essays?status=all' },
    { id: 'tab_x', type: 'page', title: 'MikhaelBene on X: &quot;Ship it!&quot; &amp; More', url: 'https://x.com/MBene99866' },
  ];
  let port = 0;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'MockChrome/130' }));
      return;
    }
    if (u.pathname === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tabs.map((t) => ({ ...t, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}` }))));
      return;
    }
    if (u.pathname.startsWith('/json/activate/') || u.pathname.startsWith('/json/close/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = String(req.headers['sec-websocket-key'] || '');
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  const cdpUrl = `http://127.0.0.1:${port}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-lv-rec-'));

  try {
    const store = createSqliteStorage(path.join(tmpDir, 'kith.db'), tmpDir);
    const locks = new ResourceLockManager(store.locks);
    const coordinator = new BrowserSessionCoordinator({ locks });
    let openCalls = 0;
    const launcher = {
      cdpUrl,
      mode: 'headless',
      profileName: 'default',
      isRunning: async () => running,
      openUrl: async (targetUrl) => {
        openCalls++;
        const id = `tab_csdn_${seq++}`;
        tabs.push({ id, type: 'page', title: 'CSDN 登录', url: targetUrl });
        return { launched: true, alreadyRunning: true, cdpUrl, targetId: id, message: 'ok' };
      },
    };
    const bus = new EventBus();
    const secrets = { get: () => undefined, pick: () => ({}), set: () => {}, remove: () => {}, listMasked: () => [] };
    const loginPrompts = new LoginPromptManager(launcher, secrets, { async notify() {} }, bus, undefined, undefined, undefined, coordinator);

    // 1) User-initiated login holds browser:default lock and pins targetId
    const res = await loginPrompts.request({ site: 'CSDN', url: 'https://mp.csdn.net/', reason: 'login', waitForCompletion: false });
    const ctx = loginPrompts.getSessionContext(res.requestId);
    assert.equal(Boolean(ctx.targetId), true);
    assert.equal(locks.listActive().some((l) => l.resourceKey === 'browser:default'), true);

    // 2) Live view decodes HTML entities and reconciles stale/dead targetId back to desiredUrl
    const web = new WebChannel(tmpDir, [createBrowserRoutes(() => {
      const s = loginPrompts.getSessionContext(res.requestId);
      return new CdpLiveView(s.browser, { coordinator, session: s });
    })], bus, { port: 0, authToken: 'tok-lv' });
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html></html>');
    await web.start();

    const headers = { Authorization: 'Bearer tok-lv', 'Content-Type': 'application/json' };
    const base = `http://127.0.0.1:${web.getPort()}`;
    const openDeadRes = await fetch(`${base}/api/browser/open?login=${encodeURIComponent(res.requestId)}`, {
      method: 'POST', headers, body: JSON.stringify({ targetId: 'dead_target_id', url: 'https://mp.csdn.net/' }),
    });
    assert.equal(openDeadRes.status, 200);
    const openJson = await openDeadRes.json();
    assert.equal(openJson.state.phase, 'attached');
    assert.equal(openJson.state.desiredUrl, 'https://mp.csdn.net/');
    assert.equal(openJson.state.tabs.find((t) => t.id === 'tab_x').title, 'MikhaelBene on X: "Ship it!" & More');
    assert.equal(openJson.state.tabs.find((t) => t.id === openJson.state.activeTargetId)?.url, 'https://mp.csdn.net/');

    // 3) Self-healing stream recovers externally closed target
    const liveView = new CdpLiveView(launcher, { coordinator, session: loginPrompts.getSessionContext(res.requestId) });
    const events = [];
    const beforeId = loginPrompts.getSessionContext(res.requestId).targetId;
    const csdnIdx = tabs.findIndex((t) => t.id === beforeId);
    if (csdnIdx >= 0) tabs.splice(csdnIdx, 1);
    const unsub = liveView.subscribe({ targetId: beforeId, desiredUrl: 'https://mp.csdn.net/' }, (ev) => events.push(ev));
    for (let i = 0; i < 30; i++) {
      if (events.some((e) => e.event === 'tabs' && e.data.phase === 'attached' && e.data.activeTargetId !== beforeId)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    unsub();
    assert.equal(events.some((e) => e.event === 'tabs' && e.data.phase === 'recovering'), true);
    const healed = events.find((e) => e.event === 'tabs' && e.data.phase === 'attached' && e.data.activeTargetId !== beforeId);
    assert.ok(healed, 'Stream self-healed to a fresh attached target');
    assert.ok(openCalls >= 2);

    // 4) Cancel releases human lock
    loginPrompts.cancel(res.requestId);
    assert.equal(locks.listActive().length, 0);

    // 5) Task-initiated login does NOT deadlock on existing browser:default lock
    assert.equal(locks.acquire('task_running', ['browser:default']).acquired, true);
    const taskLogin = await loginPrompts.request({ site: 'CSDN', url: 'https://mp.csdn.net/', reason: 'task', taskId: 'task_running', waitForCompletion: false });
    assert.equal(taskLogin.status, 'pending');
    loginPrompts.cancel(taskLogin.requestId);
    locks.releaseAll('task_running');

    await web.stop();
    loginPrompts.dispose();
    coordinator.dispose();
    store.close();
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('macOS embedded uses a hidden desktop, respecting explicit modes', async () => {
  const { macBackground } = await import('../dist/adapters/browser/mac-background.js');
  assert.equal(macBackground('darwin', ''), true);
  assert.equal(macBackground('darwin', ' Embedded '), true);
  assert.equal(macBackground('darwin', 'desktop'), false);
  assert.equal(macBackground('darwin', 'headless'), false);
  assert.equal(macBackground('linux', 'embedded'), false);
});

test('LocalBrowserLauncher initializes mode to xvfb when KITH_BROWSER_MODE=xvfb', async () => {
  const { LocalBrowserLauncher } = await import('../dist/adapters/browser/local-browser-launcher.js');
  const prev = process.env.KITH_BROWSER_MODE;
  process.env.KITH_BROWSER_MODE = 'xvfb';
  try {
    const launcher = new LocalBrowserLauncher(os.tmpdir(), 9222);
    assert.equal(launcher.mode, 'xvfb');
  } finally {
    if (prev === undefined) delete process.env.KITH_BROWSER_MODE;
    else process.env.KITH_BROWSER_MODE = prev;
  }
});

test('managed browser returns only a live, route-bound CDP identity; old route or unknown process is never launched/navigated over',async t=>{
  const {recordBrowserRoute,browserProfileIdentity}=await import('../dist/adapters/browser/browser-route-proof.js');
  const contextId='ABCD1234ABCD1234ABCD1234ABCD1234';
  const cdp=await startMockCdpServer([],{contextIds:[contextId],cookieError:true}),wsDir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-route-'));
  t.after(async()=>{await cdp.close();fs.rmSync(wsDir,{recursive:true,force:true});});
  const port=Number(new URL(cdp.cdpUrl).port),ws=cdp.cdpUrl.replace('http:','ws:')+'/devtools/browser/'+mockBrowserId;
  let route='socks5h://127.0.0.1:1080';
  for(const profile of ['','writer']){
    const dir=profile?path.join(wsDir,'browser-profiles',profile):path.join(wsDir,'browser-profile');
    fs.mkdirSync(dir,{recursive:true});
    const receipt=wsUrl=>({launchProfileDir:fs.realpathSync(dir),profileIdentity:browserProfileIdentity(dir,fs.realpathSync(dir)),wsUrl,globalProxy:route,effectiveProxy:route,contextId});
    const launcher=new LocalBrowserLauncher(wsDir,port,()=>route,profile);
    assert.equal(await launcher.ensureRunning(),false,'existing CDP is not proof of network configuration');
    assert.equal((await launcher.openUrl('https://never-navigated.invalid/')).launched,false);
    recordBrowserRoute(dir,receipt(ws));
    assert.equal(await new LocalBrowserLauncher(wsDir,port,()=>route,profile).ensureRunning(),true,'same process and pinned route survive restart');
    route='socks5h://127.0.0.1:1081';
    assert.equal(await launcher.isRunning(),false);
    assert.equal(await launcher.ensureRunning(),false);
    assert.equal((await launcher.openUrl('https://never-navigated.invalid/')).launched,false);
    assert.doesNotMatch(fs.readFileSync(path.join(dir,'.kith-browser-route.json'),'utf8'),/socks5|1080/);
    route='socks5h://127.0.0.1:1080';
    recordBrowserRoute(dir,receipt(ws.replace(mockBrowserId,'b1234567-1234-1234-1234-123456789abc')));
    assert.equal(await launcher.ensureRunning(),false,'same profile, new CDP process is not the proof');
  }
  assert.equal(cdp.recorded.filter(x=>x.method.startsWith('Storage.')).length,0,'identity proof never reads or writes cookies');
});

test('verified browser identity and unavailable site cookies report independent unknown login state without erasing history',async t=>{
  const cdp=await startMockCdpServer([],{cookieError:true});
  t.after(()=>cdp.close());
  const ws=cdp.cdpUrl.replace('http:','ws:')+'/devtools/browser/'+mockBrowserId;
  const site={id:'x',name:'X',url:'https://x.com/',secretPrefix:'X',authMode:'browser',lastVerifiedAt:'2026-01-01T00:00:00Z'};
  const launcher={cdpUrl:cdp.cdpUrl,isRunning:async()=>true,verifiedBrowserWs:async()=>ws};
  let updated=false;
  const result=await probeBrowserSiteSessions({launcher,ensureBrowser:false,settings:{get:()=>({sites:[site]}),update:()=>{updated=true;}},secrets:{get:()=>undefined}});
  assert.equal(result.browserRunning,true);assert.equal(result.loginStateVerified,false);
  assert.equal(result.items[0].status,'login_unverified');assert.equal(result.items[0].loggedIn,false);
  assert.deepEqual(result.needsLogin,[]);assert.equal(updated,false);
  assert.equal(site.lastVerifiedAt,'2026-01-01T00:00:00Z');
  assert.equal(cdp.recorded.filter(x=>x.method==='Storage.setCookies').length,0);
});
