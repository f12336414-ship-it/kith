import type { LoginRequestRecord } from '../contracts/runtime-types.js';
import type { SiteBinding } from '../contracts/settings-types.js';
import { targetsLocalControl } from '../kernel/local-control.js';

export function formatBoundSitesSummary(sites: SiteBinding[], hasSecret: (key: string) => boolean): string {
  if (!sites.length) return 'none';
  return sites.map((s) => {
    const hasCred = ['TOKEN', 'COOKIE', 'PASSWORD'].some((suf) => hasSecret(`${s.secretPrefix}_${suf}`));
    return `${s.name}[${s.authMode}]=${s.url}${hasCred ? '(已存凭据)' : s.lastVerifiedAt ? '(已浏览器登录)' : '(待登录)'}`;
  }).join('; ');
}

export function toSecretPrefix(site: string, parsedUrl: URL, override?: string): string {
  const raw = (override?.trim() || site.trim() || parsedUrl.hostname.split('.')[0] || 'SITE').toUpperCase();
  const cleaned = raw.replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  if (cleaned) return cleaned;
  const hostSlug = parsedUrl.hostname.split('.')[0]?.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24);
  return hostSlug || 'SITE';
}

export function parseHttpUrl(raw: string): URL {
  const parsed = new URL(raw.trim());
  if (targetsLocalControl(parsed.href)) throw new Error('管理端口不可作为登录地址');
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported login URL protocol: ${parsed.protocol}`);
  }
  return parsed;
}

export function matchesLoginEntry(
  record: LoginRequestRecord,
  match: { origin?: string; secretPrefix?: string; site?: string }
): boolean {
  if (match.origin) { try { if (new URL(record.url).origin === match.origin) return true; } catch {} }
  if (match.secretPrefix && record.secretPrefix === match.secretPrefix) return true;
  const s = match.site?.trim().toLowerCase();
  return Boolean(s && (record.site.toLowerCase().includes(s) || s.includes(record.site.toLowerCase())));
}
