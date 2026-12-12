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
  constructor(private readonly launcher: BrowserLauncherPort) {}

  async getState(targetId?: string): Promise<BrowserLiveState> {
    return this.describe(await this.fetchTargets(), targetId);
  }

  async open(url?: string): Promise<BrowserLiveState> {
    if (!url?.trim() && await this.launcher.isRunning()) return this.getState();
    const launched = await this.launcher.openUrl(url?.trim() ? validateHttpUrl(url) : 'https://x.com/');
    if (!launched.launched || !launched.targetId) throw new Error(launched.message);
    return this.requireTarget(launched.targetId);
  }

  async dispatchAction(input: BrowserLiveAction): Promise<BrowserLiveState> {
    if (input.action === 'new_tab') {
      const targetUrl = input.url?.trim() ? validateHttpUrl(input.url) : 'about:blank';
      const url = `${this.launcher.cdpUrl}/json/new?${encodeURIComponent(targetUrl)}`;
      let res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(3000) });
      if (res.status === 405) res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error('无法新建内置浏览器标签页');
      const created = await res.json() as CdpListEntry;
      if (!created?.id) throw new Error('内置浏览器未返回新标签');
      return this.requireTarget(created.id);
    }

    const target = (await this.fetchTargets()).find((t) => t.id === input.targetId);
    if (!target?.webSocketDebuggerUrl) throw new Error('目标标签页已关闭或不可用，请重新选择。');
    if (input.action === 'switch_tab' || input.action === 'close_tab') {
      const command = input.action === 'switch_tab' ? 'activate' : 'close';
      const res = await fetch(`${this.launcher.cdpUrl}/json/${command}/${encodeURIComponent(target.id)}`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) throw new Error('目标标签页操作失败，请重新选择。');
      return command === 'activate' ? this.requireTarget(target.id) : this.getState();
    }

    const cdp = await CdpSessionClient.connect(target.webSocketDebuggerUrl);
    try {
      await this.runCdpAction(cdp, input);
    } finally {
      cdp.close();
    }
    return this.requireTarget(target.id);
  }

  subscribe(targetId: string | undefined, onEvent: (ev: BrowserLiveEvent) => void): () => void {
    let closed = false;
    let updating = false;
    let ws: WebSocket | null = null;
    let streamTarget = targetId;
    let lastTabsKey = '';
    let nextId = 1;

    const closeSocket = () => {
      const socket = ws;
      ws = null;
      if (!socket) return;
      if (socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ id: nextId++, method: 'Page.stopScreencast' })); } catch {}
      }
      try { socket.close(); } catch {}
    };

    const connect = (chosen: CdpListEntry) => {
      const socket = new WebSocket(chosen.webSocketDebuggerUrl!);
      ws = socket;
      const send = (method: string, params: Record<string, unknown> = {}) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: nextId++, method, params }));
      };
      socket.addEventListener('open', () => {
        if (closed || socket !== ws) {
          socket.close();
          return;
        }
        send('Page.enable');
        send('Page.captureScreenshot', { format: 'jpeg', quality: 80 });
        send('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 1180, maxHeight: 820, everyNthFrame: 1 });
      });
      socket.addEventListener('message', (ev) => {
        if (closed || socket !== ws) return;
        try {
          const msg = JSON.parse(String(ev.data)) as {
            method?: string;
            params?: { sessionId?: number; data?: string; metadata?: { deviceWidth?: number; deviceHeight?: number } };
            result?: { data?: string };
          };
          const frame = msg.method === 'Page.screencastFrame' ? msg.params : undefined;
          if (frame) send('Page.screencastFrameAck', { sessionId: frame.sessionId });
          const dataBase64 = frame?.data ?? msg.result?.data;
          if (!dataBase64) return;
          onEvent({
            event: 'frame',
            data: {
              targetId: chosen.id, dataBase64,
              width: frame?.metadata?.deviceWidth || 1180,
              height: frame?.metadata?.deviceHeight || 820,
              at: new Date().toISOString(),
            },
          });
        } catch {}
      });
      socket.addEventListener('error', () => {
        if (!closed && socket === ws) onEvent({ event: 'error', data: { message: '实时浏览器画面连接中断' } });
      });
    };

    const update = async () => {
      if (closed || updating) return;
      updating = true;
      try {
        const targets = await this.fetchTargets();
        const state = await this.describe(targets, streamTarget);
        if (closed) return;
        const key = JSON.stringify(state);
        if (key !== lastTabsKey) onEvent({ event: 'tabs', data: state });
        lastTabsKey = key;
        const target = targets.find((t) => t.id === state.activeTargetId);
        if (!target) closeSocket();
        else if (!ws || ws.readyState === WebSocket.CLOSED) {
          streamTarget = target.id;
          connect(target);
        }
      } catch (err) {
        if (!closed) onEvent({ event: 'error', data: { message: err instanceof Error ? err.message : String(err) } });
      } finally {
        updating = false;
      }
    };

    void update();
    const timer = setInterval(() => void update(), 2500);
    timer.unref();
    return () => {
      closed = true;
      clearInterval(timer);
      closeSocket();
    };
  }

  private async describe(targets: CdpListEntry[], preferredTargetId?: string): Promise<BrowserLiveState> {
    const chosen = preferredTargetId ? targets.find((t) => t.id === preferredTargetId) : targets[0];
    const activeTargetId = chosen?.id ?? null;
    return {
      running: targets.length > 0 || await this.launcher.isRunning(),
      mode: this.launcher.mode ?? 'headless',
      tabs: targets.map((t): BrowserTabInfo => ({
        id: t.id, title: (t.title || t.url || '新标签页').slice(0, 80),
        url: t.url || 'about:blank', active: t.id === activeTargetId,
      })),
      activeTargetId,
    };
  }

  private async requireTarget(targetId: string): Promise<BrowserLiveState> {
    const state = await this.getState(targetId);
    if (state.activeTargetId !== targetId) throw new Error('目标标签页已关闭或不可用，请重新选择。');
    return state;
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
