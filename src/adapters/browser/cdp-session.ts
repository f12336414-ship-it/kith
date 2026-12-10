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

export function clampCoord(val: number): number {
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

export function resolveKeySpec(rawKey: string): { key: string; code: string; vk: number; text?: string } {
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

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('CDP WebSocket not open.'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 4000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try { this.ws.close(); } catch {}
  }

  private onMessage(raw: unknown): void {
    try {
      const msg = JSON.parse(String(raw)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === 'number') {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error.message || 'CDP command failed'));
        else waiter.resolve(msg.result);
      }
    } catch {}
  }

  private rejectAll(message: string): void {
    for (const waiter of this.pending.values()) waiter.reject(new Error(message));
    this.pending.clear();
  }
}
