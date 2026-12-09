import type { ObservabilityUiPort, SecretsPort, SettingsPort } from '../../contracts/ports.js';

function cleanBaseUrl(raw?: string): string {
  return (raw || '').trim().replace(/\/+$/, '');
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost';
}

function sanitizeTargetPath(raw?: string): string {
  const s = (raw || '').trim();
  if (!s.startsWith('/') || s.startsWith('//') || /[\r\n]/.test(s)) return '/';
  return s;
}

export class LangfuseUiAuth implements ObservabilityUiPort {
  constructor(
    private readonly settings: SettingsPort,
    private readonly secrets: SecretsPort
  ) {}

  async createAutoLoginRedirect(
    requestHost?: string,
    targetPath?: string
  ): Promise<{ location: string; setCookies: string[] }> {
    const base = cleanBaseUrl(this.settings.get().observability.langfuseBaseUrl) || 'http://127.0.0.1:3001';
    const baseUrl = new URL(base);
    const safePath = sanitizeTargetPath(targetPath);
    let reqHostname = '';
    if (requestHost) {
      try { reqHostname = new URL(`http://${requestHost}`).hostname; } catch {}
    }
    const redirectUrl = new URL(safePath, baseUrl.origin);
    if (isLoopbackHost(baseUrl.hostname) && reqHostname && isLoopbackHost(reqHostname)) {
      redirectUrl.hostname = reqHostname;
    }
    if (!isLoopbackHost(baseUrl.hostname) || (reqHostname && !isLoopbackHost(reqHostname))) {
      return { location: redirectUrl.toString(), setCookies: [] };
    }
    const email = (this.secrets.get('LANGFUSE_UI_EMAIL') || '').trim();
    const password = (this.secrets.get('LANGFUSE_UI_PASSWORD') || '').trim();
    if (!email || !password) return { location: redirectUrl.toString(), setCookies: [] };

    const upstream = new URL(baseUrl.origin);
    if (upstream.hostname === 'localhost') upstream.hostname = '127.0.0.1';
    const upstreamOrigin = upstream.origin;

    try {
      const csrfRes = await fetch(`${upstreamOrigin}/api/auth/csrf`, { signal: AbortSignal.timeout(4000) });
      if (!csrfRes.ok) return { location: redirectUrl.toString(), setCookies: [] };
      const { csrfToken } = (await csrfRes.json()) as { csrfToken?: string };
      if (!csrfToken) return { location: redirectUrl.toString(), setCookies: [] };
      const cookieHeader = csrfRes.headers.getSetCookie().map((c) => c.split(';', 1)[0]).filter(Boolean).join('; ');
      const loginRes = await fetch(`${upstreamOrigin}/api/auth/callback/credentials`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(4000),
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        },
        body: new URLSearchParams({
          csrfToken,
          email,
          password,
          callbackUrl: redirectUrl.toString(),
          json: 'true',
        }).toString(),
      });
      if (loginRes.status >= 400) return { location: redirectUrl.toString(), setCookies: [] };
      const setCookies = loginRes.headers
        .getSetCookie()
        .filter((c) => /^(?:__Secure-)?next-auth\.session-token(?:=|\.\d+=)/.test(c))
        .map((c) => c.replace(/;\s*Domain=[^;]*/gi, ''));
      return { location: redirectUrl.toString(), setCookies };
    } catch {
      return { location: redirectUrl.toString(), setCookies: [] };
    }
  }
}
