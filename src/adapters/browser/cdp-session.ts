import type { BrowserLiveAction } from '../../contracts/web-ports.js';

const KEY_DEFS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Tab: { code: 'Tab', vk: 9 },
  Backspace: { code: 'Backspace', vk: 8 },
  Delete: { code: 'Delete', vk: 46 },
  Escape: { code: 'Escape', vk: 27 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
  Home: { code: 'Home', vk: 36 },
  End: { code: 'End', vk: 35 },
  PageUp: { code: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', vk: 34 },
  ' ': { code: 'Space', vk: 32, text: ' ' },
};

const NAMED_ENTITIES: Record<string, string> = {
  quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ',
};

export function decodeHtmlEntities(text: string): string {
  if (!text || !text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (raw, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      const n = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : raw;
    }
    if (code.startsWith('#')) {
      const n = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : raw;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? raw;
  });
}

function clampCoord(val: number): number {
  if (!Number.isFinite(val)) throw new Error('Invalid mouse coordinate.');
  return Math.max(0, Math.min(4000, Math.round(val)));
}

export function validateHttpUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

function resolveKeySpec(rawKey: string): { key: string; code: string; vk: number; text?: string } {
  const key = rawKey.trim();
  if (!key || key.length > 24) throw new Error('Invalid key.');
  const preset = KEY_DEFS[key];
  if (preset) return { key: key === ' ' ? ' ' : key, ...preset };
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(key) ? `Digit${key}` : key;
    return { key, code, vk: upper.charCodeAt(0), text: key };
  }
  return { key, code: key, vk: 0 };
}

export class CdpSessionClient {
  private ws: WebSocket;
  private nextId = 1;
  private readonly listeners=new Map<string,Set<(params:Record<string,unknown>)=>void>>();
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  static connect(wsUrl: string): Promise<CdpSessionClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const client = new CdpSessionClient(ws);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP WebSocket connection timed out.'));
      }, 4000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(client);
      }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket error.'));
      }, { once: true });
      ws.addEventListener('message', (ev) => client.onMessage(ev.data));
      ws.addEventListener('close', () => client.rejectAll('CDP WebSocket closed.'));
    });
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 4000,sessionId?:string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('CDP WebSocket not open.'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params,...(sessionId?{sessionId}:{}) }));
    });
  }

  onEvent(method:string,fn:(params:Record<string,unknown>)=>void,sessionId?:string){
    const key=(sessionId??'')+':'+method,listeners=this.listeners.get(key)??new Set();
    listeners.add(fn);this.listeners.set(key,listeners);
    return ()=>listeners.delete(fn);
  }

  session(sessionId:string):Pick<CdpSessionClient,'send'|'onEvent'>{
    if(!sessionId)throw Error('Missing attached CDP session');
    return {send:(method,params,timeout)=>this.send(method,params,timeout,sessionId),onEvent:(method,fn)=>this.onEvent(method,fn,sessionId)};
  }

  close(): void {
    try { this.ws.close(); } catch {}
  }

  private onMessage(raw: unknown): void {
    try {
      const msg = JSON.parse(String(raw)) as { id?: number; result?: unknown; error?: { message?: string };method?:string;params?:Record<string,unknown>;sessionId?:string };
      if (typeof msg.id === 'number') {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP command failed'));
        else waiter.resolve(msg.result);
      }else if(msg.method)for(const fn of this.listeners.get((msg.sessionId??'')+':'+msg.method)??[])fn(msg.params??{});
    } catch {}
  }

  private rejectAll(message: string): void {
    for (const waiter of this.pending.values()) waiter.reject(new Error(message));
    this.pending.clear();
  }
}

export async function dispatchCdpAction(cdp: CdpSessionClient, input: BrowserLiveAction): Promise<void> {
  if (input.action === 'click') {
    const x = clampCoord(input.x), y = clampCoord(input.y), button = input.button ?? 'left', clickCount = input.clickCount ?? 1;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount, buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount, buttons: 0 });
    return;
  }
  if (input.action === 'mouse_down' || input.action === 'mouse_up' || input.action === 'mouse_move') {
    const x = clampCoord(input.x), y = clampCoord(input.y);
    const type = input.action === 'mouse_down' ? 'mousePressed' : input.action === 'mouse_up' ? 'mouseReleased' : 'mouseMoved';
    const button = input.action === 'mouse_move' ? 'none' : (input.button ?? 'left');
    const buttons = input.action === 'mouse_move' ? (input.buttons ?? 0) : input.action === 'mouse_down' ? 1 : 0;
    await cdp.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount: 1 });
    return;
  }
  if (input.action === 'wheel') {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: clampCoord(input.x), y: clampCoord(input.y), deltaX: Math.round(input.deltaX ?? 0), deltaY: Math.round(input.deltaY) });
    return;
  }
  if (input.action === 'text') { await cdp.send('Input.insertText', { text: input.text.slice(0, 4000) }); return; }
  if (input.action === 'key') {
    const k = resolveKeySpec(input.key);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
    if (k.text) await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: k.key, text: k.text, unmodifiedText: k.text });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
    return;
  }
  if (input.action === 'navigate') { await cdp.send('Page.navigate', { url: validateHttpUrl(input.url) }); return; }
  if (input.action === 'reload') { await cdp.send('Page.reload', { ignoreCache: false }); return; }
  if (input.action === 'back' || input.action === 'forward') {
    const hist = (await cdp.send('Page.getNavigationHistory')) as { currentIndex?: number; entries?: Array<{ id: number }> };
    const idx = (hist?.currentIndex ?? 0) + (input.action === 'back' ? -1 : 1);
    const entry = hist?.entries?.[idx];
    if (entry) await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
  }
}
