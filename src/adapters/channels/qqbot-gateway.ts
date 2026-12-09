import { QQ_INTENT_GROUP_AND_C2C, QqBotClient } from './qqbot-client.js';

export interface QqSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}

export interface QqGatewayHooks {
  client: QqBotClient;
  shouldRun: () => boolean;
  webSocketFactory?: (url: string) => QqSocketLike;
  reconnectBaseMs?: number;
  onDispatch: (eventType: string, d: Record<string, unknown>, eventId?: string) => void;
  onConnectedChange: (connected: boolean) => void;
  onError: (message: string | undefined) => void;
}

export class QqGatewayClient {
  private socket: QqSocketLike | null = null;
  private connectEpoch = 0;
  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private backoffMs: number;

  constructor(private readonly hooks: QqGatewayHooks) {
    this.backoffMs = Math.max(50, hooks.reconnectBaseMs ?? 1000);
  }

  async connect(): Promise<void> {
    const epoch = ++this.connectEpoch;
    try {
      const token = await this.hooks.client.getAccessToken();
      const url = await this.hooks.client.getGatewayUrl();
      if (!this.hooks.shouldRun() || epoch !== this.connectEpoch) return;

      const factory = this.hooks.webSocketFactory ?? ((u: string) => new WebSocket(u) as unknown as QqSocketLike);
      const sock = factory(url);
      this.socket = sock;
      sock.onopen = () => {
        this.hooks.onError(undefined);
      };
      sock.onmessage = (ev) => this.handleMessage(epoch, sock, token, String(ev.data ?? ''));
      sock.onerror = () => {
        if (epoch === this.connectEpoch) this.hooks.onError('QQBot WebSocket 连接异常');
      };
      sock.onclose = (ev) => {
        if (epoch !== this.connectEpoch) return;
        this.clearHeartbeat();
        this.hooks.onConnectedChange(false);
        this.socket = null;
        if (ev.code === 4004 || ev.code === 4014) {
          this.sessionId = null;
          this.lastSeq = null;
          this.hooks.onError(`QQBot 网关鉴权被拒绝 (${ev.code})，请检查 AppID/Secret 与权限。`);
          this.scheduleReconnect(30_000);
          return;
        }
        this.scheduleReconnect(this.backoffMs);
        this.backoffMs = Math.min(30_000, this.backoffMs * 2);
      };
    } catch (err) {
      if (!this.hooks.shouldRun() || epoch !== this.connectEpoch) return;
      this.hooks.onConnectedChange(false);
      this.hooks.onError(err instanceof Error ? err.message : String(err));
      this.scheduleReconnect(this.backoffMs);
      this.backoffMs = Math.min(30_000, this.backoffMs * 2);
    }
  }

  stop(resetSession = false): void {
    this.connectEpoch += 1;
    this.clearTimers();
    this.hooks.onConnectedChange(false);
    if (resetSession) {
      this.sessionId = null;
      this.lastSeq = null;
      this.backoffMs = Math.max(50, this.hooks.reconnectBaseMs ?? 1000);
    }
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      sock.onclose = null;
      sock.onmessage = null;
      sock.onerror = null;
      try {
        sock.close(1000, 'shutdown');
      } catch {}
    }
  }

  private handleMessage(epoch: number, sock: QqSocketLike, token: string, raw: string): void {
    if (epoch !== this.connectEpoch) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof frame.s === 'number') this.lastSeq = frame.s;
    const op = frame.op;
    const d = (frame.d ?? {}) as Record<string, unknown>;

    if (op === 10) {
      this.startHeartbeat(sock, Math.max(5_000, Number(d.heartbeat_interval) || 30_000));
      const authToken = `QQBot ${token}`;
      const payload =
        this.sessionId && this.lastSeq !== null
          ? { op: 6, d: { token: authToken, session_id: this.sessionId, seq: this.lastSeq } }
          : {
              op: 2,
              d: {
                token: authToken,
                intents: QQ_INTENT_GROUP_AND_C2C,
                shard: [0, 1],
                properties: { os: process.platform, browser: 'kith', device: 'kith' },
              },
            };
      sock.send(JSON.stringify(payload));
      return;
    }

    if (op === 1) {
      try { sock.send(JSON.stringify({ op: 1, d: this.lastSeq })); } catch {}
      return;
    }
    if (op === 7) {
      try { sock.close(4000, 'reconnect'); } catch {}
      return;
    }
    if (op === 9) {
      this.sessionId = null;
      this.lastSeq = null;
      try { sock.close(4000, 'invalid_session'); } catch {}
      return;
    }
    if (op === 0) {
      const t = typeof frame.t === 'string' ? frame.t : '';
      if (t === 'READY') {
        if (typeof d.session_id === 'string') this.sessionId = d.session_id;
        this.hooks.onConnectedChange(true);
        this.backoffMs = Math.max(50, this.hooks.reconnectBaseMs ?? 1000);
        this.hooks.onError(undefined);
        return;
      }
      if (t === 'RESUMED') {
        this.hooks.onConnectedChange(true);
        this.backoffMs = Math.max(50, this.hooks.reconnectBaseMs ?? 1000);
        this.hooks.onError(undefined);
        return;
      }
      const id = typeof frame.id === 'string' ? frame.id : undefined;
      this.hooks.onDispatch(t, d, id);
    }
  }

  private startHeartbeat(sock: QqSocketLike, intervalMs: number): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      try { sock.send(JSON.stringify({ op: 1, d: this.lastSeq })); } catch {}
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private scheduleReconnect(delayMs: number): void {
    if (!this.hooks.shouldRun()) return;
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.hooks.shouldRun()) void this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    this.clearReconnect();
  }
}
