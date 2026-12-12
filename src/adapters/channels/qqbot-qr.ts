import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { ImQrLoginState } from '../../contracts/settings-types.js';

export const QQ_BIND_BASE = 'https://q.qq.com';
export const QQ_CONNECT_BASE = 'https://q.qq.com/qqbot/openclaw/connect.html';

export interface QqQrBindOptions {
  onBound: (appId: string, appSecret: string) => Promise<void>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  ttlMs?: number;
}

export function generateQqBindKey(): string {
  return crypto.randomBytes(32).toString('base64');
}

export function decryptQqBindSecret(encryptedBase64: string, keyBase64: string): string {
  const key = Buffer.from(keyBase64, 'base64');
  const raw = Buffer.from(encryptedBase64, 'base64');
  if (key.length !== 32 || raw.length < 28) {
    throw new Error('QQBot 密钥密文或密钥长度无效。');
  }
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function buildQqConnectUrl(taskId: string): string {
  return `${QQ_CONNECT_BASE}?task_id=${encodeURIComponent(taskId)}&_wv=2`;
}

export class QqQrBindManager {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private state: ImQrLoginState = { provider: 'qqbot', sessionId: '', status: 'idle', message: '尚未开始扫码绑定' };
  private timer?: ReturnType<typeof setInterval>;
  private activeKey = '';
  private expiresAtMs = 0;
  private polling = false;
  private epoch = 0;

  constructor(private readonly opts: QqQrBindOptions) {
    this.baseUrl = (opts.baseUrl ?? QQ_BIND_BASE).replace(/\/+$/, '');
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  get(): ImQrLoginState {
    return { ...this.state };
  }

  cancel(): { cancelled: boolean } {
    const hadSession = Boolean(this.timer || this.state.status === 'pending' || this.state.status === 'scanned');
    this.clearActive();
    this.state = { provider: 'qqbot', sessionId: '', status: 'idle', message: '已取消扫码绑定' };
    return { cancelled: hadSession };
  }

  dispose(): void {
    this.clearActive();
  }

  async start(): Promise<ImQrLoginState> {
    this.clearActive();
    const myEpoch = ++this.epoch;
    const key = generateQqBindKey();
    const res = await this.fetchFn(`${this.baseUrl}/lite/create_bind_task`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ key }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      retcode?: number;
      msg?: string;
      data?: { task_id?: string };
    };
    if (!res.ok || json.retcode !== 0 || !json.data?.task_id) {
      throw new Error(json.msg || `创建 QQ 绑定二维码失败 (HTTP ${res.status})`);
    }
    if (myEpoch !== this.epoch) return this.get();

    const taskId = json.data.task_id;
    const connectUrl = buildQqConnectUrl(taskId);
    const qrDataUrl = await QRCode.toDataURL(connectUrl, { margin: 2, width: 220 });
    if (myEpoch !== this.epoch) return this.get();
    this.activeKey = key;
    this.expiresAtMs = Date.now() + (this.opts.ttlMs ?? 300_000);
    this.state = {
      provider: 'qqbot',
      sessionId: taskId,
      status: 'pending',
      qrDataUrl,
      connectUrl,
      message: '请使用手机 QQ 扫描二维码完成机器人授权绑定',
    };

    const intervalMs = Math.max(40, this.opts.pollIntervalMs ?? 2000);
    this.timer = setInterval(() => void this.pollOnce(myEpoch, taskId), intervalMs);
    this.timer.unref?.();
    return this.get();
  }

  private async pollOnce(myEpoch: number, taskId: string): Promise<void> {
    if (myEpoch !== this.epoch || this.polling) return;
    if (Date.now() > this.expiresAtMs) {
      this.clearActive();
      this.state = { ...this.state, status: 'expired', qrDataUrl: undefined, message: '二维码已过期，请点击重新扫码' };
      return;
    }

    this.polling = true;
    try {
      const res = await this.fetchFn(`${this.baseUrl}/lite/poll_bind_result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ task_id: taskId }),
        signal: AbortSignal.timeout(8_000),
      });
      if (myEpoch !== this.epoch) return;
      const json = (await res.json().catch(() => ({}))) as {
        retcode?: number;
        data?: { status?: number; bot_appid?: unknown; bot_encrypt_secret?: string };
      };
      if (myEpoch !== this.epoch || !res.ok || json.retcode !== 0) return;

      const status = json.data?.status ?? 0;
      if (status === 1 && this.state.status === 'pending') {
        this.state = { ...this.state, status: 'scanned', message: '已在手机端确认，正在获取机器人凭证...' };
      } else if (status === 2) {
        const appId = String(json.data?.bot_appid ?? '').trim();
        const enc = json.data?.bot_encrypt_secret ?? '';
        if (!appId || !enc) {
          this.clearActive();
          this.state = { ...this.state, status: 'error', qrDataUrl: undefined, message: '绑定返回缺少 AppID 或加密密钥' };
          return;
        }
        const key = this.activeKey;
        this.clearActive();
        const applyingEpoch = this.epoch;
        try {
          const secret = decryptQqBindSecret(enc, key);
          await this.opts.onBound(appId, secret);
          if (this.epoch !== applyingEpoch) return;
          this.state = {
            provider: 'qqbot',
            sessionId: taskId,
            status: 'confirmed',
            botId: appId,
            message: '机器人已绑定，请在设置中生成 QQ 私聊配对码。',
          };
        } catch {
          if (this.epoch !== applyingEpoch) return;
          this.state = {
            provider: 'qqbot', sessionId: taskId, status: 'error',
            message: 'QQ 已确认，但本机保存绑定失败。请检查工作区配置可写后重新扫码。',
          };
        }
      } else if (status === 3) {
        this.clearActive();
        this.state = { ...this.state, status: 'expired', qrDataUrl: undefined, message: '二维码已过期，请点击重新扫码' };
      }
    } catch {
      // Transient poll failure ignored until next tick or TTL expiry.
    } finally {
      this.polling = false;
    }
  }

  private clearActive(): void {
    this.epoch += 1;
    this.activeKey = '';
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
