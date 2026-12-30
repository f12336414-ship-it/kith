export type BrowserScopeBlockCode =
  | 'invalid_url'
  | 'explicit_deny'
  | 'write_method_blocked'
  | 'out_of_scope_redirect'
  | 'cross_site_redirect'
  | 'auth_redirect'
  | 'sensitive_redirect';

export type ReadNavigationDecision =
  | { allowed: true }
  | { allowed: false; code: BrowserScopeBlockCode; reason: string };

export class GoalBrowserScopeError extends Error {
  constructor(readonly code: BrowserScopeBlockCode, message: string) {
    super(message);
    this.name = 'GoalBrowserScopeError';
  }
}

export class GoalBrowserNavigationError extends Error {
  constructor(readonly errorText: string, message: string) {
    super(message);
    this.name = 'GoalBrowserNavigationError';
  }
}

const TWO_PART_SUFFIXES = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'co.uk', 'org.uk', 'ac.uk', 'co.jp', 'ne.jp', 'or.jp',
  'com.hk', 'com.tw', 'com.au', 'com.sg',
  // Multi-tenant public hosting suffixes: sibling subdomains belong to different tenants.
  'github.io', 'gitlab.io', 'pages.dev', 'vercel.app', 'netlify.app',
  'herokuapp.com', 'appspot.com', 'amazonaws.com', 'cloudfront.net',
  'azurewebsites.net', 'web.app', 'firebaseapp.com', 'workers.dev',
  'blogspot.com', 'wordpress.com', 'tumblr.com',
]);

const AUTH_SUBDOMAIN_LABELS = new Set([
  'passport', 'login', 'signin', 'sign-in', 'sso', 'auth', 'oauth', 'accounts', 'id',
]);

const SENSITIVE_SUBDOMAIN_LABELS = new Set([
  'pay', 'payment', 'payments', 'billing', 'wallet', 'checkout', 'cashier',
  'bank', 'security', 'account', 'myaccount', 'vault', 'secret', 'secrets',
  'token', 'tokens', 'apikey', 'credentials', 'admin', 'console',
]);

const AUTH_PATH_RE = /^\/(?:oauth|sso|login|signin|sign-in|passport\/login|account\/login|auth\/login|i\/flow\/login)(?:\/|$)/i;
const SENSITIVE_PATH_RE = /^\/(?:billing|payment|payments|checkout|wallet|cashier|security|password|tokens|api-keys|credentials|account\/settings|settings\/security|settings\/tokens|user-center\/account)(?:\/|$)/i;

const BENIGN_FETCH_RACE_RE = /Invalid InterceptionId|Cannot find request|No resource with given identifier|InterceptionId/i;
export const MAX_LINK_PATTERN_LEN = 120;

/** Reject regex patterns that exceed length, fail compilation, use backreferences, or nest quantifiers/alternations under repetition. */
export function isSafeLinkPattern(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_LINK_PATTERN_LEN) return false;
  try { new RegExp(pattern); } catch { return false; }
  const stack: Array<{ hasQuant: boolean; hasAlt: boolean }> = [{ hasQuant: false, hasAlt: false }];
  let inClass = false, lastWasQuant = false;
  let closedGroup: { hasQuant: boolean; hasAlt: boolean } | null = null;
  const reset = () => { lastWasQuant = false; closedGroup = null; };
  const applyQuant = (repeating: boolean, idx: number) => {
    if (lastWasQuant || (closedGroup && repeating && (closedGroup.hasQuant || closedGroup.hasAlt))) return -1;
    stack[stack.length - 1].hasQuant = true;
    lastWasQuant = true;
    closedGroup = null;
    return pattern[idx + 1] === '?' ? idx + 1 : idx;
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (i + 1 >= pattern.length || (!inClass && /[1-9]/.test(pattern[++i]))) return false;
      reset(); continue;
    }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') {
      inClass = true;
      reset();
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuant: false, hasAlt: false });
      if (pattern[i + 1] === '?') {
        const p2 = pattern[i + 2];
        if (p2 === ':' || p2 === '=' || p2 === '!') i += 2;
        else if (p2 === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) i += 3;
        else if (p2 === '<') {
          const close = pattern.indexOf('>', i + 3);
          if (close < 0) return false;
          i = close;
        }
      }
      reset(); continue;
    }
    if (ch === ')') {
      if (stack.length <= 1) return false;
      const popped = stack.pop()!;
      if (popped.hasQuant) stack[stack.length - 1].hasQuant = true;
      closedGroup = popped;
      lastWasQuant = false; continue;
    }
    if (ch === '|') {
      stack[stack.length - 1].hasAlt = true;
      reset();
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      const nextIdx = applyQuant(ch !== '?', i);
      if (nextIdx < 0) return false;
      i = nextIdx; continue;
    }
    if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
      if (m) {
        const min = Number(m[1]), max = m[2] === undefined ? min : (m[2] === '' ? Infinity : Number(m[2]));
        if (max < min) return false;
        const nextIdx = applyQuant(max > 1 || m[2] === '', i + m[0].length - 1);
        if (nextIdx < 0) return false;
        i = nextIdx; continue;
      }
    }
    reset();
  }
  return !inClass && stack.length === 1;
}

export function registrableDomain(host: string): string | null {
  const h = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) {
    return null;
  }
  const parts = h.split('.');
  if (parts.length < 2) return null;
  if (parts.length === 2 && TWO_PART_SUFFIXES.has(h)) return null;
  if (parts.length >= 3 && TWO_PART_SUFFIXES.has(parts.slice(-2).join('.'))) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

/** Return true when two non-local DNS hosts share the same registrable root domain. */
export function sameSiteHost(hostA: string, hostB: string): boolean {
  const rootA = registrableDomain(hostA), rootB = registrableDomain(hostB);
  return !!rootA && rootA === rootB;
}

/** Return true when a CDP Fetch.continueRequest/failRequest failure is only a benign cancelled-request race. */
export function isBenignFetchRaceError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return BENIGN_FETCH_RACE_RE.test(msg);
}

function summarizeUrl(u: URL): string {
  return `${u.origin}${u.pathname}`.slice(0, 200);
}

function classifySensitiveSameSiteRedirect(parsed: URL, initialUrl: string): ReadNavigationDecision | null {
  const root = registrableDomain(parsed.hostname);
  const hostLower = parsed.hostname.toLowerCase();
  const prefix = root && hostLower.endsWith('.' + root) ? hostLower.slice(0, -(root.length + 1)) : '';
  const labels = prefix ? prefix.split('.').filter(Boolean) : [];
  if (labels.some((l) => AUTH_SUBDOMAIN_LABELS.has(l)) || AUTH_PATH_RE.test(parsed.pathname)) {
    return {
      allowed: false,
      code: 'auth_redirect',
      reason: `页面重定向至登录或认证页 ${summarizeUrl(parsed)}（原始地址 ${initialUrl}），需要登录态或单独授权`,
    };
  }
  if (labels.some((l) => SENSITIVE_SUBDOMAIN_LABELS.has(l)) || SENSITIVE_PATH_RE.test(parsed.pathname)) {
    return {
      allowed: false,
      code: 'sensitive_redirect',
      reason: `已拦截跳转至敏感页面 ${summarizeUrl(parsed)}（原始地址 ${initialUrl}），只读浏览不会自动访问账号、支付或安全页面`,
    };
  }
  return null;
}

/**
 * Evaluate whether a read-only GET main-document navigation or redirect target is permitted.
 * - Initial URL and explicitly authorized Goal targets are permitted (unless explicitly denied).
 * - Non-sensitive HTTPS same-site subdomain redirects (e.g. blog.csdn.net -> rss.csdn.net) are permitted
 *   so routine site routing does not interrupt read-only collection.
 * - Sensitive account/payment/auth subdomains, explicit denies, and cross-site redirects are blocked
 *   with a concrete, human-readable reason.
 */
export function evaluateReadNavigationTarget(
  targetUrl: string,
  options: {
    initialUrl: string;
    profileOrigin: string;
    canReadTarget?: (target: string) => boolean;
    isTargetDenied?: (target: string) => boolean;
  },
): ReadNavigationDecision {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { allowed: false, code: 'invalid_url', reason: `无效的跳转地址：${String(targetUrl).slice(0, 200)}` };
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return { allowed: false, code: 'invalid_url', reason: `不支持或不安全的页面协议或凭据地址：${summarizeUrl(parsed)}` };
  }
  const href = parsed.href;
  if (options.isTargetDenied?.(href) === true) {
    return { allowed: false, code: 'explicit_deny', reason: `目标地址命中明确禁止规则：${summarizeUrl(parsed)}` };
  }
  if (href === options.initialUrl) {
    return { allowed: true };
  }
  if (options.canReadTarget?.(href) === true) {
    return { allowed: true };
  }
  if (parsed.origin === options.profileOrigin) {
    return {
      allowed: false,
      code: 'out_of_scope_redirect',
      reason: `页面跳转至未授权路径 ${summarizeUrl(parsed)}（原始地址 ${options.initialUrl}）`,
    };
  }
  let profileHost = '';
  try {
    profileHost = new URL(options.profileOrigin).hostname;
  } catch {}
  if (parsed.protocol === 'https:' && profileHost && sameSiteHost(parsed.hostname, profileHost)) {
    const sensitive = classifySensitiveSameSiteRedirect(parsed, options.initialUrl);
    if (sensitive) return sensitive;
    return { allowed: true };
  }
  return {
    allowed: false,
    code: 'cross_site_redirect',
    reason: `已拦截跨站重定向：${options.initialUrl} -> ${summarizeUrl(parsed)}（目标域名不在当前目标授权范围内）`,
  };
}
