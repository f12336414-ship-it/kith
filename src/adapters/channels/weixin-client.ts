import crypto from 'node:crypto';

export const DEFAULT_WEIXIN_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const DEFAULT_WEIXIN_BOT_TYPE = '3';
export const WEIXIN_APP_ID = 'bot';
export const WEIXIN_CHANNEL_VERSION = '2.4.10';
export const WEIXIN_CLIENT_VERSION = (2 << 16) | (4 << 8) | 10;
export const WEIXIN_STALE_TOKEN_ERRCODE = -14;

export interface WeixinQrCodeResp {
  qrcode: string;
  qrcode_img_content: string;
}

export interface WeixinQrStatusResp {
  status: 'wait' | 'scaned' | 'confirmed' | 'expired' | 'scaned_but_redirect' | 'need_verifycode' | 'verify_code_blocked' | 'binded_redirect';
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

export interface WeixinUpdatesResp {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: Array<Record<string, unknown>>;
  get_updates_buf?: string;
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id']);

export function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), 'utf8').toString('base64');
}

export function buildCommonWeixinHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': WEIXIN_APP_ID,
    'iLink-App-ClientVersion': String(WEIXIN_CLIENT_VERSION),
  };
}

export function buildWeixinHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    ...buildCommonWeixinHeaders(),
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

export function resolveWeixinRedirectUrl(rawHost: string, allowCustomHosts = false): string | null {
  const host = rawHost.trim().toLowerCase();
  if (!host || /[\s/@?#:[\]]/.test(host)) return null;
  if (!allowCustomHosts && host !== 'weixin.qq.com' && !host.endsWith('.weixin.qq.com')) return null;
  return `https://${host}`;
}

export function parseWeixinJson<T>(rawText: string): T {
  let out = '';
  let i = 0;
  while (i < rawText.length) {
    if (rawText[i] !== '"') {
      out += rawText[i++];
      continue;
    }
    const start = i++;
    while (i < rawText.length) {
      if (rawText[i] === '\\' && i + 1 < rawText.length) {
        i += 2;
        continue;
      }
      if (rawText[i] === '"') {
        i += 1;
        break;
      }
      i += 1;
    }
    const strTok = rawText.slice(start, i);
    out += strTok;
    let key = '';
    try {
      key = String(JSON.parse(strTok));
    } catch {
      continue;
    }
    if (!LOSSLESS_ID_FIELDS.has(key)) continue;
    let ws = i;
    while (ws < rawText.length && /\s/.test(rawText[ws])) ws += 1;
    if (rawText[ws] !== ':') continue;
    let vs = ws + 1;
    while (vs < rawText.length && /\s/.test(rawText[vs])) vs += 1;
    const digitStart = vs;
    while (vs < rawText.length && rawText[vs] >= '0' && rawText[vs] <= '9') vs += 1;
    if (vs > digitStart) {
      let after = vs;
      while (after < rawText.length && /\s/.test(rawText[after])) after += 1;
      const ch = rawText[after];
      if (ch === ',' || ch === '}' || ch === ']' || ch === undefined) {
        out += `${rawText.slice(i, digitStart)}"${rawText.slice(digitStart, vs)}"`;
        i = vs;
      }
    }
  }
  return JSON.parse(out) as T;
}

export function extractWeixinInbound(
  msg: Record<string, unknown>
): { msgId: string; fromUserId: string; contextToken?: string; text: string } | null {
  const fromUserId = typeof msg.from_user_id === 'string' ? msg.from_user_id.trim() : '';
  if (!fromUserId || msg.message_type === 2) return null;
  if (msg.message_type !== undefined && msg.message_type !== 1) return null;
  const items = Array.isArray(msg.item_list) ? (msg.item_list as Array<Record<string, unknown>>) : [];
  const text = items
    .map((item) => (item?.type === 1 && item.text_item && typeof (item.text_item as Record<string, unknown>).text === 'string' ? (item.text_item as Record<string, unknown>).text as string : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  if (!text) return null;
  const contextToken = typeof msg.context_token === 'string' && msg.context_token.trim() ? msg.context_token.trim() : undefined;
  const rawId = msg.message_id ?? msg.msg_id ?? msg.svr_id ?? msg.client_id ?? '';
  return { msgId: String(rawId || ''), fromUserId, contextToken, text };
}

function combineTimeoutSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = () => timeoutCtrl.abort();
  if (external?.aborted) onAbort();
  else external?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: timeoutCtrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

export class WeixinClient {
  private readonly fetchFn: typeof fetch;
  private readonly baseInfo = { channel_version: WEIXIN_CHANNEL_VERSION, bot_agent: 'Kith/0.1.0' };

  constructor(fetchImpl?: typeof fetch) {
    this.fetchFn = fetchImpl ?? fetch;
  }

  async fetchQrCode(baseUrl: string, localTokenList: string[] = []): Promise<WeixinQrCodeResp> {
    const endpoint = `${baseUrl.replace(/\/+$/, '')}/ilink/bot/get_bot_qrcode?bot_type=${DEFAULT_WEIXIN_BOT_TYPE}`;
    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      headers: buildWeixinHeaders(),
      body: JSON.stringify({ local_token_list: localTokenList }),
      signal: AbortSignal.timeout(15_000),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`获取微信二维码失败 (${res.status}): ${raw.slice(0, 120)}`);
    const data = JSON.parse(raw) as Partial<WeixinQrCodeResp>;
    if (!data.qrcode || !data.qrcode_img_content) throw new Error('微信接口未返回有效二维码。');
    return { qrcode: data.qrcode, qrcode_img_content: data.qrcode_img_content };
  }

  async pollQrStatus(
    baseUrl: string,
    qrcode: string,
    verifyCode?: string,
    signal?: AbortSignal,
    timeoutMs = 35_000
  ): Promise<WeixinQrStatusResp> {
    const qs = `qrcode=${encodeURIComponent(qrcode)}${verifyCode ? `&verify_code=${encodeURIComponent(verifyCode)}` : ''}`;
    const url = `${baseUrl.replace(/\/+$/, '')}/ilink/bot/get_qrcode_status?${qs}`;
    const { signal: combined, cleanup } = combineTimeoutSignal(timeoutMs, signal);
    try {
      const res = await this.fetchFn(url, { method: 'GET', headers: buildCommonWeixinHeaders(), signal: combined });
      const raw = await res.text();
      if (!res.ok) return { status: 'wait' };
      return JSON.parse(raw) as WeixinQrStatusResp;
    } catch (err) {
      if (signal?.aborted) throw err;
      return { status: 'wait' };
    } finally {
      cleanup();
    }
  }

  async getUpdates(
    baseUrl: string,
    token: string,
    getUpdatesBuf: string,
    signal?: AbortSignal,
    timeoutMs = 35_000
  ): Promise<WeixinUpdatesResp> {
    const url = `${baseUrl.replace(/\/+$/, '')}/ilink/bot/getupdates`;
    const { signal: combined, cleanup } = combineTimeoutSignal(timeoutMs, signal);
    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: buildWeixinHeaders(token),
        body: JSON.stringify({ get_updates_buf: getUpdatesBuf, base_info: this.baseInfo }),
        signal: combined,
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(`getUpdates HTTP ${res.status}: ${raw.slice(0, 120)}`);
      return parseWeixinJson<WeixinUpdatesResp>(raw);
    } catch (err) {
      if (!signal?.aborted && err instanceof Error && err.name === 'AbortError') {
        return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf };
      }
      throw err;
    } finally {
      cleanup();
    }
  }

  async sendText(baseUrl: string, token: string, toUserId: string, text: string, contextToken?: string, clientId?: string): Promise<void> {
    const url = `${baseUrl.replace(/\/+$/, '')}/ilink/bot/sendmessage`;
    const body = {
      msg: {
        from_user_id: '',
        to_user_id: toUserId,
        client_id: clientId ?? `kith-wx-${crypto.randomUUID()}`,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
        ...(contextToken ? { context_token: contextToken } : {}),
      },
      base_info: this.baseInfo,
    };
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: buildWeixinHeaders(token),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`发送微信消息失败 (${res.status}): ${raw.slice(0, 120)}`);
    const parsed = parseWeixinJson<{ ret?: number; errcode?: number; errmsg?: string }>(raw || '{}');
    if (parsed.ret || parsed.errcode) throw new Error(`发送微信消息失败 (code=${parsed.errcode || parsed.ret}): ${parsed.errmsg ?? ''}`);
  }
}
