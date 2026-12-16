import { z } from 'zod';
import type { BrowserLiveAction, BrowserLiveViewPort } from '../../contracts/web-ports.js';
import type { WebRouteModule } from './web-http.js';

const targetIdField = z.string().min(1).max(120);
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

export function createBrowserRoutes(view: BrowserLiveViewPort | ((params: URLSearchParams) => BrowserLiveViewPort)): WebRouteModule {
  return {
    name: 'browser-live-view',
    async handle({ method, url, openEventStream, readJson, sendJson }) {
      const p = url.pathname;
      if (!p.startsWith('/api/browser/')) return false;
      const liveView = typeof view === 'function' ? view(url.searchParams) : view;
      if (method === 'GET' && p === '/api/browser/state') {
        const targetId = url.searchParams.get('targetId')?.trim() || undefined;
        sendJson(200, { state: await liveView.getState(targetId) });
        return true;
      }
      if (method === 'POST' && p === '/api/browser/open') {
        const body = await readJson();
        const rawUrl = typeof body.url === 'string' ? body.url.trim() : undefined;
        const targetId = typeof body.targetId === 'string' ? body.targetId.trim() : undefined;
        try {
          const state = await liveView.ensureTarget({ targetId, desiredUrl: rawUrl });
          sendJson(state.phase === 'failed' ? 400 : 200, state.phase === 'failed' ? { error: state.message || '启动浏览器失败', state } : { state });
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
        const targetId = url.searchParams.get('targetId')?.trim() || undefined;
        const desiredUrl = url.searchParams.get('desiredUrl')?.trim() || undefined;
        openEventStream((write) => liveView.subscribe({ targetId, desiredUrl }, (ev) => write(ev.event, ev.data)));
        return true;
      }
      return false;
    },
  };
}
