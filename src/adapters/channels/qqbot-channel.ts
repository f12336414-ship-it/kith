import type { ChannelPort, NotifierPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type { ConnectionTestResult, QqBotConfig, QqBotStatus } from '../../contracts/settings-types.js';
import { FALLBACK_QQ_CONFIG, QqBotClient, type QqTarget, extractQqFriendAdd, extractQqInbound, signQqWebhookChallenge, splitQqText, verifyQqWebhookSignature } from './qqbot-client.js';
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
const PAIR_WELCOME_TEXT = '✅ QQ 机器人配对成功！后续新邮件与重要提醒会直推到这里，也可以直接发消息对话。';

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
      enabled: cfg.enabled, configured: Boolean(cfg.appId.trim() && this.getSecret()),
      mode: cfg.mode, sandbox: cfg.sandbox, connected: this.connected,
      pairedCount: cfg.allowedOpenIds.length, webhookPath: this.webhookPath,
      lastError: this.lastError, lastEventAt: this.lastEventAt,
      lastBlockedOpenId: this.lastBlockedOpenId, lastBlockedAt: this.lastBlockedAt,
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
    await this.pushText(cfg, text);
  }

  async sendTestNotify(): Promise<{ ok: boolean; detail: string; actionHint?: string }> {
    const cfg = this.getConfig();
    if (!cfg.enabled) return { ok: false, detail: 'QQBot 尚未启用', actionHint: '请在设置中启用 QQBot 或重新扫码连接。' };
    if (!cfg.appId.trim() || !this.getSecret()) return { ok: false, detail: '缺少 AppID 或 AppSecret', actionHint: '请重新扫码或填写凭证。' };
    const openId = (this.lastTarget?.kind === 'c2c' ? this.lastTarget.id : undefined) || cfg.allowedOpenIds[0];
    if (!openId) {
      return {
        ok: false,
        detail: 'QQ 机器人已连接，但尚未配对你的 QQ OpenID（白名单为空）',
        actionHint: '请在手机 QQ 打开已绑定的机器人发任意一条消息（如“你好”），Kith 会自动永久配对；之后点此按钮即可验证推送。',
      };
    }
    const ok = await this.pushText(cfg, '[Kith] QQ 通知测试\n如果你收到这条消息，说明 Kith → QQ 推送链路已正常！');
    return ok
      ? { ok: true, detail: `已成功推送测试消息至 QQ (OpenID: ${openId.slice(0, 10)}...)` }
      : { ok: false, detail: this.lastError || '发送失败', actionHint: '请先在手机 QQ 给机器人发一条消息建立会话，或检查 QQ 开放平台主动消息权限。' };
  }

  private async pushText(cfg: QqBotConfig, text: string): Promise<boolean> {
    const t = this.lastTarget;
    if (t && Date.now() - t.receivedAt < PASSIVE_WINDOW_MS && t.seq < 4) {
      t.seq += 1;
      try {
        await this.client.sendText({ kind: t.kind, id: t.id }, text, t.msgId, t.seq);
        this.lastError = undefined;
        return true;
      } catch {
        this.lastTarget = undefined;
      }
    }
    const activeOpenId = (t?.kind === 'c2c' ? t.id : undefined) || cfg.allowedOpenIds[0];
    if (!activeOpenId) {
      this.lastError = 'QQBot 已连接但尚未配对目标 OpenID：请在手机 QQ 给机器人发任意消息（或填入 OpenID 白名单）';
      return false;
    }
    try {
      await this.client.sendText({ kind: 'c2c', id: activeOpenId }, text);
      this.lastError = undefined;
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private persistOwnerOpenId(cfg: QqBotConfig, openId: string): void {
    this.autoPairUntilMs = 0;
    const cur = this.deps.settings.get();
    this.deps.settings.update({ im: { ...cur.im, qqBot: { ...cfg, allowedOpenIds: [openId] } } });
  }

  private async handleDispatch(eventType: string, d: Record<string, unknown>, eventId?: string): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.enabled) return;

    const msgId = typeof d.id === 'string' ? d.id : '';
    const dedupKey = eventId || msgId;
    if (dedupKey && this.seenEvents.has(dedupKey)) return;
    if (dedupKey) {
      this.seenEvents.add(dedupKey);
      if (this.seenEvents.size > 500) this.seenEvents.delete(this.seenEvents.values().next().value!);
    }

    const addedOpenId = extractQqFriendAdd(eventType, d);
    if (addedOpenId) {
      this.lastEventAt = new Date().toISOString();
      if (cfg.allowedOpenIds.length === 0 && (Date.now() < this.autoPairUntilMs || cfg.mode === 'websocket')) {
        this.persistOwnerOpenId(cfg, addedOpenId);
        await this.client.sendText({ kind: 'c2c', id: addedOpenId }, PAIR_WELCOME_TEXT).catch((e) => {
          this.lastError = e instanceof Error ? e.message : String(e);
        });
      }
      return;
    }

    const parsed = extractQqInbound(eventType, d, cfg.allowGroupAt);
    if (!parsed || !msgId) return;

    this.lastEventAt = new Date().toISOString();
    if (!cfg.allowedOpenIds.includes(parsed.senderId)) {
      if (cfg.allowedOpenIds.length === 0 && (Date.now() < this.autoPairUntilMs || cfg.mode === 'websocket')) {
        this.persistOwnerOpenId(cfg, parsed.senderId);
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
