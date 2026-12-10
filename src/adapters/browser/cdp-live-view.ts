import type {
  BrowserLauncherPort,
  BrowserLiveAction,
  BrowserLiveEvent,
  BrowserLiveState,
  BrowserLiveViewPort,
  BrowserTabInfo,
} from '../../contracts/web-ports.js';
import { CdpSessionClient, clampCoord, resolveKeySpec, validateHttpUrl } from './cdp-session.js';

interface CdpListEntry {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export class CdpLiveView implements BrowserLiveViewPort {
  private activeTargetId: string | null = null;

  constructor(private readonly launcher: BrowserLauncherPort) {}

  async getState(preferredTargetId?: string): Promise<BrowserLiveState> {
    const targets = await this.fetchTargets();
    const running = targets.length > 0 || (await this.launcher.isRunning());
    const preferred = preferredTargetId || this.activeTargetId;
    const chosen = targets.find((t) => t.id === preferred) ?? targets[0] ?? null;
    this.activeTargetId = chosen?.id ?? null;
    const tabs: BrowserTabInfo[] = targets.map((t) => ({
      id: t.id,
      title: (t.title || t.url || '新标签页').slice(0, 80),
      url: t.url || 'about:blank',
      active: t.id === this.activeTargetId,
    }));
    return { running, mode: this.launcher.mode ?? 'headless', tabs, activeTargetId: this.activeTargetId };
  }

  async open(url?: string): Promise<BrowserLiveState> {
    const safeUrl = url?.trim() ? validateHttpUrl(url) : 'about:blank';
    if (safeUrl === 'about:blank' && (await this.launcher.isRunning())) return this.getState();
    await this.launcher.openUrl(safeUrl === 'about:blank' ? 'https://x.com/' : safeUrl);
    return this.getState();
  }

  async dispatchAction(input: BrowserLiveAction): Promise<BrowserLiveState> {
    if (input.action === 'switch_tab') {
      await fetch(`${this.launcher.cdpUrl}/json/activate/${encodeURIComponent(input.targetId)}`, { signal: AbortSignal.timeout(2000) });
      this.activeTargetId = input.targetId;
      return this.getState(input.targetId);
    }
    if (input.action === 'new_tab') {
      const targetUrl = input.url?.trim() ? validateHttpUrl(input.url) : 'about:blank';
      const putRes = await fetch(`${this.launcher.cdpUrl}/json/new?${encodeURIComponent(targetUrl)}`, { method: 'PUT', signal: AbortSignal.timeout(3000) });
      const created = putRes.status === 405
        ? ((await (await fetch(`${this.launcher.cdpUrl}/json/new?${encodeURIComponent(targetUrl)}`, { signal: AbortSignal.timeout(3000) })).json()) as CdpListEntry)
        : ((await putRes.json()) as CdpListEntry);
      if (created?.id) this.activeTargetId = created.id;
      return this.getState(created?.id);
    }
    if (input.action === 'close_tab') {
      await fetch(`${this.launcher.cdpUrl}/json/close/${encodeURIComponent(input.targetId)}`, { signal: AbortSignal.timeout(2000) });
      if (this.activeTargetId === input.targetId) this.activeTargetId = null;
      return this.getState();
    }

    const targets = await this.fetchTargets();
    const target = targets.find((t) => t.id === (input.targetId || this.activeTargetId)) ?? targets[0];
    if (!target?.webSocketDebuggerUrl) throw new Error('内置浏览器未启动或暂无可用标签页。');
    this.activeTargetId = target.id;
    const cdp = await CdpSessionClient.connect(target.webSocketDebuggerUrl);
    try {
      await this.runCdpAction(cdp, input);
    } finally {
      cdp.close();
    }
    return this.getState(target.id);
  }

  subscribe(targetId: string | undefined, onEvent: (ev: BrowserLiveEvent) => void): () => void {
    let closed = false;
    let ws: WebSocket | null = null;
    let lastTabsKey = '';
    let nextId = 1;
    let connectedTargetId = '';

    const emitTabs = async () => {
      if (closed) return null;
      const state = await this.getState(targetId || connectedTargetId || undefined);
      const key = JSON.stringify(state);
      if (key !== lastTabsKey) {
        lastTabsKey = key;
        onEvent({ event: 'tabs', data: state });
      }
      return state;
    };

    const connectTarget = async () => {
      if (closed) return;
      await emitTabs();
      const targets = await this.fetchTargets();
      const chosen = targets.find((t) => t.id === (targetId || this.activeTargetId)) ?? targets[0];
      if (!chosen?.webSocketDebuggerUrl || closed) return;
      connectedTargetId = chosen.id;
      const sock = new WebSocket(chosen.webSocketDebuggerUrl);
      ws = sock;
      const sendCmd = (method: string, params: Record<string, unknown> = {}) => {
        if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ id: nextId++, method, params }));
      };
      sock.addEventListener('open', () => {
        if (closed) { sock.close(); return; }
        sendCmd('Page.enable');
        sendCmd('Page.captureScreenshot', { format: 'jpeg', quality: 80 });
        sendCmd('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1180, maxHeight: 820, everyNthFrame: 1 });
      });
      sock.addEventListener('message', (ev) => {
        if (closed) return;
        try {
          const msg = JSON.parse(String(ev.data)) as { method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
          if (msg.method === 'Page.screencastFrame' && msg.params) {
            sendCmd('Page.screencastFrameAck', { sessionId: msg.params.sessionId });
            const meta = msg.params.metadata as { deviceWidth?: number; deviceHeight?: number } | undefined;
            onEvent({
              event: 'frame',
              data: {
                targetId: chosen.id,
                dataBase64: String(msg.params.data || ''),
                width: Number(meta?.deviceWidth || 1180),
                height: Number(meta?.deviceHeight || 820),
                at: new Date().toISOString(),
              },
            });
          } else if (typeof msg.result?.data === 'string') {
            onEvent({ event: 'frame', data: { targetId: chosen.id, dataBase64: msg.result.data, width: 1180, height: 820, at: new Date().toISOString() } });
          }
        } catch {}
      });
      sock.addEventListener('error', () => {
        if (!closed) onEvent({ event: 'error', data: { message: '实时浏览器画面连接中断' } });
      });
    };

    void connectTarget().catch((err) => {
      if (!closed) onEvent({ event: 'error', data: { message: err instanceof Error ? err.message : String(err) } });
    });

    const timer = setInterval(() => {
      void emitTabs().then((st) => {
        if (!closed && st?.running && (!ws || ws.readyState === WebSocket.CLOSED)) void connectTarget();
      }).catch(() => undefined);
    }, 2500);
    timer.unref();

    return () => {
      closed = true;
      clearInterval(timer);
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ id: nextId++, method: 'Page.stopScreencast', params: {} })); } catch {}
        }
        try { ws.close(); } catch {}
        ws = null;
      }
    };
  }

  private async runCdpAction(cdp: CdpSessionClient, input: BrowserLiveAction): Promise<void> {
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
    if (input.action === 'text') {
      await cdp.send('Input.insertText', { text: input.text.slice(0, 4000) });
      return;
    }
    if (input.action === 'key') {
      const k = resolveKeySpec(input.key);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
      if (k.text) await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: k.key, text: k.text, unmodifiedText: k.text });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
      return;
    }
    if (input.action === 'navigate') {
      await cdp.send('Page.navigate', { url: validateHttpUrl(input.url) });
      return;
    }
    if (input.action === 'reload') {
      await cdp.send('Page.reload', { ignoreCache: false });
      return;
    }
    if (input.action === 'back' || input.action === 'forward') {
      const hist = (await cdp.send('Page.getNavigationHistory')) as { currentIndex?: number; entries?: Array<{ id: number }> };
      const idx = (hist?.currentIndex ?? 0) + (input.action === 'back' ? -1 : 1);
      const entry = hist?.entries?.[idx];
      if (entry) await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    }
  }

  private async fetchTargets(): Promise<CdpListEntry[]> {
    try {
      const res = await fetch(`${this.launcher.cdpUrl}/json/list`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return [];
      const list = (await res.json()) as CdpListEntry[];
      return list.filter((t) => t.type === 'page' && Boolean(t.webSocketDebuggerUrl) && !(t.url || '').startsWith('devtools://'));
    } catch {
      return [];
    }
  }
}
