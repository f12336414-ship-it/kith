import { randomUUID } from 'node:crypto';
import type {
  BrowserEnsureOptions, BrowserLauncherPort, BrowserLiveAction, BrowserLiveEvent, BrowserLiveState,
  BrowserLiveViewPort, BrowserSessionCoordinatorPort, BrowserSessionPhase, BrowserSubscribeOptions, BrowserTabInfo,
} from '../../contracts/web-ports.js';
import { CdpSessionClient, decodeHtmlEntities, dispatchCdpAction, validateHttpUrl } from './cdp-session.js';

interface CdpListEntry {
  id: string;
  type: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}
export interface CdpLiveSessionContext {
  ownerId?: string;
  desiredUrl?: string;
  targetId?: string;
  onTargetBound?: (targetId: string) => void;
}

export class CdpLiveView implements BrowserLiveViewPort {
  private readonly coordinator?: BrowserSessionCoordinatorPort;
  private readonly session?: CdpLiveSessionContext;

  constructor(
    private readonly launcher: BrowserLauncherPort,
    options?: { coordinator?: BrowserSessionCoordinatorPort; session?: CdpLiveSessionContext }
  ) {
    this.coordinator = options?.coordinator;
    this.session = options?.session;
  }

  static forRequest(
    params: URLSearchParams,
    deps: {
      coordinator?: BrowserSessionCoordinatorPort;
      forScope: (scope: string) => BrowserLauncherPort;
      getLoginSession: (id: string) => CdpLiveSessionContext & { browser: BrowserLauncherPort };
    }
  ): CdpLiveView {
    if (!params.has('login')) {
      return new CdpLiveView(deps.forScope(params.get('scope') || 'main'), { coordinator: deps.coordinator });
    }
    const ctx = deps.getLoginSession(params.get('login')!);
    return new CdpLiveView(ctx.browser, { coordinator: deps.coordinator, session: ctx });
  }

  async getState(targetId?: string): Promise<BrowserLiveState> {
    return this.describe(await this.fetchTargets(), targetId, { desiredUrl: this.safeUrl(this.session?.desiredUrl) });
  }

  async open(url?: string): Promise<BrowserLiveState> {
    const safeUrl = url?.trim() ? validateHttpUrl(url) : undefined;
    const state = await this.ensureTarget({ desiredUrl: safeUrl });
    if (state.phase === 'failed') throw new Error(state.message || '内置浏览器启动失败');
    return state;
  }

  async ensureTarget(opts?: BrowserEnsureOptions): Promise<BrowserLiveState> {
    const wantedId = opts?.targetId?.trim() || this.session?.targetId;
    const rawUrl = opts?.desiredUrl?.trim() || this.session?.desiredUrl;
    const desiredUrl = rawUrl ? validateHttpUrl(rawUrl) : undefined;
    const targets = await this.fetchTargets();

    if (wantedId && targets.some((t) => t.id === wantedId)) {
      await fetch(`${this.launcher.cdpUrl}/json/activate/${encodeURIComponent(wantedId)}`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
      await this.launcher.hideWindow?.();
      this.session?.onTargetBound?.(wantedId);
      return this.describe(targets, wantedId, { desiredUrl });
    }
    if (desiredUrl) return this.launchUrlAndDescribe(desiredUrl);
    if (targets.length > 0) return this.describe(targets, targets[0].id);
    if (await this.launcher.isRunning()) {
      return this.describe([], undefined, { phase: 'offline', message: '浏览器已运行，但当前没有打开的标签页' });
    }
    return this.launchUrlAndDescribe('https://x.com/');
  }

  async dispatchAction(input: BrowserLiveAction): Promise<BrowserLiveState> {
    if(!await this.launcher.isRunning())throw Error('浏览器路由未核实，请安全关闭原浏览器并重新打开');
    if (input.action === 'new_tab') {
      const targetUrl = input.url?.trim() ? validateHttpUrl(input.url) : 'about:blank';
      const url = `${this.launcher.cdpUrl}/json/new?${encodeURIComponent(targetUrl)}`;
      let res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(3000) });
      if (res.status === 405) res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error('无法新建内置浏览器标签页');
      const created = await res.json() as CdpListEntry;
      if (!created?.id) throw new Error('内置浏览器未返回新标签');
      await this.launcher.hideWindow?.();
      return this.requireTarget(created.id);
    }

    const target = (await this.fetchTargets()).find((t) => t.id === input.targetId);
    if (!target?.webSocketDebuggerUrl) throw new Error('目标标签页已关闭或不可用，请重新选择。');
    if (input.action === 'switch_tab' || input.action === 'close_tab') {
      const command = input.action === 'switch_tab' ? 'activate' : 'close';
      const res = await fetch(`${this.launcher.cdpUrl}/json/${command}/${encodeURIComponent(target.id)}`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) throw new Error('目标标签页操作失败，请重新选择。');
      await this.launcher.hideWindow?.();
      return command === 'activate' ? this.requireTarget(target.id) : this.getState();
    }

    const cdp = await CdpSessionClient.connect(target.webSocketDebuggerUrl);
    try {
      await dispatchCdpAction(cdp, input);
    } finally {
      cdp.close();
    }
    return this.requireTarget(target.id);
  }

  subscribe(target: string | BrowserSubscribeOptions | undefined, onEvent: (ev: BrowserLiveEvent) => void): () => void {
    const opts = typeof target === 'string' ? { targetId: target } : (target ?? {});
    const desiredUrl = this.safeUrl(opts.desiredUrl || this.session?.desiredUrl);
    let closed = false, updating = false, ws: WebSocket | null = null;
    let streamTarget = opts.targetId?.trim() || this.session?.targetId;
    let lastTabsKey = '', nextId = 1, recoveryAttempts = 0;

    const lease = this.coordinator?.acquireHumanLease({
      ownerId: `stream:${randomUUID().slice(0, 8)}`,
      cdpUrl: this.launcher.cdpUrl,
      profileName: this.launcher.profileName,
      skipLock: true,
      targetId: streamTarget,
    });
    const bindTarget = (nextId?: string) => {
      if (streamTarget && streamTarget !== nextId) lease?.unpinTarget(streamTarget);
      streamTarget = nextId;
      if (!nextId) return;
      lease?.pinTarget(nextId);
      this.session?.onTargetBound?.(nextId);
    };
    const emitTabs = (state: BrowserLiveState) => {
      const key = JSON.stringify(state);
      if (key === lastTabsKey) return;
      lastTabsKey = key;
      onEvent({ event: 'tabs', data: state });
    };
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
        if (closed || socket !== ws) { socket.close(); return; }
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
          onEvent({ event: 'frame', data: {
            targetId: chosen.id, dataBase64,
            width: frame?.metadata?.deviceWidth || 1180, height: frame?.metadata?.deviceHeight || 820,
            at: new Date().toISOString(),
          } });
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
        const chosen = streamTarget ? targets.find((t) => t.id === streamTarget) : (!desiredUrl ? targets[0] : undefined);
        if (closed) return;
        if (chosen) {
          recoveryAttempts = 0;
          bindTarget(chosen.id);
          emitTabs(await this.describe(targets, chosen.id, { desiredUrl }));
          if (!ws || ws.readyState === WebSocket.CLOSED) connect(chosen);
          return;
        }
        closeSocket();
        if (desiredUrl && recoveryAttempts < 2) {
          recoveryAttempts += 1;
          emitTabs(await this.describe(targets, undefined, {
            desiredUrl, phase: 'recovering', message: '目标标签已关闭，正在自动重新打开...',
          }));
          const recovered = await this.ensureTarget({ desiredUrl });
          if (closed) return;
          if (recovered.phase === 'attached' && recovered.activeTargetId) {
            bindTarget(recovered.activeTargetId);
            emitTabs(recovered);
            const recTarget = (await this.fetchTargets()).find((t) => t.id === recovered.activeTargetId);
            if (!closed && recTarget) connect(recTarget);
          } else {
            emitTabs({ ...recovered, phase: 'failed', activeTargetId: null, message: recovered.message || '自动恢复目标标签失败，请点击「启动/重连」' });
          }
          return;
        }
        if (!desiredUrl && targets.length > 0) {
          bindTarget(targets[0].id);
          emitTabs(await this.describe(targets, targets[0].id));
          connect(targets[0]);
          return;
        }
        emitTabs(await this.describe(targets, undefined, { desiredUrl, phase: targets.length > 0 ? 'failed' : undefined }));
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
      lease?.release();
    };
  }

  private async launchUrlAndDescribe(safeUrl: string): Promise<BrowserLiveState> {
    const launched = await this.launcher.openUrl(safeUrl);
    const targets = await this.fetchTargets();
    if (!launched.launched || !launched.targetId) {
      return this.describe(targets, undefined, { desiredUrl: safeUrl, phase: 'failed', message: launched.message });
    }
    this.session?.onTargetBound?.(launched.targetId);
    return this.describe(targets, launched.targetId, { desiredUrl: safeUrl });
  }

  private safeUrl(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    try { return validateHttpUrl(trimmed); } catch { return undefined; }
  }

  private async describe(
    targets: CdpListEntry[],
    preferredTargetId?: string,
    meta?: { desiredUrl?: string; phase?: BrowserSessionPhase; message?: string }
  ): Promise<BrowserLiveState> {
    const chosen = preferredTargetId ? targets.find((t) => t.id === preferredTargetId) : targets[0];
    const activeTargetId = meta?.phase === 'recovering' || meta?.phase === 'failed' ? null : (chosen?.id ?? null);
    const running = targets.length > 0 || await this.launcher.isRunning();
    const phase: BrowserSessionPhase = meta?.phase ?? (activeTargetId ? 'attached' : 'offline');
    return {
      running,
      mode: this.launcher.mode ?? 'headless',
      phase,
      tabs: targets.map((t): BrowserTabInfo => ({
        id: t.id,
        title: decodeHtmlEntities(t.title || t.url || '新标签页').slice(0, 80),
        url: t.url || 'about:blank',
        active: t.id === activeTargetId,
      })),
      activeTargetId,
      ...(meta?.desiredUrl ? { desiredUrl: meta.desiredUrl } : {}),
      ...(meta?.message ? { message: meta.message } : {}),
    };
  }

  private async requireTarget(targetId: string): Promise<BrowserLiveState> {
    const state = await this.getState(targetId);
    if (state.activeTargetId !== targetId) throw new Error('目标标签页已关闭或不可用，请重新选择。');
    return state;
  }

  private async fetchTargets(): Promise<CdpListEntry[]> {
    try {
      if(!await this.launcher.isRunning())return [];
      const res = await fetch(`${this.launcher.cdpUrl}/json/list`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return [];
      const list = (await res.json()) as CdpListEntry[];
      return list.filter((t) => t.type === 'page' && Boolean(t.webSocketDebuggerUrl) && !(t.url || '').startsWith('devtools://'));
    } catch {
      return [];
    }
  }
}
