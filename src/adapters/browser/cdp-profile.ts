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

/** Focus an existing CDP page matching `safeUrl`, or open a new tab. */
export async function openOrFocusCdpTab(cdpUrl: string, safeUrl: string): Promise<string> {
  const listRes = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
  if (!listRes.ok) throw new Error('无法读取内置浏览器标签页');
  const tabs = (await listRes.json()) as Array<{ id?: string; type?: string; url?: string }>;
  const match = tabs.find((t) => t.type === 'page' && t.id && t.url === safeUrl);
  if (match?.id) {
    const res = await fetch(`${cdpUrl}/json/activate/${encodeURIComponent(match.id)}`, { signal: AbortSignal.timeout(2000) });
    if (res.ok) return match.id;
  }

  const url = `${cdpUrl}/json/new?${encodeURIComponent(safeUrl)}`;
  let res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(3000) });
  if (res.status === 405) res = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error('内置浏览器打不开指定网址');
  const tab = (await res.json()) as { id?: string };
  if (!tab.id) throw new Error('内置浏览器未返回目标标签');
  return tab.id;
}
