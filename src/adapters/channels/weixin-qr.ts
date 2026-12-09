import QRCode from 'qrcode';
import type { ImQrLoginState } from '../../contracts/settings-types.js';
import {
  DEFAULT_WEIXIN_BASE_URL,
  WeixinClient,
  type WeixinQrStatusResp,
  resolveWeixinRedirectUrl,
} from './weixin-client.js';

export interface WeixinQrLoginOptions {
  client: WeixinClient;
  getExistingToken: () => string;
  onConfirmed: (res: WeixinQrStatusResp) => Promise<void>;
  baseUrlOverride?: string;
  allowCustomRedirectHosts?: boolean;
  pollTimeoutMs?: number;
}

export class WeixinQrLoginManager {
  private state: ImQrLoginState = { provider: 'weixin', sessionId: '', status: 'idle', message: '尚未开始扫码连接' };
  private abortCtrl: AbortController | null = null;
  private pendingVerifyCode?: string;
  private hadVerifyAttempt = false;
  private verifyWaiter?: (code: string | null) => void;

  constructor(private readonly opts: WeixinQrLoginOptions) {}

  get(): ImQrLoginState {
    return { ...this.state };
  }

  async start(): Promise<ImQrLoginState> {
    this.cancel();
    const ac = new AbortController();
    this.abortCtrl = ac;
    const baseUrl = this.opts.baseUrlOverride ?? DEFAULT_WEIXIN_BASE_URL;
    const existing = this.opts.getExistingToken();
    const qr = await this.opts.client.fetchQrCode(baseUrl, existing ? [existing] : []);
    if (ac.signal.aborted) return this.get();

    const qrDataUrl = await QRCode.toDataURL(qr.qrcode_img_content, { margin: 2, width: 220 });
    this.state = {
      provider: 'weixin',
      sessionId: qr.qrcode,
      status: 'pending',
      qrDataUrl,
      message: '请使用手机微信扫描二维码并确认连接',
    };
    void this.runLoop(ac, baseUrl, qr.qrcode);
    return this.get();
  }

  submitVerifyCode(code: string): ImQrLoginState {
    const trimmed = code.trim();
    if (!trimmed || !this.verifyWaiter) return this.get();
    this.pendingVerifyCode = trimmed;
    this.hadVerifyAttempt = true;
    const wake = this.verifyWaiter;
    this.verifyWaiter = undefined;
    this.state = { ...this.state, status: 'scanned', message: '已提交验证码，正在校验...' };
    wake(trimmed);
    return this.get();
  }

  cancel(): { cancelled: boolean } {
    const active = Boolean(this.abortCtrl);
    this.abortCtrl?.abort();
    this.abortCtrl = null;
    this.pendingVerifyCode = undefined;
    this.hadVerifyAttempt = false;
    this.verifyWaiter?.(null);
    this.verifyWaiter = undefined;
    this.state = { provider: 'weixin', sessionId: '', status: 'idle', message: '已取消扫码连接' };
    return { cancelled: active };
  }

  private async runLoop(ac: AbortController, initialBaseUrl: string, qrcode: string): Promise<void> {
    let pollBase = initialBaseUrl;
    const deadline = Date.now() + 480_000;
    while (!ac.signal.aborted && Date.now() < deadline) {
      try {
        const res = await this.opts.client.pollQrStatus(
          pollBase,
          qrcode,
          this.pendingVerifyCode,
          ac.signal,
          this.opts.pollTimeoutMs ?? 35_000
        );
        if (ac.signal.aborted) return;
        const done = await this.handlePollResult(res, (next) => { pollBase = next; }, ac.signal);
        if (done) return;
      } catch (err) {
        if (ac.signal.aborted) return;
        this.state = { ...this.state, status: 'error', message: err instanceof Error ? err.message : String(err) };
        return;
      }
    }
    if (!ac.signal.aborted) {
      this.state = { ...this.state, status: 'expired', qrDataUrl: undefined, message: '二维码已过期，请点击重新扫码' };
    }
  }

  private async handlePollResult(
    res: WeixinQrStatusResp,
    setPollBase: (u: string) => void,
    signal: AbortSignal
  ): Promise<boolean> {
    if (res.status === 'wait') return false;
    if (res.status === 'scaned') {
      this.pendingVerifyCode = undefined;
      this.state = { ...this.state, status: 'scanned', message: '已扫码，请在手机微信上点击确认' };
      return false;
    }
    if (res.status === 'scaned_but_redirect') {
      const redirected = res.redirect_host ? resolveWeixinRedirectUrl(res.redirect_host, this.opts.allowCustomRedirectHosts) : null;
      if (redirected) setPollBase(redirected);
      this.state = { ...this.state, status: 'scanned', message: '已扫码，正在完成节点确认...' };
      return false;
    }
    if (res.status === 'need_verifycode') {
      const verifyPrompt = this.hadVerifyAttempt ? '验证码不匹配，请重新输入手机微信显示的数字：' : '请输入手机微信显示的数字验证码：';
      this.pendingVerifyCode = undefined;
      this.state = { ...this.state, status: 'need_verifycode', verifyPrompt, message: verifyPrompt };
      const code = await new Promise<string | null>((resolve) => {
        this.verifyWaiter = resolve;
        signal.addEventListener('abort', () => resolve(null), { once: true });
      });
      return code === null;
    }
    if (res.status === 'binded_redirect') {
      this.state = { ...this.state, status: 'confirmed', qrDataUrl: undefined, message: '该微信已绑定，无需重复连接。' };
      return true;
    }
    if (res.status === 'confirmed') {
      await this.opts.onConfirmed(res);
      this.state = {
        provider: 'weixin',
        sessionId: '',
        status: 'confirmed',
        botId: res.ilink_bot_id,
        message: '微信已扫码连接成功，可以直接发消息对话了。',
      };
      return true;
    }
    this.state = { ...this.state, status: 'expired', qrDataUrl: undefined, message: '二维码已过期，请点击重新扫码' };
    return true;
  }
}
