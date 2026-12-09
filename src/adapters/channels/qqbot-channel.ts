import type { ChannelPort, NotifierPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type { ConnectionTestResult, QqBotConfig, QqBotStatus } from '../../contracts/settings-types.js';
import { QqBotClient, type QqTarget, signQqWebhookChallenge, splitQqText, verifyQqWebhookSignature } from './qqbot-client.js';
import { QqGatewayClient, type QqSocketLike } from './qqbot-gateway.js';
import type { QqQrBindManager } from './qqbot-qr.js';

export type { QqSocketLike };

export interface QqBotChannelDeps {
  settings: SettingsPort;
  secrets: SecretsPort;
  sendMessage: (text: string) => Promise<{ messageId: string; reply: string }>;
  stopActive: () => Promise<{ stopped: boolean }>;
  tokenUrl?: string;
  apiBaseOverride?: string;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => QqSocketLike;
  reconnectBaseMs?: number;
}

const FALLBACK_QQ_CONFIG: QqBotConfig = {
  enabled: false,
  mode: 'websocket',
  appId: '',
  appSecretName: 'QQBOT_APP_SECRET',
  sandbox: false,
  allowedOpenIds: [],
  allowGroupAt: false,
  notifyEnabled: true,
};

const PASSIVE_WINDOW_MS = 55 * 60_000;

export class QqBotChannel implements ChannelPort, NotifierPort {
  readonly webhookPath = '/api/channels/qqbot/webhook';
  private readonly client: QqBotClient;
  private readonly gateway: QqGatewayClient;
  private readonly seenEvents = new Set<string>();
  private readonly pairingCooldown = new Map<string, number>();
  private running = false;
  private connected = false;
  private lastError?: string;
  private lastEventAt?: string;
  private lastBlockedOpenId?: string;
  private lastBlockedAt?: string;
  private lastTarget?: { kind: 'c2c' | 'group'; id: string; msgId: string; receivedAt: number; seq: number };
  private autoPairUntilMs = 0;
  private replyQueue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: QqBotChannelDeps) {
    this.client = new QqBotClient({
      getConfig: () => this.getConfig(),
      getSecret: () => this.getSecret(),
      tokenUrl: deps.tokenUrl,
      apiBaseOverride: deps.apiBaseOverride,
      fetchImpl: deps.fetchImpl,
    });
    this.gateway = new QqGatewayClient({
      client: this.client,
      shouldRun: () => {
        const cfg = this.getConfig();
        return this.running && cfg.enabled && cfg.mode === 'websocket';
      },
      webSocketFactory: deps.webSocketFactory,
      reconnectBaseMs: deps.reconnectBaseMs,
      onDispatch: (t, d, id) => void this.handleDispatch(t, d, id),
      onConnectedChange: (v) => { this.connected = v; },
      onError: (msg) => { this.lastError = msg; },
    });
  }

  private getConfig(): QqBotConfig {
    return this.deps.settings.get().im.qqBot ?? FALLBACK_QQ_CONFIG;
  }

  private getSecret(): string {
    const key = this.getConfig().appSecretName || 'QQBOT_APP_SECRET';
    return this.deps.secrets.get(key)?.trim() ?? '';
  }

  getStatus(): QqBotStatus {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled,
      configured: Boolean(cfg.appId.trim() && this.getSecret()),
      mode: cfg.mode,
      sandbox: cfg.sandbox,
      connected: this.connected,
      webhookPath: this.webhookPath,
      lastError: this.lastError,
      lastEventAt: this.lastEventAt,
      lastBlockedOpenId: this.lastBlockedOpenId,
      lastBlockedAt: this.lastBlockedAt,
    };
  }

  testConnection(): Promise<ConnectionTestResult> {
    return this.client.testConnection();
  }

  armOwnerAutoPair(ttlMs = 10 * 60_000): void {
    this.autoPairUntilMs = Date.now() + ttlMs;
  }

  async disconnect(): Promise<{ disconnected: boolean }> {
    this.autoPairUntilMs = 0;
    const cur = this.deps.settings.get();
    const prev = cur.im.qqBot ?? FALLBACK_QQ_CONFIG;
    this.deps.secrets.remove(prev.appSecretName || 'QQBOT_APP_SECRET');
    this.deps.settings.update({ im: { ...cur.im, qqBot: { ...prev, enabled: false, appId: '', allowedOpenIds: [] } } });
    await this.reload();
    return { disconnected: true };
  }

  getWebHandlers(qr: QqQrBindManager) {
    return {
      getQqBotStatus: () => this.getStatus(),
      testQqBot: () => this.testConnection(),
      handleQqWebhook: (raw: string, headers: { signature?: string; timestamp?: string }) => this.handleWebhook(raw, headers),
      startQqQrBind: () => qr.start(),
      getQqQrBind: () => qr.get(),
      cancelQqQrBind: () => qr.cancel(),
      disconnectQqBot: () => this.disconnect(),
    };
  }

  async start(): Promise<void> {
    this.running = true;
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.appId.trim() || !this.getSecret() || cfg.mode !== 'websocket') return;
    void this.gateway.connect();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.gateway.stop(false);
  }

  async reload(): Promise<void> {
    this.client.invalidateToken();
    this.lastError = undefined;
    this.running = false;
    this.gateway.stop(true);
    await this.start();
  }

  async handleWebhook(
    rawBody: string,
    headers: { signature?: string; timestamp?: string }
  ): Promise<{ statusCode: number; body: unknown }> {
    const cfg = this.getConfig();
    const secret = this.getSecret();
    if (!cfg.enabled || cfg.mode !== 'webhook' || !secret) {
      return { statusCode: 404, body: { error: 'QQBot webhook is not enabled' } };
    }
    if (!verifyQqWebhookSignature(secret, headers.timestamp ?? '', rawBody, headers.signature ?? '')) {
      return { statusCode: 401, body: { error: 'Invalid signature' } };
    }

    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return { statusCode: 400, body: { error: 'Invalid JSON payload' } };
    }

    if (frame.op === 13) {
      const d = (frame.d ?? {}) as Record<string, unknown>;
      const plainToken = typeof d.plain_token === 'string' ? d.plain_token : '';
      const eventTs = typeof d.event_ts === 'string' ? d.event_ts : '';
      if (!plainToken || !eventTs) return { statusCode: 400, body: { error: 'Missing challenge fields' } };
      return { statusCode: 200, body: { plain_token: plainToken, signature: signQqWebhookChallenge(secret, eventTs, plainToken) } };
    }

    if (frame.op === 0) {
      const t = typeof frame.t === 'string' ? frame.t : '';
      const id = typeof frame.id === 'string' ? frame.id : undefined;
      void this.handleDispatch(t, (frame.d ?? {}) as Record<string, unknown>, id);
    }
    return { statusCode: 200, body: { op: 12, d: 0 } };
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.notifyEnabled || !cfg.appId.trim() || !this.getSecret()) return;
    const prefix = urgency === 'urgent' ? '[Kith 紧急] ' : '[Kith] ';
    const text = `${prefix}${title}\n${body}`.trim().slice(0, 1500);
    try {
      const t = this.lastTarget;
      if (t && Date.now() - t.receivedAt < PASSIVE_WINDOW_MS && t.seq < 4) {
        t.seq += 1;
        await this.client.sendText({ kind: t.kind, id: t.id }, text, t.msgId, t.seq);
        return;
      }
      if (urgency === 'urgent') {
        const activeOpenId = t?.kind === 'c2c' ? t.id : cfg.allowedOpenIds[0];
        if (activeOpenId) await this.client.sendText({ kind: 'c2c', id: activeOpenId }, text);
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  private async handleDispatch(eventType: string, d: Record<string, unknown>, eventId?: string): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;

    const msgId = typeof d.id === 'string' ? d.id : '';
    const dedupKey = eventId || msgId;
    if (dedupKey) {
      if (this.seenEvents.has(dedupKey)) return;
      this.seenEvents.add(dedupKey);
      if (this.seenEvents.size > 500) {
        const first = this.seenEvents.values().next().value;
        if (first) this.seenEvents.delete(first);
      }
    }

    const parsed = this.extractInbound(eventType, d, cfg);
    if (!parsed || !msgId) return;

    this.lastEventAt = new Date().toISOString();
    if (!cfg.allowedOpenIds.includes(parsed.senderId)) {
      if (cfg.allowedOpenIds.length === 0 && Date.now() < this.autoPairUntilMs) {
        this.autoPairUntilMs = 0;
        const cur = this.deps.settings.get();
        this.deps.settings.update({ im: { ...cur.im, qqBot: { ...cfg, allowedOpenIds: [parsed.senderId] } } });
      } else {
        this.handleUnauthorized(parsed.target, parsed.senderId, msgId, cfg.allowedOpenIds.length === 0);
        return;
      }
    }

    if (!parsed.promptText) return;
    this.lastTarget = { kind: parsed.target.kind, id: parsed.target.id, msgId, receivedAt: Date.now(), seq: 0 };

    if (parsed.promptText === '/stop' || parsed.promptText === '停止') {
      const stopRes = await this.deps.stopActive();
      const note = stopRes.stopped ? '已停止当前正在执行的对话。' : '当前没有正在运行的对话。';
      await this.replySafely(parsed.target, note, msgId);
      return;
    }

    const job = this.replyQueue.then(async () => {
      try {
        const { reply } = await this.deps.sendMessage(parsed.promptText);
        await this.replySafely(parsed.target, reply, msgId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        await this.replySafely(parsed.target, `处理失败：${msg.slice(0, 180)}`, msgId);
      }
    });
    this.replyQueue = job.catch(() => undefined);
    await job;
  }

  private extractInbound(
    eventType: string,
    d: Record<string, unknown>,
    cfg: QqBotConfig
  ): { target: QqTarget; senderId: string; promptText: string } | null {
    const author = (d.author ?? {}) as Record<string, unknown>;
    const raw = typeof d.content === 'string' ? d.content : '';
    if (eventType === 'C2C_MESSAGE_CREATE') {
      const senderId = String(author.user_openid ?? author.id ?? '').trim();
      return senderId ? { target: { kind: 'c2c', id: senderId }, senderId, promptText: raw.trim() } : null;
    }
    if (eventType === 'GROUP_AT_MESSAGE_CREATE' && cfg.allowGroupAt) {
      const groupId = String(d.group_openid ?? d.group_id ?? '').trim();
      const senderId = String(author.member_openid ?? author.user_openid ?? author.id ?? '').trim();
      const promptText = raw.replace(/<@![^>]+>/g, '').trim();
      return groupId && senderId ? { target: { kind: 'group', id: groupId }, senderId, promptText } : null;
    }
    return null;
  }

  private handleUnauthorized(target: QqTarget, senderId: string, msgId: string, allowPairingTip: boolean): void {
    this.lastBlockedOpenId = senderId;
    this.lastBlockedAt = new Date().toISOString();
    if (!allowPairingTip) return;
    const lastPrompt = this.pairingCooldown.get(senderId) ?? 0;
    if (Date.now() - lastPrompt < 60_000) return;
    this.pairingCooldown.set(senderId, Date.now());
    const tip = `未绑定授权：请将你的 OpenID 填入 Kith「设置 → 沙箱与观测 → QQBot 白名单」后重试：\n${senderId}`;
    void this.client.sendText(target, tip, msgId, 1).catch((e) => { this.lastError = String(e); });
  }

  private async replySafely(target: QqTarget, text: string, msgId: string): Promise<void> {
    const chunks = splitQqText(text, 1500, 4);
    for (let i = 0; i < chunks.length; i += 1) {
      const seq = i + 1;
      if (this.lastTarget?.msgId === msgId) this.lastTarget.seq = seq;
      await this.client.sendText(target, chunks[i], msgId, seq).catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      });
    }
  }
}
