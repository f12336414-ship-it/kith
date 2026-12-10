import crypto from 'node:crypto';
import type { ConnectionTestResult, QqBotConfig } from '../../contracts/settings-types.js';

export const DEFAULT_QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
export const QQ_PROD_API_BASE = 'https://api.sgroup.qq.com';
export const QQ_SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com';
export const QQ_INTENT_GROUP_AND_C2C = 1 << 25;

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const TRUNCATION_FOOTER = '\n...[完整内容请查看 Kith Web UI]';

export interface QqTarget {
  kind: 'c2c' | 'group';
  id: string;
}

export interface QqBotClientOptions {
  getConfig: () => QqBotConfig;
  getSecret: () => string;
  tokenUrl?: string;
  apiBaseOverride?: string;
  fetchImpl?: typeof fetch;
}

export function deriveEd25519Keys(secret: string): { privateKey: crypto.KeyObject; publicKey: crypto.KeyObject } {
  const unit = Buffer.from(secret, 'utf8');
  if (unit.length === 0) throw new Error('QQBot AppSecret cannot be empty.');
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < 32) {
    chunks.push(unit);
    total += unit.length;
  }
  const seed = Buffer.concat(chunks).subarray(0, 32);
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
}

export function signQqWebhookChallenge(secret: string, eventTs: string, plainToken: string): string {
  const { privateKey } = deriveEd25519Keys(secret);
  return crypto.sign(null, Buffer.from(`${eventTs}${plainToken}`, 'utf8'), privateKey).toString('hex');
}

export function verifyQqWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  signatureHex: string
): boolean {
  const cleanSecret = secret.trim();
  const cleanTs = timestamp.trim();
  const cleanSig = signatureHex.trim();
  if (!cleanSecret || !cleanTs || !/^[0-9a-fA-F]{128}$/.test(cleanSig)) return false;
  try {
    const { publicKey } = deriveEd25519Keys(cleanSecret);
    return crypto.verify(
      null,
      Buffer.from(`${cleanTs}${rawBody}`, 'utf8'),
      publicKey,
      Buffer.from(cleanSig, 'hex')
    );
  } catch {
    return false;
  }
}

export function splitQqText(text: string, maxChunkChars = 1500, maxChunks = 4): string[] {
  const clean = text.trim();
  if (!clean) return [];
  const limit = Math.max(80, maxChunkChars);
  const chunks: string[] = [];
  let pos = 0;
  while (pos < clean.length && chunks.length < maxChunks) {
    if (clean.length - pos <= limit) {
      chunks.push(clean.slice(pos).trim());
      pos = clean.length;
      break;
    }
    const slice = clean.slice(pos, pos + limit);
    const lastNl = slice.lastIndexOf('\n');
    const cut = lastNl > Math.floor(limit * 0.4) ? lastNl : limit;
    chunks.push(clean.slice(pos, pos + cut).trimEnd());
    pos += cut;
    while (pos < clean.length && (clean[pos] === '\n' || clean[pos] === '\r')) pos += 1;
  }
  if (pos < clean.length && chunks.length > 0) {
    const idx = chunks.length - 1;
    const room = Math.max(0, limit - TRUNCATION_FOOTER.length);
    chunks[idx] = `${chunks[idx].slice(0, room).trimEnd()}${TRUNCATION_FOOTER}`;
  }
  return chunks.filter(Boolean);
}

export class QqBotClient {
  private readonly tokenUrl: string;
  private readonly fetchFn: typeof fetch;
  private cachedToken?: { key: string; token: string; expiresAtMs: number };
  private inflightToken?: Promise<string>;

  constructor(private readonly opts: QqBotClientOptions) {
    this.tokenUrl = opts.tokenUrl ?? DEFAULT_QQ_TOKEN_URL;
    this.fetchFn = opts.fetchImpl ?? fetch;
  }

  getApiBase(): string {
    if (this.opts.apiBaseOverride) return this.opts.apiBaseOverride.replace(/\/+$/, '');
    return this.opts.getConfig().sandbox ? QQ_SANDBOX_API_BASE : QQ_PROD_API_BASE;
  }

  invalidateToken(): void {
    this.cachedToken = undefined;
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const appId = this.opts.getConfig().appId.trim();
    const secret = this.opts.getSecret().trim();
    if (!appId || !secret) throw new Error('QQBot AppID 或 AppSecret 未配置。');

    const credHash = crypto.createHash('sha256').update(`${appId}:${secret}`).digest('hex');
    if (!forceRefresh && this.cachedToken?.key === credHash && Date.now() < this.cachedToken.expiresAtMs) {
      return this.cachedToken.token;
    }
    if (!forceRefresh && this.inflightToken) return this.inflightToken;

    const job = (async () => {
      const res = await this.fetchFn(this.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId, clientSecret: secret }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || (typeof data.code === 'number' && data.code !== 0) || typeof data.access_token !== 'string' || !data.access_token) {
        const reason = typeof data.message === 'string' ? data.message : `HTTP ${res.status}`;
        throw new Error(`获取 QQBot access_token 失败: ${reason}`);
      }
      const ttlSec = Math.max(120, Number(data.expires_in) || 7200);
      this.cachedToken = {
        key: credHash,
        token: data.access_token,
        expiresAtMs: Date.now() + Math.max(60, ttlSec - 60) * 1000,
      };
      return data.access_token;
    })();

    this.inflightToken = job;
    try {
      return await job;
    } finally {
      if (this.inflightToken === job) this.inflightToken = undefined;
    }
  }

  async getGatewayUrl(): Promise<string> {
    const token = await this.getAccessToken();
    const res = await this.fetchFn(`${this.getApiBase()}/gateway`, {
      method: 'GET',
      headers: { Authorization: `QQBot ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof data.url !== 'string' || !data.url) {
      const reason = typeof data.message === 'string' ? data.message : `HTTP ${res.status}`;
      throw new Error(`获取 QQBot Gateway 地址失败: ${reason}`);
    }
    return data.url;
  }

  async sendText(target: QqTarget, content: string, msgId?: string, msgSeq?: number): Promise<void> {
    const token = await this.getAccessToken();
    const pathPart =
      target.kind === 'group'
        ? `/v2/groups/${encodeURIComponent(target.id)}/messages`
        : `/v2/users/${encodeURIComponent(target.id)}/messages`;
    const body: Record<string, unknown> = { content, msg_type: 0 };
    if (msgId) {
      body.msg_id = msgId;
      body.msg_seq = msgSeq ?? 1;
    }
    const res = await this.fetchFn(`${this.getApiBase()}${pathPart}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `QQBot ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const code = data.code !== undefined ? ` code=${data.code}` : '';
      const msg = typeof data.message === 'string' ? data.message : `HTTP ${res.status}`;
      throw new Error(`发送 QQ 消息失败 (${target.kind}${code}): ${msg}`);
    }
  }

  async testConnection(): Promise<ConnectionTestResult> {
    const startedAt = Date.now();
    const cfg = this.opts.getConfig();
    if (!cfg.appId.trim() || !this.opts.getSecret().trim()) {
      return {
        ok: false,
        engine: 'qqbot',
        latencyMs: 0,
        detail: '尚未填写 AppID 或 QQBOT_APP_SECRET。',
        actionHint: '请在 QQ 开放平台获取 AppID 与 AppSecret 后填写并重试。',
      };
    }
    try {
      await this.getAccessToken(true);
      const gwUrl = await this.getGatewayUrl();
      const latencyMs = Date.now() - startedAt;
      const modeText = cfg.mode === 'webhook' ? 'Webhook 回调模式' : 'WebSocket 长连接模式';
      return {
        ok: true,
        engine: 'qqbot',
        latencyMs,
        detail: `凭证有效（${modeText}${cfg.sandbox ? ' · 沙箱' : ''}），网关可达: ${gwUrl}`,
      };
    } catch (err) {
      return {
        ok: false,
        engine: 'qqbot',
        latencyMs: Date.now() - startedAt,
        detail: err instanceof Error ? err.message : String(err),
        actionHint: '请核对 AppID / AppSecret、公网出站网络以及 QQ 开放平台 IP 白名单。',
      };
    }
  }
}

export function extractQqInbound(
  eventType: string,
  d: Record<string, unknown>,
  allowGroupAt: boolean
): { target: QqTarget; senderId: string; promptText: string } | null {
  const author = (d.author ?? {}) as Record<string, unknown>;
  const raw = typeof d.content === 'string' ? d.content : '';
  if (eventType === 'C2C_MESSAGE_CREATE') {
    const senderId = String(author.user_openid ?? author.id ?? '').trim();
    return senderId ? { target: { kind: 'c2c', id: senderId }, senderId, promptText: raw.trim() } : null;
  }
  if (eventType === 'GROUP_AT_MESSAGE_CREATE' && allowGroupAt) {
    const groupId = String(d.group_openid ?? d.group_id ?? '').trim();
    const senderId = String(author.member_openid ?? author.user_openid ?? author.id ?? '').trim();
    const promptText = raw.replace(/<@![^>]+>/g, '').trim();
    return groupId && senderId ? { target: { kind: 'group', id: groupId }, senderId, promptText } : null;
  }
  return null;
}

export function extractQqFriendAdd(eventType: string, d: Record<string, unknown>): string | null {
  if (eventType !== 'FRIEND_ADD') return null;
  const openId = String(d.openid ?? d.user_openid ?? '').trim();
  return openId || null;
}

export const FALLBACK_QQ_CONFIG: QqBotConfig = {
  enabled: false,
  mode: 'websocket',
  appId: '',
  appSecretName: 'QQBOT_APP_SECRET',
  sandbox: false,
  allowedOpenIds: [],
  allowGroupAt: false,
  notifyEnabled: true,
};
