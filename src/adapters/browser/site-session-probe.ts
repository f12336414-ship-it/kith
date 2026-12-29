import { isDeepStrictEqual } from 'node:util';
import type { SecretsPort, SettingsPort } from '../../contracts/ports.js';
import type {
  BrowserLauncherPort,
  SiteBrowserVerifyItem,
  SiteBrowserVerifyReport,
} from '../../contracts/web-ports.js';
import { CdpSessionClient } from './cdp-session.js';

export interface CdpCookieMeta {
  name: string;
  domain: string;
  expires?: number;
  httpOnly?: boolean;
}

const KNOWN_SITE_AUTH_COOKIES: Array<[string, string[]]> = [
  ['x.com', ['auth_token']],
  ['twitter.com', ['auth_token']],
  ['csdn.net', ['UserToken', 'UserName']],
  ['douyin.com', ['sessionid', 'sessionid_ss', 'sid_tt']],
  ['zhihu.com', ['z_c0']],
  ['juejin.cn', ['sessionid', 'sessionid_ss']],
  ['weixin.qq.com', ['slave_sid', 'bizuin']],
  ['xiaohongshu.com', ['web_session']],
  ['toutiao.com', ['sessionid', 'sid_tt']],
  ['cnblogs.com', ['.CNBlogsCookie', '.AspNetCore.Cookies']],
  ['bilibili.com', ['SESSDATA', 'DedeUserID']],
  ['kuaishou.com', ['passToken', 'userId']],
  ['youtube.com', ['SAPISID', '__Secure-3PAPISID', 'SID']],
  ['google.com', ['SAPISID', '__Secure-3PAPISID', 'SID']],
  ['reddit.com', ['reddit_session', 'token_v2']],
  ['segmentfault.com', ['sf_remember']],
  ['jianshu.com', ['remember_user_token']],
  ['medium.com', ['sid', 'uid']],
  ['substack.com', ['substack.sid']],
  ['github.com', ['user_session', '__Host-user_session_same_site']],
  ['gitee.com', ['gitee-session-n', 'oschina_new_user']],
];

const GENERIC_AUTH_COOKIE_RE = /^(auth_?token|session_?id|sess_?id|user_?token|access_?token|remember_?user|sid)$/i;
const GENERIC_HTTPONLY_RE = /(sess|auth|token|sid|login)/i;

function domainMatches(host: string, rawDomain: string): boolean {
  const domain = rawDomain.replace(/^\./, '').toLowerCase();
  if (!domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

function resolveKnownNames(hostname: string): string[] | null {
  for (const [suffix, names] of KNOWN_SITE_AUTH_COOKIES) {
    if (hostname === suffix || hostname.endsWith(`.${suffix}`)) return names;
  }
  return null;
}

/** Match non-expired authentication cookie metadata for a target site URL. */
export function matchSiteAuthCookie(
  siteUrl: string,
  cookies: CdpCookieMeta[],
  nowSec = Date.now() / 1000
): string | null {
  let hostname = '';
  try {
    hostname = new URL(siteUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!hostname) return null;

  const isXHost = hostname === 'x.com' || hostname.endsWith('.x.com');
  const activeForHost = cookies.filter((c) => {
    if (typeof c.expires === 'number' && c.expires > 0 && c.expires <= nowSec) return false;
    return domainMatches(hostname, c.domain) || (isXHost && domainMatches('twitter.com', c.domain));
  });

  const known = resolveKnownNames(hostname);
  if (known) {
    for (const expected of known) {
      if (activeForHost.some((c) => c.name === expected)) return expected;
    }
    return null;
  }

  for (const c of activeForHost) {
    if (GENERIC_AUTH_COOKIE_RE.test(c.name) || (c.httpOnly === true && GENERIC_HTTPONLY_RE.test(c.name))) {
      return c.name;
    }
  }
  return null;
}

function toMetaOnly(raw: unknown): CdpCookieMeta[] {
  if (!Array.isArray(raw)) return [];
  const out: CdpCookieMeta[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (typeof c.name !== 'string' || typeof c.domain !== 'string') continue;
    out.push({
      name: c.name,
      domain: c.domain,
      expires: typeof c.expires === 'number' ? c.expires : undefined,
      httpOnly: typeof c.httpOnly === 'boolean' ? c.httpOnly : undefined,
    });
  }
  return out;
}

async function queryCookiesOnSocket(wsUrl: string, method: 'Storage.getCookies' | 'Network.getAllCookies'): Promise<CdpCookieMeta[] | null> {
  const cdp = await CdpSessionClient.connect(wsUrl);
  try {
    const res = (await cdp.send(method, {})) as { cookies?: unknown[] } | undefined;
    return Array.isArray(res?.cookies) ? toMetaOnly(res.cookies) : null;
  } finally {
    cdp.close();
  }
}

/** Read non-sensitive cookie metadata from running Chrome over CDP without opening tabs. */
async function fetchBrowserCookieMeta(cdpUrl: string): Promise<CdpCookieMeta[] | null> {
  let versionWs = '';
  try {
    const res = await fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { webSocketDebuggerUrl?: string };
    versionWs = typeof body.webSocketDebuggerUrl === 'string' ? body.webSocketDebuggerUrl : '';
  } catch {
    return null;
  }

  if (versionWs) {
    try {
      const cookies = await queryCookiesOnSocket(versionWs, 'Storage.getCookies');
      if (cookies) return cookies;
    } catch {}
  }

  try {
    const listRes = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
    if (!listRes.ok) return null;
    const targets = (await listRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const pageWs = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
    if (!pageWs) return null;
    return await queryCookiesOnSocket(pageWs, 'Network.getAllCookies');
  } catch {
    return null;
  }
}

interface CookieObservation{browserRunning:boolean;cookies:CdpCookieMeta[]|null}
async function verifiedCookies(launcher:BrowserLauncherPort):Promise<CookieObservation>{
  if(launcher.verifiedBrowserWs){
    const ws=await launcher.verifiedBrowserWs();
    if(!ws)return {browserRunning:false,cookies:null};
    let cookies:CdpCookieMeta[]|null=null;
    try{cookies=await queryCookiesOnSocket(ws,'Storage.getCookies');}catch{}
    const browserRunning=await launcher.verifiedBrowserWs()===ws;
    return {browserRunning,cookies:browserRunning?cookies:null};
  }
  if(!await launcher.isRunning())return {browserRunning:false,cookies:null};
  const cookies=await fetchBrowserCookieMeta(launcher.cdpUrl),browserRunning=await launcher.isRunning();
  return {browserRunning,cookies:browserRunning?cookies:null};
}
export async function probeSingleSiteCookie(launcher: BrowserLauncherPort, siteUrl: string): Promise<string | null> {
  const {cookies}=await verifiedCookies(launcher);
  return cookies?matchSiteAuthCookie(siteUrl,cookies):null;
}

/** Probe configured sites against live browser cookies and update stale lastVerifiedAt badges. */
export async function probeBrowserSiteSessions(deps: {
  launcher: BrowserLauncherPort;
  settings: SettingsPort;
  secrets: SecretsPort;
  ensureBrowser?: boolean;
}): Promise<SiteBrowserVerifyReport> {
  if (deps.ensureBrowser !== false && !(await deps.launcher.isRunning())) {
    await deps.launcher.ensureRunning?.();
  }
  const {cookies,browserRunning}=await verifiedCookies(deps.launcher);
  const checkedAt = new Date().toISOString();
  const sites = deps.settings.get().sites ?? [];
  const needsLogin: string[] = [];
  const items: SiteBrowserVerifyItem[] = [];

  const updatedSites = sites.map((site) => {
    const prefix = site.secretPrefix;
    const hasToken = Boolean(deps.secrets.get(`${prefix}_TOKEN`)?.trim());
    const hasCookie = Boolean(deps.secrets.get(`${prefix}_COOKIE`)?.trim());
    if ((site.authMode === 'token' && hasToken) || hasCookie) {
      items.push({ id: site.id, name: site.name, url: site.url, authMode: site.authMode, status: 'token_configured', loggedIn: true });
      return site;
    }
    if (cookies === null) {
      items.push({ id: site.id, name: site.name, url: site.url, authMode: site.authMode, status: browserRunning?'login_unverified':'browser_offline', loggedIn: false });
      return site;
    }
    const matched = matchSiteAuthCookie(site.url, cookies);
    if (matched) {
      items.push({ id: site.id, name: site.name, url: site.url, authMode: site.authMode, status: 'logged_in', loggedIn: true, matchedCookie: matched });
      return { ...site, lastVerifiedAt: checkedAt };
    }
    needsLogin.push(site.name);
    items.push({ id: site.id, name: site.name, url: site.url, authMode: site.authMode, status: 'needs_login', loggedIn: false });
    const { lastVerifiedAt: _stale, ...rest } = site;
    return rest;
  });

  if (cookies !== null && !isDeepStrictEqual(sites, updatedSites)) {
    deps.settings.update({ sites: updatedSites });
  }
  return {browserRunning,loginStateVerified:cookies!==null,checkedAt,items,needsLogin};
}
