import type { ConnectionTestResult, ImQrLoginState, QqBotStatus, WeixinStatus } from '../../contracts/settings-types.js';
import type { QqBotChannel } from './qqbot-channel.js';
import type { QqQrBindManager } from './qqbot-qr.js';
import type { WebRouteModule } from './web-http.js';
import type { WeixinChannel } from './weixin-channel.js';

export function bindImChannelRoutes(opts: {
  qqBot?: QqBotChannel;
  qqQrBind?: QqQrBindManager;
  weixin?: WeixinChannel;
}): WebRouteModule {
  return createImChannelRoutes({
    ...(opts.qqBot
      ? {
          getQqBotStatus: () => opts.qqBot!.getStatus(),
          testQqBot: () => opts.qqBot!.testConnection(),
          handleQqWebhook: (raw, headers) => opts.qqBot!.handleWebhook(raw, headers),
          disconnectQqBot: () => opts.qqBot!.disconnect(),
        }
      : {}),
    ...(opts.qqQrBind
      ? {
          startQqQrBind: () => opts.qqQrBind!.start(),
          getQqQrBind: () => opts.qqQrBind!.get(),
          cancelQqQrBind: () => opts.qqQrBind!.cancel(),
        }
      : {}),
    ...(opts.weixin
      ? {
          getWeixinStatus: () => opts.weixin!.getStatus(),
          startWeixinQr: () => opts.weixin!.startQrLogin(),
          getWeixinQr: () => opts.weixin!.getQrLogin(),
          submitWeixinVerifyCode: (code) => opts.weixin!.submitVerifyCode(code),
          cancelWeixinQr: () => opts.weixin!.cancelQrLogin(),
          disconnectWeixin: () => opts.weixin!.disconnect(),
        }
      : {}),
  });
}

export interface ImChannelRoutesDeps {
  getQqBotStatus?(): QqBotStatus;
  testQqBot?(): Promise<ConnectionTestResult>;
  handleQqWebhook?(
    rawBody: string,
    headers: { signature?: string; timestamp?: string }
  ): Promise<{ statusCode: number; body: unknown }>;
  startQqQrBind?(): Promise<ImQrLoginState>;
  getQqQrBind?(): ImQrLoginState;
  cancelQqQrBind?(): { cancelled: boolean };
  disconnectQqBot?(): Promise<{ disconnected: boolean }>;
  getWeixinStatus?(): WeixinStatus;
  startWeixinQr?(): Promise<ImQrLoginState>;
  getWeixinQr?(): ImQrLoginState;
  submitWeixinVerifyCode?(code: string): ImQrLoginState;
  cancelWeixinQr?(): { cancelled: boolean };
  disconnectWeixin?(): Promise<{ disconnected: boolean }>;
}

export function createImChannelRoutes(deps: ImChannelRoutesDeps): WebRouteModule {
  return {
    name: 'im-channels',
    async handle({ method, url, req, readJson, readRaw, sendJson }) {
      const p = url.pathname;
      if (method === 'GET' && p === '/api/channels/qqbot/status') {
        const fallback: QqBotStatus = {
          enabled: false,
          configured: false,
          mode: 'websocket',
          sandbox: false,
          connected: false,
          webhookPath: '/api/channels/qqbot/webhook',
        };
        sendJson(200, deps.getQqBotStatus ? deps.getQqBotStatus() : fallback);
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/test') {
        if (!deps.testQqBot) sendJson(501, { error: 'QQBot test unavailable' });
        else sendJson(200, await deps.testQqBot());
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/webhook') {
        if (!deps.handleQqWebhook) {
          sendJson(404, { error: 'QQBot webhook unavailable' });
          return true;
        }
        const rawBody = await readRaw();
        const sig = req.headers['x-signature-ed25519'];
        const ts = req.headers['x-signature-timestamp'];
        const out = await deps.handleQqWebhook(rawBody, {
          signature: Array.isArray(sig) ? sig[0] : sig,
          timestamp: Array.isArray(ts) ? ts[0] : ts,
        });
        sendJson(out.statusCode, out.body);
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/qr/start') {
        if (!deps.startQqQrBind) sendJson(501, { error: 'QQBot QR bind unavailable' });
        else sendJson(200, await deps.startQqQrBind());
        return true;
      }
      if (method === 'GET' && p === '/api/channels/qqbot/qr/status') {
        sendJson(200, deps.getQqQrBind ? deps.getQqQrBind() : { provider: 'qqbot', sessionId: '', status: 'idle', message: '未初始化' });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/qr/cancel') {
        sendJson(200, deps.cancelQqQrBind ? deps.cancelQqQrBind() : { cancelled: false });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/qqbot/disconnect') {
        sendJson(200, deps.disconnectQqBot ? await deps.disconnectQqBot() : { disconnected: false });
        return true;
      }
      if (method === 'GET' && p === '/api/channels/weixin/status') {
        const fallback: WeixinStatus = { enabled: false, configured: false, connected: false, botId: '', allowedCount: 0 };
        sendJson(200, deps.getWeixinStatus ? deps.getWeixinStatus() : fallback);
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/qr/start') {
        if (!deps.startWeixinQr) sendJson(501, { error: 'Weixin QR login unavailable' });
        else sendJson(200, await deps.startWeixinQr());
        return true;
      }
      if (method === 'GET' && p === '/api/channels/weixin/qr/status') {
        sendJson(200, deps.getWeixinQr ? deps.getWeixinQr() : { provider: 'weixin', sessionId: '', status: 'idle', message: '未初始化' });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/qr/verify') {
        const body = await readJson();
        sendJson(
          200,
          deps.submitWeixinVerifyCode
            ? deps.submitWeixinVerifyCode(String(body.code ?? ''))
            : { provider: 'weixin', sessionId: '', status: 'idle', message: '未初始化' }
        );
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/qr/cancel') {
        sendJson(200, deps.cancelWeixinQr ? deps.cancelWeixinQr() : { cancelled: false });
        return true;
      }
      if (method === 'POST' && p === '/api/channels/weixin/disconnect') {
        sendJson(200, deps.disconnectWeixin ? await deps.disconnectWeixin() : { disconnected: false });
        return true;
      }
      return false;
    },
  };
}
