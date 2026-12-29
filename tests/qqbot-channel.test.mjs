import { until } from './wait-for.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bindImChannelRoutes } from '../dist/adapters/channels/im-routes.js';
import { QqBotChannel } from '../dist/adapters/channels/qqbot-channel.js';
import {
  deriveEd25519Keys,
  QQ_INTENT_GROUP_AND_C2C,
  QqBotClient,
  signQqWebhookChallenge,
  splitQqText,
  verifyQqWebhookSignature,
} from '../dist/adapters/channels/qqbot-client.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { EventBus } from '../dist/kernel/event-bus.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-qq-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch {}
    });
}

async function startMockQqApiServer() {
  const sentMessages = [];
  let tokenCalls = 0;
  let gatewayUrl = 'wss://127.0.0.1:0/websocket';
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = req.url ?? '/';
    if (req.method === 'POST' && url === '/app/getAppAccessToken') {
      tokenCalls += 1;
      const parsed = JSON.parse(bodyText || '{}');
      if (parsed.appId !== '102001234' || parsed.clientSecret !== 'short-sec') {
        res.statusCode = 401;
        res.end(JSON.stringify({ code: 4001, message: 'bad credentials' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: `tok_${tokenCalls}`, expires_in: 7200 }));
      return;
    }
    if (req.method === 'GET' && url === '/gateway') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ url: gatewayUrl }));
      return;
    }
    if (req.method === 'POST' && /^\/v2\/(users|groups)\/[^/]+\/messages$/.test(url)) {
      sentMessages.push({ url, auth: req.headers.authorization, body: JSON.parse(bodyText) });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: `sent_${sentMessages.length}`, timestamp: Date.now() }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    sentMessages,
    getTokenCalls: () => tokenCalls,
    setGatewayUrl: (u) => { gatewayUrl = u; },
    close: () => new Promise((r) => server.close(r)),
  };
}

test('QQBot Ed25519 signatures, secret seed repetition, and message chunk splitting work accurately', () => {
  const secret = 'DG5g3B4j9X2N8L6P';
  const ts = '1725442341';
  const token = 'Arq0D5A61EgUu4OxUvOp';
  const challengeSig = signQqWebhookChallenge(secret, ts, token);
  assert.match(challengeSig, /^[0-9a-f]{128}$/);
  assert.equal(verifyQqWebhookSignature(secret, ts, token, challengeSig), true);

  const { privateKey } = deriveEd25519Keys(secret);
  const body = '{"op":0,"t":"C2C_MESSAGE_CREATE"}';
  const bodySig = crypto.sign(null, Buffer.from(`${ts}${body}`, 'utf8'), privateKey).toString('hex');
  assert.equal(verifyQqWebhookSignature(secret, ts, body, bodySig), true);
  assert.equal(verifyQqWebhookSignature(secret, ts, `${body} `, bodySig), false);
  assert.equal(verifyQqWebhookSignature(secret, ts, body, 'bad-hex'), false);

  const chunks = splitQqText(`${'line\n'.repeat(300)}tail`, 120, 4);
  assert.equal(chunks.length, 4);
  assert.ok(chunks.every((c) => c.length <= 120));
  assert.match(chunks[3], /完整内容请查看 Kith Web UI/);
});

test('SettingsStore sanitizes im.qqBot without persisting secrets and QqBotClient caches token', async () => {
  await withTempWs(async (ws) => {
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    assert.equal(settings.get().im.qqBot?.mode, 'websocket');
    assert.equal(settings.get().im.qqBot?.appSecretName, 'QQBOT_APP_SECRET');

    const updated = settings.update({
      im: {
        ...settings.get().im,
        qqBot: {
          enabled: true,
          mode: 'webhook',
          appId: ' 102001234 ',
          appSecretName: 'QQBOT_APP_SECRET',
          sandbox: true,
          allowedOpenIds: ['u_1', ' u_2 ', 'u_1'],
          allowGroupAt: true,
          notifyEnabled: true,
        },
      },
    });
    assert.equal(updated.im.qqBot?.appId, '102001234');
    assert.deepEqual(updated.im.qqBot?.allowedOpenIds, ['u_1', 'u_2']);
    assert.equal(updated.im.qqBot?.sandbox, true);

    const diskJson = fs.readFileSync(path.join(ws, 'config', 'settings.json'), 'utf8');
    assert.doesNotMatch(diskJson, /short-sec/);

    const mockApi = await startMockQqApiServer();
    try {
      secrets.set('QQBOT_APP_SECRET', 'short-sec');
      const client = new QqBotClient({
        getConfig: () => settings.get().im.qqBot,
        getSecret: () => secrets.get('QQBOT_APP_SECRET') || '',
        tokenUrl: `${mockApi.baseUrl}/app/getAppAccessToken`,
        apiBaseOverride: mockApi.baseUrl,
      });
      const t1 = await client.getAccessToken();
      const t2 = await client.getAccessToken();
      assert.equal(t1, t2);
      assert.equal(mockApi.getTokenCalls(), 1);
      const probe = await client.testConnection();
      assert.equal(probe.ok, true);
      assert.equal(mockApi.getTokenCalls(), 2);
    } finally {
      await mockApi.close();
    }
  });
});

test('QqBotChannel handles WebChannel webhook challenge, pairing, allowlist, group @, dedup, stop, and notify', async () => {
  await withTempWs(async (ws) => {
    const mockApi = await startMockQqApiServer();
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const bus = new EventBus();
    const secret = 'short-sec';
    secrets.set('QQBOT_APP_SECRET', secret);

    settings.update({
      im: {
        ...settings.get().im,
        qqBot: {
          enabled: true,
          mode: 'webhook',
          appId: '102001234',
          appSecretName: 'QQBOT_APP_SECRET',
          sandbox: false,
          allowedOpenIds: [],
          allowGroupAt: true,
          notifyEnabled: true,
        },
      },
    });

    const receivedTexts = [];
    let stopCount = 0;
    const qq = new QqBotChannel({
      settings,
      secrets,
      sendMessage: async (text) => {
        receivedTexts.push(text);
        return { messageId: `m_${receivedTexts.length}`, reply: `回复:${text}` };
      },
      stopActive: async () => {
        stopCount += 1;
        return { stopped: true };
      },
      tokenUrl: `${mockApi.baseUrl}/app/getAppAccessToken`,
      apiBaseOverride: mockApi.baseUrl,
    });

    const web = new WebChannel(path.resolve('web'), [bindImChannelRoutes({ qqBot: qq })], bus, { port: 0 });
    await web.start();
    const base = `http://127.0.0.1:${web.getPort()}`;
    const { privateKey } = deriveEd25519Keys(secret);
    const signReq = (raw, ts = '1725442341') => ({
      'Content-Type': 'application/json',
      'X-Signature-Timestamp': ts,
      'X-Signature-Ed25519': crypto.sign(null, Buffer.from(`${ts}${raw}`, 'utf8'), privateKey).toString('hex'),
    });

    try {
      const badSigRes = await fetch(`${base}/api/channels/qqbot/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature-Timestamp': '1', 'X-Signature-Ed25519': '0'.repeat(128) },
        body: '{"op":13}',
      });
      assert.equal(badSigRes.status, 401);

      const challengeRaw = JSON.stringify({ op: 13, d: { plain_token: 'ptok_1', event_ts: '1725442341' } });
      const challengeRes = await fetch(`${base}/api/channels/qqbot/webhook`, {
        method: 'POST',
        headers: signReq(challengeRaw),
        body: challengeRaw,
      });
      assert.equal(challengeRes.status, 200);
      const challengeJson = await challengeRes.json();
      assert.equal(challengeJson.plain_token, 'ptok_1');
      assert.equal(verifyQqWebhookSignature(secret, '1725442341', 'ptok_1', challengeJson.signature), true);

      // Empty allowlist -> replies with pairing OpenID and never calls sendMessage
      const pairRaw = JSON.stringify({
        op: 0,
        id: 'ev_pair_1',
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg_pair_1', author: { user_openid: 'USER_A' }, content: '你好' },
      });
      const pairRes = await fetch(`${base}/api/channels/qqbot/webhook`, { method: 'POST', headers: signReq(pairRaw), body: pairRaw });
      assert.equal(pairRes.status, 200);
      assert.deepEqual(await pairRes.json(), { op: 12, d: 0 });
      await until(() => mockApi.sentMessages.length >= 1);
      assert.equal(receivedTexts.length, 0);
      assert.equal(qq.getStatus().lastBlockedOpenId, 'USER_A');
      assert.match(mockApi.sentMessages[0].body.content, /USER_A/);

      // Add USER_A to allowlist
      settings.update({ im: { ...settings.get().im, qqBot: { ...settings.get().im.qqBot, allowedOpenIds: ['USER_A'] } } });

      // Unauthorized USER_B silently blocked
      const strRaw = JSON.stringify({
        op: 0,
        id: 'ev_stranger',
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg_stranger', author: { user_openid: 'USER_B' }, content: '偷跑' },
      });
      await fetch(`${base}/api/channels/qqbot/webhook`, { method: 'POST', headers: signReq(strRaw), body: strRaw });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(receivedTexts.length, 0);
      assert.equal(mockApi.sentMessages.length, 1);

      // Authorized C2C + duplicate suppressed
      const c2cRaw = JSON.stringify({
        op: 0,
        id: 'ev_c2c_1',
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg_c2c_1', author: { user_openid: 'USER_A' }, content: '帮我总结今天进度' },
      });
      await fetch(`${base}/api/channels/qqbot/webhook`, { method: 'POST', headers: signReq(c2cRaw), body: c2cRaw });
      await fetch(`${base}/api/channels/qqbot/webhook`, { method: 'POST', headers: signReq(c2cRaw), body: c2cRaw });
      await until(() => mockApi.sentMessages.length >= 2);
      assert.deepEqual(receivedTexts, ['帮我总结今天进度']);
      assert.equal(mockApi.sentMessages[1].url, '/v2/users/USER_A/messages');
      assert.equal(mockApi.sentMessages[1].body.msg_id, 'msg_c2c_1');
      assert.equal(mockApi.sentMessages[1].body.content, '回复:帮我总结今天进度');

      // Group @ message strips <@!...> mention and replies passively to group
      const grpRaw = JSON.stringify({
        op: 0,
        id: 'ev_grp_1',
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: { id: 'msg_grp_1', group_openid: 'GRP_9', author: { member_openid: 'USER_A' }, content: '<@!102001234> 状态如何' },
      });
      await fetch(`${base}/api/channels/qqbot/webhook`, { method: 'POST', headers: signReq(grpRaw), body: grpRaw });
      await until(() => mockApi.sentMessages.length >= 3);
      assert.equal(receivedTexts[1], '状态如何');
      assert.equal(mockApi.sentMessages[2].url, '/v2/groups/GRP_9/messages');
      assert.equal(mockApi.sentMessages[2].body.msg_id, 'msg_grp_1');

      // /stop triggers stopActive immediately
      const stopRaw = JSON.stringify({
        op: 0,
        id: 'ev_stop_1',
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg_stop_1', author: { user_openid: 'USER_A' }, content: '/stop' },
      });
      await fetch(`${base}/api/channels/qqbot/webhook`, { method: 'POST', headers: signReq(stopRaw), body: stopRaw });
      await until(() => mockApi.sentMessages.length >= 4);
      assert.equal(stopCount, 1);
      assert.match(mockApi.sentMessages[3].body.content, /已停止/);

      // notify() increments msg_seq within passive window
      await qq.notify('任务完成', '已发布草稿', 'normal');
      assert.equal(mockApi.sentMessages[4].body.msg_id, 'msg_stop_1');
      assert.equal(mockApi.sentMessages[4].body.msg_seq, 2);
    } finally {
      await qq.stop();
      await web.stop();
      await mockApi.close();
    }
  });
});

test('QqBotChannel connects WebSocket gateway, identifies, dispatches C2C, and resumes on reconnect', async () => {
  await withTempWs(async (ws) => {
    const mockApi = await startMockQqApiServer();
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    secrets.set('QQBOT_APP_SECRET', 'short-sec');
    settings.update({
      im: {
        ...settings.get().im,
        qqBot: {
          enabled: true,
          mode: 'websocket',
          appId: '102001234',
          appSecretName: 'QQBOT_APP_SECRET',
          sandbox: false,
          allowedOpenIds: ['OPEN_1'],
          allowGroupAt: false,
          notifyEnabled: true,
        },
      },
    });

    const sockets = [];
    const sentFrames = [];
    const qq = new QqBotChannel({
      settings,
      secrets,
      sendMessage: async (text) => ({ messageId: 'm_ws', reply: `WS回复:${text}` }),
      stopActive: async () => ({ stopped: false }),
      tokenUrl: `${mockApi.baseUrl}/app/getAppAccessToken`,
      apiBaseOverride: mockApi.baseUrl,
      reconnectBaseMs: 30,
      webSocketFactory: () => {
        const sock = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(data) { sentFrames.push({ idx: sockets.indexOf(sock), frame: JSON.parse(data) }); },
          close() { this.readyState = 3; },
        };
        sockets.push(sock);
        return sock;
      },
    });

    try {
      await qq.start();
      await until(() => sockets.length >= 1);
      assert.equal(sockets.length, 1);

      sockets[0].onopen?.({});
      sockets[0].onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) });
      const idFrame = sentFrames.find((f) => f.idx === 0 && f.frame.op === 2);
      assert.equal(idFrame.frame.d.intents, QQ_INTENT_GROUP_AND_C2C);

      sockets[0].onmessage?.({ data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 'sess_qq_1' } }) });
      assert.equal(qq.getStatus().connected, true);

      // Server heartbeat ping -> immediate op 1 ack
      sockets[0].onmessage?.({ data: JSON.stringify({ op: 1, s: 2, d: null }) });
      assert.ok(sentFrames.some((f) => f.idx === 0 && f.frame.op === 1 && f.frame.d === 2));

      // Inbound C2C dispatch over WebSocket
      sockets[0].onmessage?.({
        data: JSON.stringify({
          op: 0,
          s: 3,
          id: 'ws_ev_1',
          t: 'C2C_MESSAGE_CREATE',
          d: { id: 'ws_msg_1', author: { user_openid: 'OPEN_1' }, content: '在线测试' },
        }),
      });
      await until(() => mockApi.sentMessages.length >= 1);
      assert.equal(mockApi.sentMessages.length, 1);
      assert.equal(mockApi.sentMessages[0].body.content, 'WS回复:在线测试');

      // Disconnect triggers resume (op: 6)
      sockets[0].onclose?.({ code: 1006, reason: 'drop' });
      await until(() => sockets.length >= 2);
      assert.equal(sockets.length, 2);
      sockets[1].onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) });
      const resumeFrame = sentFrames.find((f) => f.idx === 1 && f.frame.op === 6);
      assert.equal(resumeFrame.frame.d.session_id, 'sess_qq_1');
      assert.equal(resumeFrame.frame.d.seq, 3);
    } finally {
      await qq.stop();
      await mockApi.close();
    }
  });
});

test('QqBotChannel websocket rejects unsolicited pairing and requires the local one-use C2C code', async () => {
  await withTempWs(async (ws) => {
    const mockApi = await startMockQqApiServer();
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    secrets.set('QQBOT_APP_SECRET', 'short-sec');
    settings.update({
      im: {
        ...settings.get().im,
        qqBot: {
          enabled: true,
          mode: 'websocket',
          appId: '102001234',
          appSecretName: 'QQBOT_APP_SECRET',
          sandbox: false,
          allowedOpenIds: [],
          allowGroupAt: false,
          notifyEnabled: true,
        },
      },
    });

    const sockets = [];
    const qq = new QqBotChannel({
      settings,
      secrets,
      sendMessage: async (text) => ({ messageId: 'm_1', reply: `已回复:${text}` }),
      stopActive: async () => ({ stopped: false }),
      tokenUrl: `${mockApi.baseUrl}/app/getAppAccessToken`,
      apiBaseOverride: mockApi.baseUrl,
      reconnectBaseMs: 30,
      webSocketFactory: () => {
        const sock = { readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null, send() {}, close() {} };
        sockets.push(sock);
        return sock;
      },
    });

    try {
      await qq.start();
      await until(() => sockets.length >= 1);
      sockets[0].onopen?.({});
      sockets[0].onmessage?.({ data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 's_pair' } }) });

      // Unpaired state returns actionable test-notify hint
      assert.equal(qq.getStatus().pairedCount, 0);
      const unpairedTest = await qq.sendTestNotify();
      assert.equal(unpairedTest.ok, false);
      assert.match(unpairedTest.detail, /尚未配对/);

      // Becoming a friend grants no access.
      sockets[0].onmessage?.({
        data: JSON.stringify({ op: 0, s: 2, id: 'ev_fa_1', t: 'FRIEND_ADD', d: { openid: 'OPEN_FRIEND_1' } }),
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(settings.get().im.qqBot?.allowedOpenIds, []);
      const code = qq.startPairing().code;
      const pair = (id, candidate) => sockets[0].onmessage?.({
        data: JSON.stringify({ op: 0, s: 3, id, t: 'C2C_MESSAGE_CREATE',
          d: { id, author: { user_openid: 'OPEN_FRIEND_1' }, content: '/pair ' + candidate } }),
      });
      pair('bad', 'wrong');
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(settings.get().im.qqBot?.allowedOpenIds, []);
      pair('confirmed', code);
      await until(() => mockApi.sentMessages.length >= 1);
      assert.deepEqual(settings.get().im.qqBot?.allowedOpenIds, ['OPEN_FRIEND_1']);
      assert.equal(qq.getStatus().pairedCount, 1);
      assert.match(mockApi.sentMessages[0].body.content, /已配对/);

      // Normal proactive notify pushes without active passive target
      await qq.notify('收到 1 封新邮件', '• Invoice', 'normal');
      assert.equal(mockApi.sentMessages[1].url, '/v2/users/OPEN_FRIEND_1/messages');
      assert.equal(mockApi.sentMessages[1].body.msg_id, undefined);
      assert.match(mockApi.sentMessages[1].body.content, /收到 1 封新邮件/);

      const okTest = await qq.sendTestNotify();
      assert.equal(okTest.ok, true);
    } finally {
      await qq.stop();
      await mockApi.close();
    }
  });
});

test('QqBotChannel warns user not to duplicate-retry when request is still in progress', async () => {
  await withTempWs(async (ws) => {
    const mockApi = await startMockQqApiServer();
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    secrets.set('QQBOT_APP_SECRET', 'short-sec');
    settings.update({
      im: {
        ...settings.get().im,
        qqBot: { enabled: true, mode: 'websocket', appId: '102001234', appSecretName: 'QQBOT_APP_SECRET', sandbox: false, allowedOpenIds: ['OPEN_1'], allowGroupAt: false, notifyEnabled: true },
      },
    });
    let sock;
    const qq = new QqBotChannel({
      settings,
      secrets,
      sendMessage: async () => { throw new Error('Goal main chat reply timed out (request still in progress; avoid duplicate retry)'); },
      stopActive: async () => ({ stopped: false }),
      tokenUrl: `${mockApi.baseUrl}/app/getAppAccessToken`,
      apiBaseOverride: mockApi.baseUrl,
      reconnectBaseMs: 30,
      webSocketFactory: () => {
        sock = { readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null, send() {}, close() {} };
        return sock;
      },
    });
    try {
      await qq.start();
      await until(() => Boolean(sock));
      sock.onmessage?.({ data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 's1' } }) });
      sock.onmessage?.({ data: JSON.stringify({ op: 0, s: 2, id: 'e_timeout', t: 'C2C_MESSAGE_CREATE', d: { id: 'm_timeout', author: { user_openid: 'OPEN_1' }, content: '慢请求' } }) });
      await until(() => mockApi.sentMessages.length >= 1);
      assert.match(mockApi.sentMessages[0].body.content, /避免重复发送/);
    } finally {
      await qq.stop();
      await mockApi.close();
    }
  });
});
