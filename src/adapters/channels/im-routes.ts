import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebChannelHandlers } from '../../contracts/ports.js';
import { readJsonBody, readRawBody, sendJson } from './web-api-router.js';

export async function handleChannelApi(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  handlers: WebChannelHandlers
): Promise<boolean> {
  const p = url.pathname;

  if (method === 'GET' && p === '/api/channels/qqbot/status') {
    const fallback = { enabled: false, configured: false, mode: 'websocket', sandbox: false, connected: false, webhookPath: '/api/channels/qqbot/webhook' };
    sendJson(res, 200, handlers.getQqBotStatus ? handlers.getQqBotStatus() : fallback);
    return true;
  }
  if (method === 'POST' && p === '/api/channels/qqbot/test') {
    if (!handlers.testQqBot) sendJson(res, 501, { error: 'QQBot test unavailable' });
    else sendJson(res, 200, await handlers.testQqBot());
    return true;
  }
  if (method === 'POST' && p === '/api/channels/qqbot/webhook') {
    if (!handlers.handleQqWebhook) {
      sendJson(res, 404, { error: 'QQBot webhook unavailable' });
      return true;
    }
    const rawBody = await readRawBody(req);
    const sig = req.headers['x-signature-ed25519'];
    const ts = req.headers['x-signature-timestamp'];
    const out = await handlers.handleQqWebhook(rawBody, {
      signature: Array.isArray(sig) ? sig[0] : sig,
      timestamp: Array.isArray(ts) ? ts[0] : ts,
    });
    sendJson(res, out.statusCode, out.body);
    return true;
  }
  if (method === 'POST' && p === '/api/channels/qqbot/qr/start') {
    if (!handlers.startQqQrBind) sendJson(res, 501, { error: 'QQBot QR bind unavailable' });
    else sendJson(res, 200, await handlers.startQqQrBind());
    return true;
  }
  if (method === 'GET' && p === '/api/channels/qqbot/qr/status') {
    sendJson(res, 200, handlers.getQqQrBind ? handlers.getQqQrBind() : { provider: 'qqbot', sessionId: '', status: 'idle', message: '未初始化' });
    return true;
  }
  if (method === 'POST' && p === '/api/channels/qqbot/qr/cancel') {
    sendJson(res, 200, handlers.cancelQqQrBind ? handlers.cancelQqQrBind() : { cancelled: false });
    return true;
  }
  if (method === 'POST' && p === '/api/channels/qqbot/disconnect') {
    sendJson(res, 200, handlers.disconnectQqBot ? await handlers.disconnectQqBot() : { disconnected: false });
    return true;
  }

  if (method === 'GET' && p === '/api/channels/weixin/status') {
    const fallback = { enabled: false, configured: false, connected: false, botId: '', allowedCount: 0 };
    sendJson(res, 200, handlers.getWeixinStatus ? handlers.getWeixinStatus() : fallback);
    return true;
  }
  if (method === 'POST' && p === '/api/channels/weixin/qr/start') {
    if (!handlers.startWeixinQr) sendJson(res, 501, { error: 'Weixin QR login unavailable' });
    else sendJson(res, 200, await handlers.startWeixinQr());
    return true;
  }
  if (method === 'GET' && p === '/api/channels/weixin/qr/status') {
    sendJson(res, 200, handlers.getWeixinQr ? handlers.getWeixinQr() : { provider: 'weixin', sessionId: '', status: 'idle', message: '未初始化' });
    return true;
  }
  if (method === 'POST' && p === '/api/channels/weixin/qr/verify') {
    const body = await readJsonBody(req);
    sendJson(res, 200, handlers.submitWeixinVerifyCode ? handlers.submitWeixinVerifyCode(String(body.code ?? '')) : { provider: 'weixin', sessionId: '', status: 'idle', message: '未初始化' });
    return true;
  }
  if (method === 'POST' && p === '/api/channels/weixin/qr/cancel') {
    sendJson(res, 200, handlers.cancelWeixinQr ? handlers.cancelWeixinQr() : { cancelled: false });
    return true;
  }
  if (method === 'POST' && p === '/api/channels/weixin/disconnect') {
    sendJson(res, 200, handlers.disconnectWeixin ? await handlers.disconnectWeixin() : { disconnected: false });
    return true;
  }

  return false;
}
