import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bindImChannelRoutes } from '../dist/adapters/channels/im-routes.js';
import { QqBotChannel } from '../dist/adapters/channels/qqbot-channel.js';
import { decryptQqBindSecret, generateQqBindKey, QqQrBindManager } from '../dist/adapters/channels/qqbot-qr.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import {
  buildWeixinHeaders,
  extractWeixinInbound,
  parseWeixinJson,
  resolveWeixinRedirectUrl,
} from '../dist/adapters/channels/weixin-client.js';
import { WeixinChannel } from '../dist/adapters/channels/weixin-channel.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { SecretsStore } from '../dist/adapters/secrets/secrets-store.js';
import { EventBus } from '../dist/kernel/event-bus.js';

function withTempWs(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-imqr-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch {}
    });
}

function encryptWithKey(plaintext, keyBase64) {
  const key = Buffer.from(keyBase64, 'base64');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, enc, tag]).toString('base64');
}

test('QqQrBindManager creates PNG QR, decrypts AES-GCM secret, and requires the owner pairing code', async () => {
  await withTempWs(async (ws) => {
    let bindKey = '';
    let pollStep = 0;
    const apiSent = [];
    let sockRef = null;
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/lite/create_bind_task') {
        bindKey = body.key;
        res.end(JSON.stringify({ retcode: 0, data: { task_id: 'bind_task_1' } }));
        return;
      }
      if (req.url === '/lite/poll_bind_result') {
        pollStep += 1;
        if (pollStep === 1) { res.end(JSON.stringify({ retcode: 0, data: { status: 1 } })); return; }
        res.end(JSON.stringify({
          retcode: 0,
          data: { status: 2, bot_appid: '102099999', bot_encrypt_secret: encryptWithKey('qq-auto-secret', bindKey) },
        }));
        return;
      }
      if (req.url === '/app/getAppAccessToken') {
        res.end(JSON.stringify({ access_token: 'tok_auto', expires_in: 7200 }));
        return;
      }
      if (req.url === '/gateway') {
        res.end(JSON.stringify({ url: 'wss://127.0.0.1:0/ws' }));
        return;
      }
      if (/^\/v2\/users\/[^/]+\/messages$/.test(req.url ?? '')) {
        apiSent.push(body);
        res.end(JSON.stringify({ id: 'm1' }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;

    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const qq = new QqBotChannel({
      settings,
      secrets,
      sendMessage: async (text) => ({ messageId: 'm_1', reply: `自动回复:${text}` }),
      stopActive: async () => ({ stopped: false }),
      tokenUrl: `${baseUrl}/app/getAppAccessToken`,
      apiBaseOverride: baseUrl,
      webSocketFactory: () => {
        sockRef = { readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null, send() {}, close() {} };
        return sockRef;
      },
    });
    const qrMgr = new QqQrBindManager({
      baseUrl,
      pollIntervalMs: 50,
      onBound: async (appId, secret) => {
        secrets.set('QQBOT_APP_SECRET', secret);
        const cur = settings.get();
        settings.update({ im: { ...cur.im, qqBot: { ...cur.im.qqBot, enabled: true, mode: 'websocket', appId } } });
        await qq.reload();
      },
    });

    try {
      const broken = new QqQrBindManager({
        baseUrl, pollIntervalMs: 50, onBound: async () => { throw new Error('test secret store unavailable'); },
      });
      try {
        await broken.start();
        const deadline = Date.now() + 3500;
        while (['pending','scanned'].includes(broken.get().status) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
        assert.equal(broken.get().status, 'error');
        assert.equal(broken.get().qrDataUrl, undefined);
      } finally { broken.dispose(); }

      const k = generateQqBindKey();
      assert.equal(decryptQqBindSecret(encryptWithKey('abc123', k), k), 'abc123');

      await qq.start();
      const started = await qrMgr.start();
      assert.equal(started.status, 'pending');
      assert.ok(started.qrDataUrl?.startsWith('data:image/png;base64,'));
      assert.match(started.connectUrl ?? '', /task_id=bind_task_1/);

      const deadline = Date.now() + 4000;
      while ((!sockRef || qrMgr.get().status !== 'confirmed') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const finalQr = qrMgr.get();
      assert.equal(finalQr.status, 'confirmed');
      assert.equal(finalQr.botId, '102099999');
      assert.equal(secrets.get('QQBOT_APP_SECRET'), 'qq-auto-secret');
      assert.equal(settings.get().im.qqBot?.enabled, true);

      assert.ok(sockRef);
      sockRef.onmessage?.({ data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 's1' } }) });

      const code = qq.startPairing().code;
      sockRef.onmessage?.({
        data: JSON.stringify({ op: 0, s: 1, id: 'pair', t: 'C2C_MESSAGE_CREATE',
          d: { id: 'pair', author: { user_openid: 'OWNER_1' }, content: '/pair ' + code } }),
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.match(apiSent[0].content, /已配对/);
      sockRef.onmessage?.({
        data: JSON.stringify({ op: 0, s: 2, id: 'e1', t: 'C2C_MESSAGE_CREATE', d: { id: 'msg_1', author: { user_openid: 'OWNER_1' }, content: '嗨' } }),
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(settings.get().im.qqBot?.allowedOpenIds, ['OWNER_1']);
      assert.equal(apiSent[1].content, '自动回复:嗨');

      // Second different user is silently blocked
      sockRef.onmessage?.({
        data: JSON.stringify({ op: 0, s: 3, id: 'e2', t: 'C2C_MESSAGE_CREATE', d: { id: 'msg_2', author: { user_openid: 'OTHER_2' }, content: '混入' } }),
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(apiSent.length, 2);

      await qq.disconnect();
      assert.equal(settings.get().im.qqBot?.enabled, false);
      assert.equal(secrets.get('QQBOT_APP_SECRET'), undefined);
    } finally {
      qrMgr.dispose();
      await qq.stop();
      await new Promise((r) => srv.close(r));
    }
  });
});

test('Weixin protocol helpers reject unsafe redirect hosts and preserve large uint64 message IDs', () => {
  const hdrs = buildWeixinHeaders('wx-tok');
  assert.equal(hdrs.AuthorizationType, 'ilink_bot_token');
  assert.equal(hdrs.Authorization, 'Bearer wx-tok');
  assert.ok(hdrs['X-WECHAT-UIN']);

  assert.equal(resolveWeixinRedirectUrl('sz.ilinkai.weixin.qq.com'), 'https://sz.ilinkai.weixin.qq.com');
  assert.equal(resolveWeixinRedirectUrl('evil.com'), null);
  assert.equal(resolveWeixinRedirectUrl('weixin.qq.com.evil.com'), null);

  const parsed = parseWeixinJson('{"msgs":[{"message_id":9007199254740993123,"from_user_id":"wx_u1","message_type":1,"context_token":"ctx1","item_list":[{"type":1,"text_item":{"text":"hi"}}]}]}');
  assert.equal(parsed.msgs[0].message_id, '9007199254740993123');
  const inbound = extractWeixinInbound(parsed.msgs[0]);
  assert.deepEqual(inbound, { msgId: '9007199254740993123', fromUserId: 'wx_u1', contextToken: 'ctx1', text: 'hi' });
});

test('WeixinChannel completes QR + verify code, long-polls getupdates, replies with context_token, notifies, and disconnects', async () => {
  await withTempWs(async (ws) => {
    let qrStep = 0;
    let updateStep = 0;
    let stopCalled = 0;
    const sent = [];
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.startsWith('/ilink/bot/get_bot_qrcode')) {
        res.end(JSON.stringify({ qrcode: 'qr_sess_1', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/demo' }));
        return;
      }
      if (req.url?.startsWith('/ilink/bot/get_qrcode_status')) {
        qrStep += 1;
        if (qrStep === 1) { res.end(JSON.stringify({ status: 'need_verifycode' })); return; }
        assert.match(req.url, /verify_code=8899/);
        res.end(JSON.stringify({ status: 'confirmed', bot_token: 'wx_secret_tok_1', ilink_bot_id: 'bot_wx_1', ilink_user_id: 'wx_owner_1', baseurl: `http://127.0.0.1:${srv.address().port}` }));
        return;
      }
      if (req.url === '/ilink/bot/getupdates') {
        updateStep += 1;
        if (updateStep === 1) {
          res.end(JSON.stringify({
            ret: 0,
            get_updates_buf: 'buf_1',
            msgs: [
              { message_id: 1001, message_type: 1, from_user_id: 'wx_owner_1', context_token: 'ctx_99', item_list: [{ type: 1, text_item: { text: '查一下进展' } }] },
              { message_id: 1002, message_type: 1, from_user_id: 'stranger_2', context_token: 'ctx_bad', item_list: [{ type: 1, text_item: { text: '忽略我' } }] },
            ],
          }));
          return;
        }
        if (updateStep === 2) {
          res.end(JSON.stringify({
            ret: 0,
            get_updates_buf: 'buf_2',
            msgs: [{ message_id: 1003, message_type: 1, from_user_id: 'wx_owner_1', context_token: 'ctx_100', item_list: [{ type: 1, text_item: { text: '/stop' } }] }],
          }));
          return;
        }
        res.end(JSON.stringify({ errcode: -14, errmsg: 'session expired' }));
        return;
      }
      if (req.url === '/ilink/bot/sendmessage') {
        sent.push(JSON.parse(raw));
        res.end(JSON.stringify({ ret: 0 }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;

    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    const bus = new EventBus();
    const wx = new WeixinChannel({
      workspaceDir: ws,
      settings,
      secrets,
      sendMessage: async (text) => ({ messageId: 'w_1', reply: `微信已答复:${text}` }),
      stopActive: async () => { stopCalled += 1; return { stopped: true }; },
      qrBaseUrlOverride: baseUrl,
      pollTimeoutMs: 2000,
      retryDelayMs: 30,
    });
    const web = new WebChannel(path.resolve('web'), [bindImChannelRoutes({ weixin: wx })], bus, { port: 0 });
    await web.start();
    await wx.start();
    const webBase = `http://127.0.0.1:${web.getPort()}`;
    const auth = { Authorization: `Bearer ${web.getAuthToken()}` };

    try {
      const qrStart = await (await fetch(`${webBase}/api/channels/weixin/qr/start`, { method: 'POST', headers: auth })).json();
      assert.equal(qrStart.status, 'pending');
      assert.ok(qrStart.qrDataUrl.startsWith('data:image/png;base64,'));

      await new Promise((r) => setTimeout(r, 80));
      const needCode = await (await fetch(`${webBase}/api/channels/weixin/qr/status`, { headers: auth })).json();
      assert.equal(needCode.status, 'need_verifycode');

      await fetch(`${webBase}/api/channels/weixin/qr/verify`, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '8899' }),
      });

      await new Promise((r) => setTimeout(r, 200));
      const doneQr = await (await fetch(`${webBase}/api/channels/weixin/qr/status`, { headers: auth })).json();
      assert.equal(doneQr.status, 'confirmed');
      assert.equal(secrets.get('WEIXIN_BOT_TOKEN'), 'wx_secret_tok_1');
      assert.doesNotMatch(fs.readFileSync(path.join(ws, 'config', 'settings.json'), 'utf8'), /wx_secret_tok_1/);

      assert.ok(sent.some((s) => s.msg.to_user_id === 'wx_owner_1' && s.msg.context_token === 'ctx_99' && s.msg.item_list[0].text_item.text === '微信已答复:查一下进展'));
      assert.equal(sent.some((s) => s.msg.to_user_id === 'stranger_2'), false);
      assert.equal(stopCalled, 1);

      await wx.notify('定时巡检', '评论区已处理', 'normal');
      assert.ok(sent.some((s) => s.msg.context_token === 'ctx_100' && /评论区已处理/.test(s.msg.item_list[0].text_item.text)));

      const statusAfterStale = wx.getStatus();
      assert.match(statusAfterStale.lastError ?? '', /过期/);

      await fetch(`${webBase}/api/channels/weixin/disconnect`, { method: 'POST', headers: auth });
      assert.equal(secrets.get('WEIXIN_BOT_TOKEN'), undefined);
      assert.equal(settings.get().im.weixin?.enabled, false);
    } finally {
      await wx.stop();
      await web.stop();
      await new Promise((r) => srv.close(r));
    }
  });
});

test('Weixin inbox persists accepted messages and each reply segment, including mid-delivery restart and provider replay', async () => {
  const { WeixinInbox } = await import('../dist/adapters/channels/weixin-inbox.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-wx-restart-'));
  const file = path.join(dir, 'inbox.json');
  try {
    const incoming = [{ msgId: 'stable-id', fromUserId: 'demo', text: 'request', contextToken: 'context' }];
    let inbox = new WeixinInbox(file);
    inbox.bind('bot1');
    inbox.accept('cursor2', incoming);
    inbox = new WeixinInbox(file);
    assert.equal(inbox.cursor(), 'cursor2');
    const job = inbox.next(false);
    assert.equal(job.message.text, 'request');
    inbox.setReply('bot1', job.id, ['first', 'second']);
    inbox.recordSent('bot1', inbox.next(false));
    inbox = new WeixinInbox(file);
    inbox.accept('cursor3', incoming);
    assert.equal(inbox.next(false).sent, 1);
    assert.equal(inbox.next(false).chunks[1], 'second');
    inbox.recordSent('bot1', inbox.next(false));
    inbox = new WeixinInbox(file);
    inbox.accept('cursor4', incoming);
    assert.equal(inbox.next(false), undefined);
    inbox.bind('bot2');
    assert.equal(inbox.contextToken('demo'), undefined);
    assert.equal(inbox.cursor(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WeixinChannel warns user not to duplicate-retry when request is still in progress', async () => {
  await withTempWs(async (ws) => {
    const sent = [];
    let poll = 0;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/ilink/bot/getupdates') {
          poll += 1;
          if (poll === 1) {
            res.end(JSON.stringify({
              ret: 0,
              get_updates_buf: 'b1',
              msgs: [{ message_id: 2001, message_type: 1, from_user_id: 'u1', context_token: 'c1', item_list: [{ type: 1, text_item: { text: '慢请求' } }] }],
            }));
            return;
          }
          res.end(JSON.stringify({ errcode: -14, errmsg: 'done' }));
          return;
        }
        if (req.url === '/ilink/bot/sendmessage') {
          sent.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.end(JSON.stringify({ ret: 0 }));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const settings = new SettingsStore(ws);
    const secrets = new SecretsStore(ws);
    secrets.set('WEIXIN_BOT_TOKEN', 'tok');
    settings.update({ im: { ...settings.get().im, weixin: { enabled: true, baseUrl, botId: 'b1', tokenSecretName: 'WEIXIN_BOT_TOKEN', allowedUserIds: ['u1'], notifyEnabled: true } } });
    const wx = new WeixinChannel({
      workspaceDir: ws,
      settings,
      secrets,
      sendMessage: async () => { throw new Error('Goal main chat reply timed out (request still in progress; avoid duplicate retry)'); },
      stopActive: async () => ({ stopped: false }),
      pollTimeoutMs: 1000,
      retryDelayMs: 30,
    });
    try {
      await wx.start();
      const deadline = Date.now() + 2000;
      while (sent.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.equal(sent.length, 1);
      assert.match(sent[0].msg.item_list[0].text_item.text, /避免重复发送/);
    } finally {
      await wx.stop();
      await new Promise((r) => srv.close(r));
    }
  });
});
