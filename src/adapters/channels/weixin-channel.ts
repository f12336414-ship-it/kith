import fs from 'node:fs';
import path from 'node:path';
import type { ChannelPort, NotifierPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type { ImQrLoginState, WeixinConfig, WeixinStatus } from '../../contracts/settings-types.js';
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
  sendMessage: (text: string) => Promise<{ messageId: string; reply: string }>;
  stopActive: () => Promise<{ stopped: boolean }>;
  qrBaseUrlOverride?: string;
  allowCustomRedirectHosts?: boolean;
  fetchImpl?: typeof fetch;
  pollTimeoutMs?: number;
  retryDelayMs?: number;
}

interface WeixinDiskState {
  getUpdatesBuf: string;
  contextTokens: Record<string, string>;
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
  private readonly statePath: string;
  private readonly seenEvents = new Set<string>();
  private state: WeixinDiskState = { getUpdatesBuf: '', contextTokens: {} };
  private running = false;
  private connected = false;
  private pollAbort: AbortController | null = null;
  private pollEpoch = 0;
  private lastError?: string;
  private lastEventAt?: string;
  private replyQueue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: WeixinChannelDeps) {
    this.client = new WeixinClient(deps.fetchImpl);
    this.statePath = path.join(deps.workspaceDir, 'channels', 'weixin-state.json');
    this.loadDiskState();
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
      lastError: this.lastError,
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
    this.state = { getUpdatesBuf: '', contextTokens: {} };
    try { if (fs.existsSync(this.statePath)) fs.unlinkSync(this.statePath); } catch {}
    await this.reload();
    return { disconnected: true };
  }

  getWebHandlers() {
    return {
      getWeixinStatus: () => this.getStatus(),
      startWeixinQr: () => this.startQrLogin(),
      getWeixinQr: () => this.getQrLogin(),
      submitWeixinVerifyCode: (code: string) => this.submitVerifyCode(code),
      cancelWeixinQr: () => this.cancelQrLogin(),
      disconnectWeixin: () => this.disconnect(),
    };
  }

  async start(): Promise<void> {
    this.running = true;
    const cfg = this.getConfig();
    if (!cfg.enabled || !this.getToken()) return;
    const ac = new AbortController();
    this.pollAbort = ac;
    void this.runPollLoop(++this.pollEpoch, ac);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.pollEpoch += 1;
    this.connected = false;
    this.pollAbort?.abort();
    this.pollAbort = null;
    this.qr.cancel();
  }

  async reload(): Promise<void> {
    this.pollEpoch += 1;
    this.connected = false;
    this.lastError = undefined;
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (!this.running) return;
    const cfg = this.getConfig();
    if (!cfg.enabled || !this.getToken()) return;
    const ac = new AbortController();
    this.pollAbort = ac;
    void this.runPollLoop(this.pollEpoch, ac);
  }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): Promise<void> {
    const cfg = this.getConfig();
    const token = this.getToken();
    const to = cfg.allowedUserIds[0];
    if (!cfg.enabled || !cfg.notifyEnabled || !token || !to) return;
    const ctxToken = this.state.contextTokens[to];
    if (!ctxToken) return;
    const text = `${urgency === 'urgent' ? '[Kith 紧急] ' : '[Kith] '}${title}\n${body}`.trim().slice(0, 2000);
    try {
      await this.client.sendText(cfg.baseUrl || DEFAULT_WEIXIN_BASE_URL, token, to, text, ctxToken);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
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

  private async runPollLoop(epoch: number, ac: AbortController): Promise<void> {
    let failures = 0;
    while (this.running && epoch === this.pollEpoch && !ac.signal.aborted) {
      const cfg = this.getConfig();
      const token = this.getToken();
      if (!cfg.enabled || !token) return;
      const baseUrl = cfg.baseUrl || DEFAULT_WEIXIN_BASE_URL;
      try {
        const resp = await this.client.getUpdates(baseUrl, token, this.state.getUpdatesBuf, ac.signal, this.deps.pollTimeoutMs ?? 35_000);
        if (ac.signal.aborted || epoch !== this.pollEpoch) return;
        const stale = resp.errcode === WEIXIN_STALE_TOKEN_ERRCODE || resp.ret === WEIXIN_STALE_TOKEN_ERRCODE;
        if (stale) {
          this.connected = false;
          this.lastError = '微信登录态已过期，请重新扫码连接。';
          return;
        }
        if ((resp.ret && resp.ret !== 0) || (resp.errcode && resp.errcode !== 0)) {
          throw new Error(resp.errmsg || `getUpdates errcode=${resp.errcode ?? resp.ret}`);
        }
        this.connected = true;
        this.lastError = undefined;
        failures = 0;
        if (resp.get_updates_buf) {
          this.state.getUpdatesBuf = resp.get_updates_buf;
          this.saveDiskState();
        }
        for (const msg of resp.msgs ?? []) void this.handleInbound(cfg, token, msg);
      } catch (err) {
        if (ac.signal.aborted || epoch !== this.pollEpoch) return;
        this.connected = false;
        failures += 1;
        this.lastError = err instanceof Error ? err.message : String(err);
        const waitMs = failures >= 3 ? Math.max(this.deps.retryDelayMs ?? 1500, 30_000) : (this.deps.retryDelayMs ?? 1500);
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }

  private async handleInbound(cfg: WeixinConfig, token: string, rawMsg: Record<string, unknown>): Promise<void> {
    const inbound = extractWeixinInbound(rawMsg);
    if (!inbound) return;
    if (cfg.allowedUserIds.length === 0 || !cfg.allowedUserIds.includes(inbound.fromUserId)) return;
    const dedupKey = inbound.msgId || `${inbound.fromUserId}:${inbound.text}:${inbound.contextToken ?? ''}`;
    if (this.seenEvents.has(dedupKey)) return;
    this.seenEvents.add(dedupKey);
    if (this.seenEvents.size > 500) {
      const first = this.seenEvents.values().next().value;
      if (first) this.seenEvents.delete(first);
    }
    this.lastEventAt = new Date().toISOString();
    if (inbound.contextToken) {
      this.state.contextTokens[inbound.fromUserId] = inbound.contextToken;
      this.saveDiskState();
    }
    const baseUrl = cfg.baseUrl || DEFAULT_WEIXIN_BASE_URL;
    if (inbound.text === '/stop' || inbound.text === '停止') {
      const res = await this.deps.stopActive();
      const note = res.stopped ? '已停止当前正在执行的对话。' : '当前没有正在运行的对话。';
      await this.client.sendText(baseUrl, token, inbound.fromUserId, note, inbound.contextToken).catch(() => {});
      return;
    }
    const job = this.replyQueue.then(async () => {
      try {
        const { reply } = await this.deps.sendMessage(inbound.text);
        for (const chunk of splitQqText(reply, 2000, 4)) {
          await this.client.sendText(baseUrl, token, inbound.fromUserId, chunk, inbound.contextToken);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        await this.client.sendText(baseUrl, token, inbound.fromUserId, `处理失败：${msg.slice(0, 180)}`, inbound.contextToken).catch(() => {});
      }
    });
    this.replyQueue = job.catch(() => undefined);
    await job;
  }

  private loadDiskState(): void {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as Partial<WeixinDiskState>;
      this.state = {
        getUpdatesBuf: typeof parsed.getUpdatesBuf === 'string' ? parsed.getUpdatesBuf : '',
        contextTokens: parsed.contextTokens && typeof parsed.contextTokens === 'object' ? parsed.contextTokens : {},
      };
    } catch {}
  }

  private saveDiskState(): void {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state) + '\n', { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch {}
  }
}
