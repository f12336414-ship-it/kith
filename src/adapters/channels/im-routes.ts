import type { QqBotStatus, WeixinStatus } from '../../contracts/settings-types.js';
import type { QqBotChannel } from './qqbot-channel.js';
import type { QqQrBindManager } from './qqbot-qr.js';
import type { WebRouteModule } from './web-http.js';
import type { WeixinChannel } from './weixin-channel.js';

const QQ_STATUS_FALLBACK: QqBotStatus = {
  enabled: false,
  configured: false,
  mode: 'websocket',
  sandbox: false,
  connected: false,
  pairedCount: 0,
  webhookPath: '/api/channels/qqbot/webhook',
};

const WEIXIN_STATUS_FALLBACK: WeixinStatus = {
  enabled: false,
  configured: false,
  connected: false,
  botId: '',
  allowedCount: 0,
};

export function bindImChannelRoutes(opts: {
  qqBot?: QqBotChannel;
  qqQrBind?: QqQrBindManager;
  weixin?: WeixinChannel;
}): WebRouteModule {
  const { qqBot, qqQrBind, weixin } = opts;
  return {
    name: 'im-channels',
    async handle({ method, url, req, readJson, readRaw, sendJson }) {
      const p = url.pathname;
      if (method === 'GET' && p === '/api/channels/qqbot/status') {
        sendJson(200, qqBot ? qqBot.getStatus() : QQ_STATUS_FALLBACK);
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/test') {
        if (!qqBot) sendJson(501, { error: 'QQBot test unavailable' });
        else sendJson(200, await qqBot.testConnection());
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/test-notify') {
        if (!qqBot) sendJson(501, { error: 'QQBot notify unavailable' });
        else sendJson(200, await qqBot.sendTestNotify());
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/webhook') {
        if (!qqBot) {
          sendJson(404, { error: 'QQBot webhook unavailable' });
          return true;
        }
        const rawBody = await readRaw();
        const sig = req.headers['x-signature-ed25519'];
        const ts = req.headers['x-signature-timestamp'];
        const out = await qqBot.handleWebhook(rawBody, {
          signature: Array.isArray(sig) ? sig[0] : sig,
          timestamp: Array.isArray(ts) ? ts[0] : ts,
        });
        sendJson(out.statusCode, out.body);
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/pair') {
        try {
          if (!qqBot) sendJson(501, { error: 'QQBot pairing unavailable' });
          else sendJson(200, qqBot.startPairing());
        } catch (err) {
          sendJson(409, { error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/qr/start') {
        if (!qqQrBind) sendJson(501, { error: 'QQBot QR bind unavailable' });
        else sendJson(200, await qqQrBind.start());
        return true;
      }
      if (method === 'GET' && p === '/api/channels/qqbot/qr/status') {
        sendJson(200, qqQrBind ? qqQrBind.get() : { provider: 'qqbot', sessionId: '', status: 'idle', message: '未初始化' });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/qr/cancel') {
        sendJson(200, qqQrBind ? qqQrBind.cancel() : { cancelled: false });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/disconnect') {
        qqQrBind?.cancel();
        sendJson(200, qqBot ? await qqBot.disconnect() : { disconnected: false });
        return true;
      }
      if (method === 'GET' && p === '/api/channels/weixin/status') {
        sendJson(200, weixin ? weixin.getStatus() : WEIXIN_STATUS_FALLBACK);
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/qr/start') {
        if (!weixin) sendJson(501, { error: 'Weixin QR login unavailable' });
        else sendJson(200, await weixin.startQrLogin());
        return true;
      }
      if (method === 'GET' && p === '/api/channels/weixin/qr/status') {
        sendJson(200, weixin ? weixin.getQrLogin() : { provider: 'weixin', sessionId: '', status: 'idle', message: '未初始化' });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/qr/verify') {
        const body = await readJson();
        sendJson(
          200,
          weixin
            ? weixin.submitVerifyCode(String(body.code ?? ''))
            : { provider: 'weixin', sessionId: '', status: 'idle', message: '未初始化' }
        );
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/qr/cancel') {
        sendJson(200, weixin ? weixin.cancelQrLogin() : { cancelled: false });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/disconnect') {
        sendJson(200, weixin ? await weixin.disconnect() : { disconnected: false });
        return true;
      }
      return false;
    },
  };
}
