import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CdpSessionClient } from './cdp-session.js';

const SENTINEL_NAME = '__kith_profile';
const SENTINEL_DOMAIN = 'profile.kith.invalid';
const SENTINEL_URL = 'https://profile.kith.invalid/';
const SENTINEL_FILE = '.kith-profile-id';
const SENTINEL_RE = /^[a-f0-9]{64}$/;

interface CdpCookie {
  name?: unknown;
  domain?: unknown;
  value?: unknown;
}

function sentinelMatch(actual: string, expected: string): boolean {
  if (!SENTINEL_RE.test(actual) || !SENTINEL_RE.test(expected)) return false;
  return timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'));
}

function hasSentinelCookie(cookies: unknown, expected: string): boolean {
  if (!Array.isArray(cookies)) return false;
  for (const item of cookies) {
    if (!item || typeof item !== 'object') continue;
    const c = item as CdpCookie;
    const domain = typeof c.domain === 'string' ? c.domain.replace(/^\./, '').toLowerCase() : '';
    if (c.name === SENTINEL_NAME && domain === SENTINEL_DOMAIN && typeof c.value === 'string') {
      if (sentinelMatch(c.value, expected)) return true;
    }
  }
  return false;
}

/** Read a saved profile sentinel without mutating the directory. */
export function readProfileSentinel(profileDir: string): string | null {
  try {
    const value = fs.readFileSync(path.join(profileDir, SENTINEL_FILE), 'utf8').trim();
    return SENTINEL_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** Return the persistent profile sentinel, generating one atomically if missing. */
export function ensureProfileSentinel(profileDir: string): string {
  const existing = readProfileSentinel(profileDir);
  if (existing) return existing;
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const file = path.join(profileDir, SENTINEL_FILE);
  const candidate = randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(file, `${candidate}\n`, { flag: 'wx', mode: 0o600 });
    return candidate;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const reread = readProfileSentinel(profileDir);
      if (reread) return reread;
    }
    throw err;
  }
}

/** Parse and validate the browser-level CDP WebSocket URL from `/json/version`. */
export async function resolveBrowserWsUrl(response: Response): Promise<string | null> {
  try {
    const body = await response.json() as { webSocketDebuggerUrl?: unknown };
    if (typeof body?.webSocketDebuggerUrl !== 'string') return null;
    const parsed = new URL(body.webSocketDebuggerUrl);
    if (!parsed.pathname.startsWith('/devtools/browser/')) return null;
    const wsOrigin = new URL(response.url).origin.replace(/^http:/, 'ws:');
    return `${wsOrigin}${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/** Confirm an attached browser holds this profile's random sentinel cookie. */
export async function verifyProfile(wsUrl: string, expectedSentinel: string): Promise<boolean> {
  try {
    const client = await CdpSessionClient.connect(wsUrl);
    try {
      const res = await client.send('Storage.getCookies', {}) as { cookies?: unknown } | undefined;
      return hasSentinelCookie(res?.cookies, expectedSentinel);
    } finally {
      client.close();
    }
  } catch {
    return false;
  }
}

/** Persist and immediately verify the sentinel cookie on a newly launched profile. */
export async function stampProfile(wsUrl: string, expectedSentinel: string): Promise<boolean> {
  try {
    const client = await CdpSessionClient.connect(wsUrl);
    try {
      await client.send('Storage.setCookies', {
        cookies: [{
          name: SENTINEL_NAME,
          value: expectedSentinel,
          url: SENTINEL_URL,
          secure: true,
          httpOnly: true,
          expires: Math.floor(Date.now() / 1000) + 315_360_000,
        }],
      });
      const res = await client.send('Storage.getCookies', {}) as { cookies?: unknown } | undefined;
      return hasSentinelCookie(res?.cookies, expectedSentinel);
    } finally {
      client.close();
    }
  } catch {
    return false;
  }
}

export async function listCdpPageTabs(cdpUrl: string): Promise<Array<{ id: string; url: string }>> {
  const res = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error('无法读取内置浏览器标签页');
  const raw = (await res.json()) as Array<{ id?: unknown; type?: unknown; url?: unknown }>;
  return raw
    .filter((t) => t.type === 'page' && typeof t.id === 'string' && t.id.length > 0)
    .map((t) => ({ id: String(t.id), url: typeof t.url === 'string' ? t.url : '' }));
}

async function closeCdpTab(cdpUrl: string, targetId: string): Promise<boolean> {
  try {
    const res = await fetch(`${cdpUrl}/json/close/${encodeURIComponent(targetId)}`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

const TWO_LEVEL_TLDS = new Set(['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'co.uk', 'org.uk', 'co.jp', 'com.hk', 'com.tw']);
const AUTH_SUBDOMAIN_RE = /^(?:passport|login|auth|sso|accounts|signin|id)\./;

function registrableHost(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host || host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const tail2 = parts.slice(-2).join('.');
  return TWO_LEVEL_TLDS.has(tail2) && parts.length >= 3 ? parts.slice(-3).join('.') : tail2;
}

export function sameSiteDomain(urlA: string, urlB: string): boolean {
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    if ((a.protocol !== 'http:' && a.protocol !== 'https:') || (b.protocol !== 'http:' && b.protocol !== 'https:')) return false;
    return registrableHost(a.hostname) === registrableHost(b.hostname);
  } catch {
    return false;
  }
}

export async function pruneCdpTabs(
  cdpUrl: string,
  opts?: { baselineIds?: ReadonlySet<string>; maxIdleTabs?: number; protectedIds?: ReadonlySet<string> }
): Promise<{ closed: number; remaining: number }> {
  let tabs: Array<{ id: string; url: string }>;
  try { tabs = await listCdpPageTabs(cdpUrl); } catch { return { closed: 0, remaining: 0 }; }
  if (tabs.length <= 1) return { closed: 0, remaining: tabs.length };

  const protectedIds = opts?.protectedIds;
  const cap = Math.max(1, opts?.maxIdleTabs ?? 2);
  const seen = new Set<string>();
  const toClose: string[] = [];
  const kept: Array<{ id: string; url: string }> = [];

  for (const tab of tabs) {
    if (protectedIds?.has(tab.id)) {
      if (tab.url && tab.url !== 'about:blank') seen.add(tab.url);
      kept.push(tab);
      continue;
    }
    const isTaskTab = Boolean(opts?.baselineIds && !opts.baselineIds.has(tab.id));
    const isBlank = !tab.url || tab.url === 'about:blank';
    const isDup = !isBlank && seen.has(tab.url);
    if (isTaskTab || isDup) { toClose.push(tab.id); continue; }
    if (!isBlank) seen.add(tab.url);
    kept.push(tab);
  }
  if (kept.length === 0 && toClose.length > 0) {
    const rescue = toClose.shift()!;
    kept.push(tabs.find((t) => t.id === rescue)!);
  }
  const disposable = kept.filter((t) => !protectedIds?.has(t.id));
  const disposableCap = Math.max(protectedIds?.size ? 0 : 1, cap - (kept.length - disposable.length));
  if (disposable.length > disposableCap) {
    const blanks = disposable.filter((t) => !t.url || t.url === 'about:blank');
    const nonBlanks = disposable.filter((t) => t.url && t.url !== 'about:blank');
    const ordered = [...blanks, ...nonBlanks];
    for (const extra of ordered.slice(0, disposable.length - disposableCap)) toClose.push(extra.id);
  }
  let closed = 0;
  for (const id of toClose) {
    if (await closeCdpTab(cdpUrl, id)) closed++;
  }
  return { closed, remaining: Math.max(1, tabs.length - closed) };
}

export async function beginCdpTabLease(
  cdpUrl: string,
  maxIdleTabs = 2,
  getProtectedIds?: () => ReadonlySet<string>
): Promise<() => Promise<void>> {
  let baselineIds = new Set<string>();
  try { baselineIds = new Set((await listCdpPageTabs(cdpUrl)).map((t) => t.id)); } catch {}
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await pruneCdpTabs(cdpUrl, { baselineIds, maxIdleTabs, protectedIds: getProtectedIds?.() }).catch(() => undefined);
  };
}

/** Focus an existing CDP page matching `safeUrl` (exact URL or protected/auth same-site tab), or open a new tab. */
export async function openOrFocusCdpTab(
  cdpUrl: string,
  safeUrl: string,
  opts?: { protectedIds?: ReadonlySet<string>; preferredTargetId?: string }
): Promise<string> {
  const tabs = await listCdpPageTabs(cdpUrl);
  const protectedIds = opts?.protectedIds;
  const match =
    tabs.find((t) => t.url === safeUrl) ??
    (opts?.preferredTargetId ? tabs.find((t) => t.id === opts.preferredTargetId && sameSiteDomain(t.url, safeUrl)) : undefined) ??
    (protectedIds?.size ? tabs.find((t) => protectedIds.has(t.id) && sameSiteDomain(t.url, safeUrl)) : undefined) ??
    tabs.find((t) => {
      try {
        return AUTH_SUBDOMAIN_RE.test(new URL(t.url).hostname.toLowerCase()) && sameSiteDomain(t.url, safeUrl);
      } catch { return false; }
    });
  if (match?.id) {
    const res = await fetch(`${cdpUrl}/json/activate/${encodeURIComponent(match.id)}`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) return match.id;
  }
  if (tabs.length >= 6) await pruneCdpTabs(cdpUrl, { maxIdleTabs: 4, protectedIds }).catch(() => undefined);

  const url = `${cdpUrl}/json/new?${encodeURIComponent(safeUrl)}`;
  let res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(3000) });
  if (res.status === 405) res = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error('内置浏览器打不开指定网址');
  const tab = (await res.json()) as { id?: string };
  if (!tab.id) throw new Error('内置浏览器未返回目标标签');
  return tab.id;
}
