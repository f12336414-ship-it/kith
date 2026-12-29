import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import { ProxyAgent } from 'undici';
import type {
  SecretsPort,
  SettingsPort,
  SiteCredentialAccountSummary,
  SiteCredentialCheckItem,
  SiteCredentialCheckPort,
  SiteCredentialCheckReport,
} from '../../contracts/ports.js';
import type { SiteBinding } from '../../contracts/settings-types.js';

export interface SiteCredentialProbeDeps {
  settings: SettingsPort;
  secrets: SecretsPort;
  getProxyUrl?: () => string | undefined;
  redact?: (text: string) => string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 8000;
const NOTE = 'Server-side read-only verification only; raw tokens are never returned or logged.';
const FALLBACK_SECRET_RE = /\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AIza|kms_g_)[A-Za-z0-9._~+/=-]{8,}/g;

function sanitizeDetail(text: string, token: string, redact?: (value: string) => string): string {
  const withoutToken = token ? text.split(token).join('[REDACTED]') : text;
  const redacted = redact ? redact(withoutToken) : withoutToken.replace(FALLBACK_SECRET_RE, '[REDACTED]');
  return redacted.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function parseScopes(header: string | null): string[] | undefined {
  if (header === null) return undefined;
  return header.split(',').map((s) => s.trim()).filter(Boolean);
}

function parseRateLimitRemaining(header: string | null): number | undefined {
  if (header === null || !header.trim()) return undefined;
  const n = Number.parseInt(header.trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function extractAccount(data: unknown): SiteCredentialAccountSummary | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const row = data as Record<string, unknown>;
  const account: SiteCredentialAccountSummary = {};
  if (typeof row.login === 'string' && row.login.trim()) account.login = row.login.trim();
  if (typeof row.name === 'string' && row.name.trim()) account.name = row.name.trim();
  if (typeof row.id === 'number' || typeof row.id === 'string') account.id = row.id;
  if (typeof row.type === 'string' && row.type.trim()) account.type = row.type.trim();
  return Object.keys(account).length > 0 ? account : undefined;
}

function hostOf(rawUrl: string): string {
  try { return new URL(rawUrl).hostname.toLowerCase(); } catch { return ''; }
}

function matchesSite(site: SiteBinding, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return site.id.toLowerCase() === q
    || site.name.toLowerCase() === q
    || site.secretPrefix.toLowerCase() === q;
}

async function fetchWithOptionalProxy(
  deps: SiteCredentialProbeDeps,
  url: string,
  init: RequestInit,
): Promise<Response> {
  if (deps.fetchFn) return deps.fetchFn(url, init);
  const proxy = deps.getProxyUrl?.()?.trim();
  const dispatcher = proxy ? new ProxyAgent(proxyDriverOptions(proxy)) : undefined;
  try {
    const reqInit: RequestInit & { dispatcher?: ProxyAgent } = dispatcher ? { ...init, dispatcher } : init;
    return await fetch(url, reqInit);
  } finally {
    await dispatcher?.close();
  }
}

async function probeApiUser(
  deps: SiteCredentialProbeDeps,
  base: Omit<SiteCredentialCheckItem, 'status' | 'liveVerified'>,
  token: string,
  endpoint: string,
  headers: Record<string, string>,
  parseGithubHeaders: boolean,
  signal?: AbortSignal,
): Promise<SiteCredentialCheckItem> {
  const timeoutSignal = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetchWithOptionalProxy(deps, endpoint, { method: 'GET', headers, signal: combinedSignal });
    const scopes = parseGithubHeaders ? parseScopes(res.headers.get('x-oauth-scopes')) : undefined;
    const tokenExpiration = parseGithubHeaders
      ? (res.headers.get('github-authentication-token-expiration')?.trim() || null)
      : undefined;
    const rateLimitRemaining = parseGithubHeaders
      ? parseRateLimitRemaining(res.headers.get('x-ratelimit-remaining'))
      : undefined;
    const extraMeta = {
      ...(scopes !== undefined ? { scopes } : {}),
      ...(tokenExpiration !== undefined ? { tokenExpiration } : {}),
      ...(rateLimitRemaining !== undefined ? { rateLimitRemaining } : {}),
    };
    if (res.ok) {
      let body: unknown = null;
      try { body = await res.json(); } catch {}
      const account = extractAccount(body);
      return {
        ...base,
        status: 'valid',
        liveVerified: true,
        statusCode: res.status,
        ...(account ? { account } : {}),
        ...extraMeta,
      };
    }
    const rawBody = await res.text().catch(() => '');
    const detail = rawBody ? sanitizeDetail(rawBody, token, deps.redact) : `HTTP ${res.status}`;
    if (res.status === 401 || res.status === 403) {
      return {
        ...base,
        status: res.status === 401 ? 'invalid_or_expired' : 'forbidden',
        liveVerified: true,
        statusCode: res.status,
        ...extraMeta,
        detail,
      };
    }
    return { ...base, status: 'network_error', liveVerified: false, statusCode: res.status, detail };
  } catch (err) {
    const detail = sanitizeDetail(err instanceof Error ? err.message : String(err), token, deps.redact);
    return { ...base, status: 'network_error', liveVerified: false, detail: detail || 'Request failed' };
  }
}

export function createSiteCredentialProbe(deps: SiteCredentialProbeDeps): SiteCredentialCheckPort {
  return {
    async check(input, signal): Promise<SiteCredentialCheckReport> {
      const checkedAt = new Date().toISOString();
      const sites = deps.settings.get().sites ?? [];
      const query = input?.site?.trim() ?? '';
      const selected = query
        ? sites.filter((s) => matchesSite(s, query))
        : sites.filter((s) => s.authMode === 'token');
      if (query && selected.length === 0) {
        return { checkedAt, items: [], note: 'No matching configured site found.' };
      }
      const items: SiteCredentialCheckItem[] = [];
      for (const site of selected) {
        const secretKey = `${site.secretPrefix}_TOKEN`;
        const token = deps.secrets.get(secretKey)?.trim() ?? '';
        const base = {
          id: site.id, name: site.name, url: site.url, authMode: site.authMode, secretKey,
          configured: Boolean(token),
        };
        if (!token) {
          items.push({ ...base, status: 'not_configured', liveVerified: false });
          continue;
        }
        const host = hostOf(site.url);
        if (site.id === 'github' || host === 'github.com') {
          items.push(await probeApiUser(
            deps, base, token, 'https://api.github.com/user',
            {
              Authorization: `Bearer ${token}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'kith-credential-check',
              'X-GitHub-Api-Version': '2022-11-28',
            },
            true, signal,
          ));
          continue;
        }
        if (site.id === 'gitee' || host === 'gitee.com') {
          items.push(await probeApiUser(
            deps, base, token, 'https://gitee.com/api/v5/user',
            {
              Authorization: `Bearer ${token}`,
              Accept: 'application/json',
              'User-Agent': 'kith-credential-check',
            },
            false, signal,
          ));
          continue;
        }
        items.push({
          ...base, status: 'configured_unverified', liveVerified: false,
          detail: 'Token is stored in Kith secret store; live API check is not implemented for this site.',
        });
      }
      return { checkedAt, items, note: NOTE };
    },
  };
}
