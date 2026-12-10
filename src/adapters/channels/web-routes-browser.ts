import { z } from 'zod';
import type { BrowserLiveAction, BrowserLiveViewPort } from '../../contracts/web-ports.js';
import type { WebRouteModule } from './web-http.js';

const targetIdField = z.string().min(1).max(120).optional();
const coordField = z.number().finite().min(0).max(4000);
const mouseBtn = z.enum(['left', 'right', 'middle']).optional();

const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), targetId: targetIdField, x: coordField, y: coordField, button: mouseBtn, clickCount: z.number().int().min(1).max(3).optional() }),
  z.object({ action: z.literal('mouse_down'), targetId: targetIdField, x: coordField, y: coordField, button: z.enum(['left', 'right']).optional() }),
  z.object({ action: z.literal('mouse_move'), targetId: targetIdField, x: coordField, y: coordField, buttons: z.number().int().min(0).max(16).optional() }),
  z.object({ action: z.literal('mouse_up'), targetId: targetIdField, x: coordField, y: coordField, button: z.enum(['left', 'right']).optional() }),
  z.object({ action: z.literal('wheel'), targetId: targetIdField, x: coordField, y: coordField, deltaX: z.number().finite().min(-2000).max(2000).optional(), deltaY: z.number().finite().min(-2000).max(2000) }),
  z.object({ action: z.literal('text'), targetId: targetIdField, text: z.string().min(1).max(4000) }),
  z.object({ action: z.literal('key'), targetId: targetIdField, key: z.string().min(1).max(24) }),
  z.object({ action: z.literal('navigate'), targetId: targetIdField, url: z.string().min(1).max(2048) }),
  z.object({ action: z.literal('reload'), targetId: targetIdField }),
  z.object({ action: z.literal('back'), targetId: targetIdField }),
  z.object({ action: z.literal('forward'), targetId: targetIdField }),
  z.object({ action: z.literal('switch_tab'), targetId: z.string().min(1).max(120) }),
  z.object({ action: z.literal('new_tab'), url: z.string().max(2048).optional() }),
  z.object({ action: z.literal('close_tab'), targetId: z.string().min(1).max(120) }),
]);

export function createBrowserRoutes(liveView: BrowserLiveViewPort): WebRouteModule {
  return {
    name: 'browser-live-view',
    async handle({ method, url, req, res, readJson, sendJson }) {
      const p = url.pathname;
      if (method === 'GET' && p === '/api/browser/state') {
        const targetId = url.searchParams.get('targetId')?.trim() || undefined;
        sendJson(200, { state: await liveView.getState(targetId) });
        return true;
      }
      if (method === 'POST' && p === '/api/browser/open') {
        const body = await readJson();
        const rawUrl = typeof body.url === 'string' ? body.url.trim() : undefined;
        try {
          sendJson(200, { state: await liveView.open(rawUrl) });
        } catch (err) {
          sendJson(400, { error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }
      if (method === 'POST' && p === '/api/browser/action') {
        const parsed = actionSchema.safeParse(await readJson());
        if (!parsed.success) {
          sendJson(400, { error: parsed.error.issues[0]?.message || 'Invalid browser action' });
          return true;
        }
        try {
          const state = await liveView.dispatchAction(parsed.data as BrowserLiveAction);
          sendJson(200, { ok: true, state });
        } catch (err) {
          sendJson(400, { error: err instanceof Error ? err.message : String(err) });
        }
        return true;
      }
      if (method === 'GET' && p === '/api/browser/stream') {
        const secFetch = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
        if (secFetch && secFetch !== 'same-origin' && secFetch !== 'same-site' && secFetch !== 'none') {
          sendJson(403, { error: 'Forbidden cross-origin stream request.' });
          return true;
        }
        const targetId = url.searchParams.get('targetId')?.trim() || undefined;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(': connected\n\n');
        let cleaned = false;
        const unsub = liveView.subscribe(targetId, (ev) => {
          if (cleaned || res.writableEnded) return;
          res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
        });
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          unsub();
        };
        req.once('close', cleanup);
        res.once('close', cleanup);
        return true;
      }
      return false;
    },
  };
}
