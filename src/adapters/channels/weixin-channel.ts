import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import type { ChannelPort, NotifierPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type { ImQrLoginState, WeixinConfig, WeixinStatus } from '../../contracts/settings-types.js';
import { WeixinInbox, type WeixinJob } from './weixin-inbox.js';
import { splitQqText } from './qqbot-client.js';
import {
  DEFAULT_WEIXIN_BASE_URL,
  WEIXIN_STALE_TOKEN_ERRCODE,
  WeixinClient,
  type WeixinQrStatusResp,
  extractWeixinInbound,
} from './weixin-client.js';
import { WeixinQrLoginManager } from './weixin-qr.js';

export interface WeixinChannelDeps {
  workspaceDir: string;
  settings: SettingsPort;
  secrets: SecretsPort;
  sendMessage: (text: string, requestId: string) => Promise<{ messageId: string; reply: string }>;
  stopActive: () => Promise<{ stopped: boolean }>;
  tryHandleApproval?: (text: string) => Promise<string | null>;
  qrBaseUrlOverride?: string;
  allowCustomRedirectHosts?: boolean;
  fetchImpl?: typeof fetch;
  pollTimeoutMs?: number;
  retryDelayMs?: number;
}

const FALLBACK_WX_CONFIG: WeixinConfig = {
  enabled: false,
  baseUrl: DEFAULT_WEIXIN_BASE_URL,
  botId: '',
  tokenSecretName: 'WEIXIN_BOT_TOKEN',
  allowedUserIds: [],
  notifyEnabled: true,
};

export class WeixinChannel implements ChannelPort, NotifierPort {
  private readonly client: WeixinClient;
  private readonly qr: WeixinQrLoginManager;
  private readonly inbox: WeixinInbox;
  private readonly workers = new Set<boolean>();
  private readonly retry = new Map<boolean, ReturnType<typeof setTimeout>>();
  private running = false;
  private connected = false;
  private pollAbort?: AbortController;
  private lastError?: string;
  private deliveryError?: string;
  private lastEventAt?: string;

  constructor(private readonly deps: WeixinChannelDeps) {
    this.client = new WeixinClient(deps.fetchImpl);
    this.inbox = new WeixinInbox(path.join(deps.workspaceDir, 'channels', 'weixin-state.json'));
    this.qr = new WeixinQrLoginManager({
      client: this.client,
      getExistingToken: () => this.getToken(),
      onConfirmed: (res) => this.applyQrConfirmed(res),
      baseUrlOverride: deps.qrBaseUrlOverride,
      allowCustomRedirectHosts: deps.allowCustomRedirectHosts,
      pollTimeoutMs: deps.pollTimeoutMs,
    });
  }

  private getConfig(): WeixinConfig {
    return this.deps.settings.get().im.weixin ?? FALLBACK_WX_CONFIG;
  }

  private getToken(): string {
    return this.deps.secrets.get(this.getConfig().tokenSecretName || 'WEIXIN_BOT_TOKEN')?.trim() ?? '';
  }

  getStatus(): WeixinStatus {
    const cfg = this.getConfig();
    return {
      enabled: cfg.enabled,
      configured: Boolean(this.getToken()),
      connected: this.connected,
      botId: cfg.botId,
      allowedCount: cfg.allowedUserIds.length,
      lastError: this.lastError || this.deliveryError,
      lastEventAt: this.lastEventAt,
    };
  }

  getQrLogin(): ImQrLoginState { return this.qr.get(); }
  startQrLogin(): Promise<ImQrLoginState> { return this.qr.start(); }
  submitVerifyCode(code: string): ImQrLoginState { return this.qr.submitVerifyCode(code); }
  cancelQrLogin(): { cancelled: boolean } { return this.qr.cancel(); }

  async disconnect(): Promise<{ disconnected: boolean }> {
    this.qr.cancel();
    const cur = this.deps.settings.get();
    const prev = cur.im.weixin ?? FALLBACK_WX_CONFIG;
    this.deps.secrets.remove(prev.tokenSecretName || 'WEIXIN_BOT_TOKEN');
    this.deps.settings.update({ im: { ...cur.im, weixin: { ...prev, enabled: false, botId: '', allowedUserIds: [] } } });
    this.inbox.reset();
    await this.reload();
    return { disconnected: true };
  }

  async start(): Promise<void> {
    this.running = true;
    await this.reload();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.qr.cancel();
    await this.reload();
  }

  async reload(): Promise<void> {
    this.connected = false;
    this.lastError = undefined;
    this.deliveryError = undefined;
    this.pollAbort?.abort();
    this.pollAbort = undefined;
    for (const timer of this.retry.values()) clearTimeout(timer);
    this.retry.clear();
    const token = this.getToken();
    const cfg = this.getConfig();
    if (!this.running || !cfg.enabled || !token) return;
    const botKey = this.botKey(cfg, token);
    try {
      this.inbox.bind(botKey);
    } catch {
      this.lastError = '无法保存微信收件状态，请检查工作区可写。';
      return;
    }
    const ac = new AbortController();
    this.pollAbort = ac;
    this.kickWorkers();
    void this.runPollLoop(ac, botKey);
  }

  destination() {
    const cfg = this.getConfig();
    return cfg.enabled && cfg.notifyEnabled && cfg.allowedUserIds[0] ? 'wx:' + cfg.botId + ':' + cfg.allowedUserIds[0] : undefined;
  }

  isVerifiedPersonalTarget(): boolean {
    return Boolean(this.destination());
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal') {
    const cfg = this.getConfig();
    const token = this.getToken();
    const to = cfg.allowedUserIds[0];
    if (!this.destination()) return 'skipped' as const;
    if (!token || !to || !this.inbox.belongsTo(this.botKey(cfg, token))) throw new Error('Weixin offline');
    const ctxToken = this.inbox.contextToken(to);
    if (!ctxToken) throw new Error('Weixin session unavailable');
    const text = `${urgency === 'urgent' ? '[Kith 紧急] ' : '[Kith] '}${title}\n${body}`.trim().slice(0, 2000);
    try {
      await this.client.sendText(cfg.baseUrl || DEFAULT_WEIXIN_BASE_URL, token, to, text, ctxToken);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  private async applyQrConfirmed(res: WeixinQrStatusResp): Promise<void> {
    if (!res.bot_token) throw new Error('微信未返回有效 bot_token');
    const cur = this.deps.settings.get();
    const prev = cur.im.weixin ?? FALLBACK_WX_CONFIG;
    this.deps.secrets.set(prev.tokenSecretName || 'WEIXIN_BOT_TOKEN', res.bot_token);
    this.deps.settings.update({
      im: {
        ...cur.im,
        weixin: {
          ...prev,
          enabled: true,
          baseUrl: res.baseurl?.trim() || prev.baseUrl || DEFAULT_WEIXIN_BASE_URL,
          botId: res.ilink_bot_id?.trim() || prev.botId,
          allowedUserIds: res.ilink_user_id?.trim() ? [res.ilink_user_id.trim()] : prev.allowedUserIds,
        },
      },
    });
    await this.reload();
  }

  private botKey(cfg: WeixinConfig, token: string): string {
    return createHash('sha256').update(JSON.stringify([cfg.baseUrl, cfg.botId || token])).digest('hex');
  }

  private async runPollLoop(ac: AbortController, botKey: string): Promise<void> {
    const { signal } = ac;
    let failures = 0;
    while (!signal.aborted) {
      const cfg = this.getConfig();
      const token = this.getToken();
      if (!cfg.enabled || !token || this.botKey(cfg, token) !== botKey) return;
      try {
        const resp = await this.client.getUpdates(cfg.baseUrl, token, this.inbox.cursor(), signal, this.deps.pollTimeoutMs ?? 35_000);
        if (signal.aborted || !this.inbox.belongsTo(botKey)) return;
        if ([resp.ret, resp.errcode].includes(WEIXIN_STALE_TOKEN_ERRCODE)) {
          this.connected = false;
          this.lastError = '微信登录态已过期，请重新扫码连接。';
          return;
        }
        if (resp.ret || resp.errcode) throw new Error(resp.errmsg || `getUpdates errcode=${resp.errcode ?? resp.ret}`);
        const messages = (resp.msgs ?? []).map(extractWeixinInbound).filter((m) => m !== null).filter((m) => cfg.allowedUserIds.includes(m.fromUserId));
        this.inbox.accept(resp.get_updates_buf, messages);
        if (messages.length) this.lastEventAt = new Date().toISOString();
        this.connected = true;
        this.lastError = undefined;
        failures = 0;
        this.kickWorkers();
        if (!messages.length) await delay(250, undefined, { signal, ref: false });
      } catch (err) {
        if (signal.aborted) return;
        this.connected = false;
        this.lastError = err instanceof Error ? err.message : String(err);
        failures += 1;
        const wait = Math.min(30_000, (this.deps.retryDelayMs ?? 1500) * 2 ** Math.min(5, failures - 1));
        await delay(wait, undefined, { signal, ref: false }).catch(() => undefined);
      }
    }
  }

  private kickWorkers(): void {
    for (const control of [true, false]) {
      if (this.workers.has(control) || this.retry.has(control) || !this.inbox.next(control)) continue;
      this.workers.add(control);
      void this.drain(control).catch((err) => {
        this.deliveryError = err instanceof Error ? err.message : String(err);
        if (!this.running) return;
        const timer = setTimeout(() => {
          this.retry.delete(control);
          this.kickWorkers();
        }, Math.max(100, this.deps.retryDelayMs ?? 1500));
        timer.unref();
        this.retry.set(control, timer);
      }).finally(() => this.workers.delete(control));
    }
  }

  private async drain(control: boolean): Promise<void> {
    while (this.running) {
      const job = this.inbox.next(control);
      const cfg = this.getConfig();
      const token = this.getToken();
      const botKey = this.botKey(cfg, token);
      if (!job || !cfg.enabled || !token || !this.inbox.belongsTo(botKey)) return;
      if (!cfg.allowedUserIds.includes(job.message.fromUserId)) {
        this.inbox.finish(botKey, job.id);
        continue;
      }
      if (!job.chunks) {
        const response = await this.buildReply(job, control, botKey);
        this.inbox.setReply(botKey, job.id, splitQqText(response, 2000, 4));
        continue;
      }
      const chunk = job.chunks[job.sent];
      if (chunk) {
        const { fromUserId, contextToken } = job.message;
        const clientId = `kith-wx-${job.id.slice(0, 32)}-${job.sent}`;
        await this.client.sendText(cfg.baseUrl, token, fromUserId, chunk, contextToken, clientId);
        this.deliveryError = undefined;
      }
      this.inbox.recordSent(botKey, job);
    }
  }

  private async buildReply(job: WeixinJob, control: boolean, botKey: string): Promise<string> {
    try {
      if (control) {
        const { stopped } = await this.deps.stopActive();
        return stopped ? '已停止当前正在执行的对话。' : '当前没有正在运行的对话。';
      }
      const approvalReply = this.deps.tryHandleApproval
        ? await this.deps.tryHandleApproval(job.message.text).catch(() => null)
        : null;
      if (approvalReply !== null) return approvalReply;
      const key = createHash('sha256').update(botKey + job.id).digest('hex');
      return (await this.deps.sendMessage(job.message.text, `wx-${key}`)).reply;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('still in progress')) return '处理超时，该请求仍在执行中；请先查看 Kith 确认结果，避免重复发送。';
      if (msg.includes('request cancelled')) return '处理超时，本次请求已取消且未执行。请稍后重试。';
      return '处理失败，请在 Kith 检查连接或稍后重试。';
    }
  }
}
