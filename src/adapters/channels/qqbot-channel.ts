import { randomBytes } from 'node:crypto';
import type { ChannelPort, NotifierPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type { ConnectionTestResult, QqBotConfig, QqBotStatus } from '../../contracts/settings-types.js';
import { FALLBACK_QQ_CONFIG, QqBotClient, type QqTarget, extractQqInbound, signQqWebhookChallenge, splitQqText, verifyQqWebhookSignature } from './qqbot-client.js';
import { QqGatewayClient, type QqSocketLike } from './qqbot-gateway.js';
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
const PASSIVE_WINDOW_MS = 4.5 * 60_000;
const PAIR_WELCOME_TEXT = 'QQ 已配对。你可以在这个私聊中与 Kith 对话并接收提醒。';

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
  private lastPrivate?: { id: string; msgId: string; receivedAt: number; seq: number; replying: boolean };
  private pairing?: { appId: string; code: string; expiresAt: number };
  private epoch = 0;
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
      onDispatch: (t, d, id) => this.dispatch(t, d, id),
      onConnectedChange: (v) => { this.connected = v; },
      onError: (msg) => { this.lastError = msg; },
    });
  }
  private getConfig(): QqBotConfig { return this.deps.settings.get().im.qqBot ?? FALLBACK_QQ_CONFIG; }
  private getSecret(): string {
    const key = this.getConfig().appSecretName || 'QQBOT_APP_SECRET';
    return this.deps.secrets.get(key)?.trim() ?? '';
  }
  getStatus(): QqBotStatus {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled, configured: Boolean(cfg.appId.trim() && this.getSecret()),
      mode: cfg.mode, sandbox: cfg.sandbox, connected: this.connected,
      pairedCount: cfg.allowedOpenIds.length, webhookPath: this.webhookPath,
      lastError: this.lastError, lastEventAt: this.lastEventAt,
      lastBlockedOpenId: this.lastBlockedOpenId, lastBlockedAt: this.lastBlockedAt,
    };
  }
  testConnection(): Promise<ConnectionTestResult> { return this.client.testConnection(); }
  startPairing(): { code: string; expiresAt: string } {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.appId || !this.getSecret()) throw new Error('请先完成 QQ 机器人设置。');
    if (cfg.allowedOpenIds.length > 0) throw new Error('QQ 已配对。可在白名单中明确修改接收账户。');
    const code = randomBytes(6).toString('hex').toUpperCase();
    const expiresAt = Date.now() + 5 * 60_000;
    this.pairing = { appId: cfg.appId, code, expiresAt };
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }
  async disconnect(): Promise<{ disconnected: boolean }> {
    const cur = this.deps.settings.get();
    const prev = cur.im.qqBot ?? FALLBACK_QQ_CONFIG;
    this.deps.secrets.remove(prev.appSecretName || 'QQBOT_APP_SECRET');
    this.deps.settings.update({ im: { ...cur.im, qqBot: { ...prev, enabled: false, appId: '', allowedOpenIds: [] } } });
    await this.reload();
    return { disconnected: true };
  }
  async start(): Promise<void> {
    this.running = true;
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.appId.trim() || !this.getSecret() || cfg.mode !== 'websocket') return;
    void this.gateway.connect();
  }
  async stop(): Promise<void> {
    this.running = false;
    this.epoch += 1;
    this.pairing = undefined;
    this.lastPrivate = undefined;
    this.gateway.stop(false);
  }
  async reload(): Promise<void> {
    this.client.invalidateToken();
    this.epoch += 1;
    this.pairing = undefined;
    this.lastPrivate = undefined;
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
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid payload');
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
      this.dispatch(t, (frame.d ?? {}) as Record<string, unknown>, id);
    }
    return { statusCode: 200, body: { op: 12, d: 0 } };
  }
  destination() {
    const cfg = this.getConfig();
    return cfg.enabled && cfg.notifyEnabled && cfg.allowedOpenIds[0] ? 'qq:' + cfg.appId + ':' + cfg.allowedOpenIds[0] : undefined;
  }
  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal') {
    const cfg = this.getConfig();
    if (!this.destination()) return 'skipped' as const;
    if (!cfg.appId.trim() || !this.getSecret()) throw new Error('QQ not configured');
    const prefix = urgency === 'urgent' ? '[Kith 紧急] ' : '[Kith] ';
    const text = `${prefix}${title}\n${body}`.trim().slice(0, 1500);
    if (!await this.pushText(cfg, text)) throw new Error(this.lastError ?? 'QQ notification failed');
  }

  async sendTestNotify(): Promise<{ ok: boolean; detail: string; actionHint?: string }> {
    const cfg = this.getConfig();
    if (!cfg.enabled) return { ok: false, detail: 'QQBot 尚未启用', actionHint: '请在设置中启用 QQBot 或重新扫码连接。' };
    if (!cfg.appId.trim() || !this.getSecret()) return { ok: false, detail: '缺少 AppID 或 AppSecret', actionHint: '请重新扫码或填写凭证。' };
    const openId = cfg.allowedOpenIds[0];
    if (!openId) {
      return {
        ok: false,
        detail: 'QQ 机器人已连接，但尚未配对你的 QQ OpenID（白名单为空）',
        actionHint: '请在 Kith 设置生成配对码，并从你的 QQ 私聊发给机器人。',
      };
    }
    const ok = await this.pushText(cfg, '[Kith] QQ 通知测试\n如果你收到这条消息，说明 Kith → QQ 推送链路已正常！');
    return ok
      ? { ok: true, detail: `已成功推送测试消息至 QQ (OpenID: ${openId.slice(0, 10)}...)` }
      : { ok: false, detail: this.lastError || '发送失败', actionHint: '请先在手机 QQ 给机器人发一条消息建立会话，或检查 QQ 开放平台主动消息权限。' };
  }
  private async pushText(cfg: QqBotConfig, text: string): Promise<boolean> {
    const id = cfg.allowedOpenIds[0];
    if (!id) {
      this.lastError = 'QQBot 尚未设置私聊接收账户。';
      return false;
    }
    const target = { kind: 'c2c' as const, id };
    const epoch = this.epoch;
    const current = () => this.epoch === epoch && this.getConfig().allowedOpenIds[0] === id;
    const privateChat = this.lastPrivate;
    try {
      if (privateChat?.id === id && !privateChat.replying && Date.now() - privateChat.receivedAt < PASSIVE_WINDOW_MS && privateChat.seq < 4) {
        try {
          await this.client.sendText(target, text, privateChat.msgId, ++privateChat.seq, current);
          this.lastError = undefined;
          return true;
        } catch {
          if (this.lastPrivate === privateChat) this.lastPrivate = undefined;
        }
      }
      if (!current()) return false;
      await this.client.sendText(target, text, undefined, undefined, current);
      this.lastError = undefined;
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }
  private dispatch(eventType: string, d: Record<string, unknown>, eventId?: string): void {
    void this.handleDispatch(eventType, d, eventId).catch((err) => {
      this.lastError = err instanceof Error ? err.message : String(err);
    });
  }
  private async handleDispatch(eventType: string, d: Record<string, unknown>, eventId?: string): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled || !d) return;
    const parsed = extractQqInbound(eventType, d, cfg.allowGroupAt);
    const msgId = typeof d.id === 'string' ? d.id : '';
    if (!parsed || !msgId) return;
    const dedupKey = eventId || msgId;
    if (this.seenEvents.has(dedupKey)) return;
    this.seenEvents.add(dedupKey);
    if (this.seenEvents.size > 500) this.seenEvents.delete(this.seenEvents.values().next().value!);

    this.lastEventAt = new Date().toISOString();
    const { senderId, target, promptText } = parsed;
    const epoch = this.epoch;
    const current = () => {
      const settings = this.getConfig();
      return this.epoch === epoch && settings.enabled && settings.appId === cfg.appId && settings.allowedOpenIds.includes(senderId);
    };
    const pairing = this.pairing;
    if (/^\/pair(?:\s|$)/i.test(promptText)) {
      const code = promptText.slice(5).trim().toUpperCase();
      if (target.kind !== 'c2c' || cfg.allowedOpenIds.length > 0 || pairing?.appId !== cfg.appId || Date.now() >= pairing.expiresAt || pairing.code !== code) return;
      const cur = this.deps.settings.get();
      this.deps.settings.update({ im: { ...cur.im, qqBot: { ...cfg, allowedOpenIds: [senderId] } } });
      this.pairing = undefined;
      await this.replySafely(target, PAIR_WELCOME_TEXT, msgId, current);
      return;
    }
    if (!current()) {
      this.handleUnauthorized(target, senderId, msgId, cfg.allowedOpenIds.length === 0 && target.kind === 'c2c');
      return;
    }
    if (!promptText) return;
    const privateChat = target.kind === 'c2c' ? { id: target.id, msgId, receivedAt: Date.now(), seq: 0, replying: true } : undefined;
    if (privateChat) this.lastPrivate = privateChat;

    if (promptText === '/stop' || promptText === '停止') {
      try {
        const { stopped } = await this.deps.stopActive();
        await this.replySafely(target, stopped ? '已停止当前正在执行的对话。' : '当前没有正在运行的对话。', msgId, current);
      } finally {
        if (privateChat) privateChat.replying = false;
      }
      return;
    }

    const job = this.replyQueue.then(async () => {
      if (!current()) return;
      try {
        const { reply } = await this.deps.sendMessage(promptText);
        await this.replySafely(target, reply, msgId, current);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        await this.replySafely(target, '处理失败，请在 Kith 检查连接或稍后重试。', msgId, current);
      }
    }).finally(() => { if (privateChat) privateChat.replying = false; });
    this.replyQueue = job.catch(() => undefined);
  }
  private handleUnauthorized(target: QqTarget, senderId: string, msgId: string, allowPairingTip: boolean): void {
    this.lastBlockedOpenId = senderId;
    this.lastBlockedAt = new Date().toISOString();
    if (!allowPairingTip) return;
    const lastPrompt = this.pairingCooldown.get(senderId) ?? 0;
    if (Date.now() - lastPrompt < 60_000) return;
    this.pairingCooldown.set(senderId, Date.now());
    if (this.pairingCooldown.size > 500) this.pairingCooldown.delete(this.pairingCooldown.keys().next().value!);
    const tip = `请从 Kith 设置生成配对码，按页面提示完成私聊绑定。当前 QQ OpenID：${senderId}`;
    void this.client.sendText(target, tip, msgId, 1).catch((e) => { this.lastError = String(e); });
  }
  private async replySafely(target: QqTarget, text: string, msgId: string, current: () => boolean): Promise<void> {
    const chunks = splitQqText(text, 1500, 4);
    for (let i = 0; i < chunks.length; i += 1) {
      const seq = i + 1;
      if (!current()) return;
      if (this.lastPrivate?.msgId === msgId) this.lastPrivate.seq = seq;
      await this.client.sendText(target, chunks[i], msgId, seq, current).catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      });
    }
  }
}
