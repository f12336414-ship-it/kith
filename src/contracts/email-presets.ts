import type { EmailProviderId, EmailProviderPreset } from './email-types.js';

export const EMAIL_PROVIDER_PRESETS: readonly EmailProviderPreset[] = [
  {
    id: 'qq',
    label: 'QQ 邮箱 / Foxmail',
    domains: ['qq.com', 'vip.qq.com', 'foxmail.com'],
    imapHost: 'imap.qq.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.qq.com',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '请到 QQ 邮箱网页版 → 设置 → 账号 → 开启 IMAP/SMTP 服务并生成 16 位授权码（勿填 QQ 登录密码）。',
  },
  {
    id: '163',
    label: '163 网易邮箱',
    domains: ['163.com'],
    imapHost: 'imap.163.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.163.com',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '请到网易 163 邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 服务并新增授权密码。',
  },
  {
    id: '126',
    label: '126 网易邮箱',
    domains: ['126.com'],
    imapHost: 'imap.126.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.126.com',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '请到网易 126 邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 并生成授权密码。',
  },
  {
    id: 'yeah',
    label: 'Yeah.net 邮箱',
    domains: ['yeah.net'],
    imapHost: 'imap.yeah.net',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.yeah.net',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '请到 yeah.net 邮箱 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 并生成授权密码。',
  },
  {
    id: 'gmail',
    label: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '需先开启 Google 账号两步验证，再生成 16 位「应用专用密码 (App Password)」，国内网络建议勾选代理。',
    defaultUseProxy: true,
  },
  {
    id: 'outlook',
    label: 'Outlook / Hotmail',
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    smtpSecure: false,
    authHint: '使用微软账号密码或应用专用密码；若微软个人版关闭了基础密码认证，企业邮箱建议改用企业邮配置。',
  },
  {
    id: 'icloud',
    label: 'iCloud 邮箱',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    smtpSecure: false,
    authHint: '需在 Apple ID 管理页生成 iCloud「App 专用密码」作为 IMAP/SMTP 密码。',
  },
  {
    id: 'exmail_qq',
    label: '腾讯企业邮',
    domains: [],
    imapHost: 'imap.exmail.qq.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.exmail.qq.com',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '使用企业邮箱完整地址与客户端专用密码（若开启安全登录需在微信/企业微信生成专用密码）。',
  },
  {
    id: 'aliyun',
    label: '阿里云邮箱',
    domains: ['aliyun.com'],
    imapHost: 'imap.aliyun.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.aliyun.com',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '请确认阿里云邮箱已开启 IMAP/SMTP，必要时使用邮箱安全设置中的第三方客户端密码。',
  },
  {
    id: 'alimail',
    label: '阿里企业邮',
    domains: [],
    imapHost: 'imap.qiye.aliyun.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.qiye.aliyun.com',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '请使用阿里企业邮箱完整账号，若开启安全认证请在邮箱设置中生成三方客户端安全密码。',
  },
  {
    id: 'feishu',
    label: '飞书企业邮',
    domains: [],
    imapHost: 'imap.feishu.cn',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.feishu.cn',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '请在飞书客户端「邮箱设置 → 三方客户端」生成专用密码。',
  },
  {
    id: 'custom',
    label: '自定义 IMAP / SMTP',
    domains: [],
    imapHost: '',
    imapPort: 993,
    imapSecure: true,
    smtpHost: '',
    smtpPort: 465,
    smtpSecure: true,
    authHint: '手动填写任意自建或企业邮箱的 IMAP 与 SMTP 服务器主机、端口及加密方式。',
  },
];

export function getEmailProviderPreset(id?: string): EmailProviderPreset | undefined {
  if (!id) return undefined;
  return EMAIL_PROVIDER_PRESETS.find((p) => p.id === id);
}

export function detectEmailProviderByAddress(email: string): EmailProviderPreset | undefined {
  const at = email.lastIndexOf('@');
  if (at <= 0) return undefined;
  const domain = email.slice(at + 1).trim().toLowerCase();
  if (!domain) return undefined;
  return EMAIL_PROVIDER_PRESETS.find((p) => p.domains.includes(domain));
}

export function isEmailProviderId(val: unknown): val is EmailProviderId {
  return typeof val === 'string' && EMAIL_PROVIDER_PRESETS.some((p) => p.id === val);
}

const SIMPLE_EMAIL_RE = /^[^\s@<>()[\]\\,;:\x00-\x1f\x7f]+@[^\s@<>()[\]\\,;:\x00-\x1f\x7f.]+\.[^\s@<>()[\]\\,;:\x00-\x1f\x7f]+$/;

export function isValidEmailAddress(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return trimmed.length > 3 && trimmed.length <= 254 && SIMPLE_EMAIL_RE.test(trimmed);
}

export function sanitizeMailHost(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const host = raw.trim().toLowerCase();
  if (!host || host.length > 253) return '';
  if (host.startsWith('-') || /[\s/:\\?#\x00-\x1f\x7f]/.test(host)) return '';
  if (!/^[a-z0-9.-]+$/.test(host) || host.includes('..') || !host.includes('.')) return '';
  return host;
}

export function normalizeMailPort(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}
