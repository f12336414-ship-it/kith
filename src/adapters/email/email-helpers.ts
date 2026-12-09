import type { FetchMessageObject, MessageAddressObject, MessageStructureObject } from 'imapflow';
import {
  detectEmailProviderByAddress,
  getEmailProviderPreset,
  isEmailProviderId,
  isValidEmailAddress,
  normalizeMailPort,
  sanitizeMailHost,
} from '../../contracts/email-presets.js';
import type {
  EmailAccountConfig,
  EmailAccountSummary,
  EmailMessageSummary,
  EmailProviderId,
  EmailTestInput,
} from '../../contracts/email-types.js';
import type { SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type { ImapClientLike } from './email-client-factory.js';

export function maskEmailSecret(val: string): string {
  if (val.length <= 6) return '******';
  return `${val.slice(0, 3)}...${val.slice(-3)}`;
}

export function formatEnvelopeAddresses(list?: MessageAddressObject[]): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    const addr = item.address?.trim();
    if (!addr) continue;
    out.push(item.name ? `${item.name.trim()} <${addr}>` : addr);
  }
  return out;
}

function hasAttachmentNode(node?: MessageStructureObject): boolean {
  if (!node) return false;
  if (node.disposition?.toLowerCase() === 'attachment' || Boolean(node.dispositionParameters?.filename)) {
    return true;
  }
  return Array.isArray(node.childNodes) && node.childNodes.some((child) => hasAttachmentNode(child));
}

export function summarizeFetchedMessage(folder: string, msg: FetchMessageObject): EmailMessageSummary {
  const env = msg.envelope;
  return {
    uid: msg.uid,
    folder,
    subject: env?.subject?.trim() || '(无主题)',
    from: formatEnvelopeAddresses(env?.from)[0] || '',
    to: formatEnvelopeAddresses(env?.to),
    date: env?.date instanceof Date ? env.date.toISOString() : undefined,
    seen: msg.flags ? msg.flags.has('\\Seen') : false,
    hasAttachments: hasAttachmentNode(msg.bodyStructure),
  };
}

export function formatMailErrorHint(rawMsg: string): string | undefined {
  const lower = rawMsg.toLowerCase();
  if (lower.includes('unsafe login')) {
    return '网易邮箱拦截了未识别客户端或未开启 IMAP/SMTP 的登录，请确认已开启 IMAP/SMTP 服务并使用授权密码。';
  }
  if (lower.includes('535') || lower.includes('auth') || lower.includes('credentials') || lower.includes('invalid login')) {
    return '账号或授权码校验失败：QQ / 163 / Gmail 等邮箱需使用「IMAP/SMTP 授权码 / 应用专用密码」，而非网页登录密码。';
  }
  if (lower.includes('etimedout') || lower.includes('econnrefused') || lower.includes('enotfound') || lower.includes('timeout')) {
    return '网络超时或无法连接邮件服务器，请核对主机名/端口，或为 Gmail/海外邮箱勾选「通过代理连接」。';
  }
  if (lower.includes('certificate') || lower.includes('wrong version number') || lower.includes('ssl')) {
    return 'TLS/SSL 握手失败，请核对端口与 SSL 开关（993/465 通常开启 SSL，587 通常关闭直连 SSL 使用 STARTTLS）。';
  }
  return undefined;
}

export function sanitizeRecipients(list: string[] | undefined, fieldName: string): string[] {
  if (!list) return [];
  const cleaned: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const addr = item.trim();
    if (!addr) continue;
    if (/[\r\n]/.test(addr) || !isValidEmailAddress(addr)) {
      throw new Error(`Invalid email address in '${fieldName}': ${addr}`);
    }
    cleaned.push(addr);
  }
  return cleaned;
}

export async function closeImapQuietly(client: ImapClientLike): Promise<void> {
  try {
    await client.logout();
  } catch {
    try {
      client.close();
    } catch {}
  }
}

export function toAccountSummary(acc: EmailAccountConfig, secrets: SecretsPort): EmailAccountSummary {
  const secretVal = secrets.get(acc.secretKey)?.trim() || '';
  return {
    id: acc.id,
    label: acc.label,
    email: acc.email,
    provider: acc.provider,
    isDefault: acc.isDefault,
    hasPassword: Boolean(secretVal),
    ...(secretVal ? { maskedPassword: maskEmailSecret(secretVal) } : {}),
    ...(acc.useProxy ? { useProxy: true } : {}),
    ...(acc.lastVerifiedAt ? { lastVerifiedAt: acc.lastVerifiedAt } : {}),
    ...(acc.note ? { note: acc.note } : {}),
  };
}

export function resolveTestCandidate(
  input: EmailTestInput,
  settings: SettingsPort,
  secrets: SecretsPort
): { config: EmailAccountConfig; password?: string } {
  const saved = input.accountId
    ? (settings.get().emails ?? []).find((a) => a.id === input.accountId)
    : undefined;
  if (input.accountId && !saved) throw new Error(`未找到要测试的邮箱 (${input.accountId})`);
  const raw = { ...saved, ...(input.account ?? {}) };
  if (!isValidEmailAddress(raw.email)) throw new Error('请输入有效的邮箱地址后再测试');
  const email = raw.email.trim().toLowerCase();
  const detected = detectEmailProviderByAddress(email);
  const provider: EmailProviderId = isEmailProviderId(raw.provider) ? raw.provider : (detected?.id ?? 'custom');
  const preset = getEmailProviderPreset(provider) ?? detected;
  const imapHost = sanitizeMailHost(raw.imapHost) || preset?.imapHost || '';
  const smtpHost = sanitizeMailHost(raw.smtpHost) || preset?.smtpHost || '';
  if (!imapHost || !smtpHost) throw new Error('请填写有效的 IMAP 与 SMTP 服务器主机名');

  const config: EmailAccountConfig = {
    id: saved?.id || 'draft',
    label: (typeof raw.label === 'string' && raw.label.trim()) || email,
    email,
    ...(typeof raw.username === 'string' && raw.username.trim() ? { username: raw.username.trim() } : {}),
    provider,
    imapHost,
    imapPort: normalizeMailPort(raw.imapPort, preset?.imapPort ?? 993),
    imapSecure: raw.imapSecure !== undefined ? Boolean(raw.imapSecure) : (preset?.imapSecure ?? true),
    smtpHost,
    smtpPort: normalizeMailPort(raw.smtpPort, preset?.smtpPort ?? 465),
    smtpSecure: raw.smtpSecure !== undefined ? Boolean(raw.smtpSecure) : (preset?.smtpSecure ?? true),
    secretKey: saved?.secretKey || 'EMAIL_DRAFT_PASSWORD',
    isDefault: Boolean(raw.isDefault),
    ...(raw.useProxy ? { useProxy: true } : {}),
  };
  const password = input.password?.trim() || (saved ? secrets.get(saved.secretKey)?.trim() : undefined);
  return { config, password };
}
