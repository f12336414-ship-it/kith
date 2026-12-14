import { targetsLocalControl } from '../kernel/local-control.js';
import { randomUUID } from 'node:crypto';
import { DEFAULT_CHAT_SCOPE, normalizeScopeId } from '../contracts/context-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type { BrowserLauncherPort, NotifierPort, SecretsPort, SettingsPort } from '../contracts/ports.js';
import type { LoginCompleteInput, LoginRequestInput, LoginRequestRecord, LoginResolveResult } from '../contracts/runtime-types.js';
import type { SiteBinding } from '../contracts/settings-types.js';

export function formatBoundSitesSummary(sites: SiteBinding[], hasSecret: (key: string) => boolean): string {
  if (!sites.length) return 'none';
  return sites.map((s) => {
    const hasCred = ['TOKEN', 'COOKIE', 'PASSWORD'].some((suf) => hasSecret(`${s.secretPrefix}_${suf}`));
    return `${s.name}[${s.authMode}]=${s.url}${hasCred ? '(已存凭据)' : s.lastVerifiedAt ? '(已浏览器登录)' : '(待登录)'}`;
  }).join('; ');
}

interface PendingEntry {
  browser: BrowserLauncherPort;
  record: LoginRequestRecord;
  waiters: Array<(res: LoginResolveResult) => void>;
  timer?: ReturnType<typeof setTimeout>;
  completing?: boolean;
  launching?: Promise<void>;
}

function toSecretPrefix(site: string, parsedUrl: URL, override?: string): string {
  const raw = (override?.trim() || site.trim() || parsedUrl.hostname.split('.')[0] || 'SITE').toUpperCase();
  const cleaned = raw.replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
  if (cleaned) return cleaned;
  const hostSlug = parsedUrl.hostname.split('.')[0]?.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24);
  return hostSlug || 'SITE';
}

function parseHttpUrl(raw: string): URL {
  const parsed = new URL(raw.trim());
  if (targetsLocalControl(parsed.href)) throw new Error('管理端口不可作为登录地址');
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported login URL protocol: ${parsed.protocol}`);
  }
  return parsed;
}

export class LoginPromptManager {
  private readonly pending = new Map<string, PendingEntry>();

  constructor(
    private readonly browser: BrowserLauncherPort | ((scope: string) => BrowserLauncherPort),
    private readonly secrets: SecretsPort,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly onUnawaitedComplete?: (record: LoginRequestRecord, result: LoginResolveResult) => void,
    private readonly settings?: SettingsPort,
    private readonly hasLoginWaiter?: (site: string) => boolean
  ) {}

  private matchesEntry(record: LoginRequestRecord, match: { origin?: string; secretPrefix?: string; site?: string }): boolean {
    if (match.origin) { try { if (new URL(record.url).origin === match.origin) return true; } catch {} }
    if (match.secretPrefix && record.secretPrefix === match.secretPrefix) return true;
    const s = match.site?.trim().toLowerCase();
    return Boolean(s && (record.site.toLowerCase().includes(s) || s.includes(record.site.toLowerCase())));
  }

  private resolveMatching(
    match: { origin?: string; secretPrefix?: string; site?: string },
    method: 'browser' | 'credentials',
    note: string,
    excludeId?: string
  ): number {
    let count = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.record.id === excludeId || !this.matchesEntry(entry.record, match)) continue;
      count++;
      this.finish(entry, {
        requestId: entry.record.id, status: 'completed', method,
        browserConnected: method === 'browser', savedSecretKeys: [], message: note,
      });
    }
    return count;
  }

  browserFor(id: string): BrowserLauncherPort {
    const entry = this.pending.get(id);
    if (!entry) throw new Error('登录请求已关闭');
    return entry.browser;
  }

  listPending(): LoginRequestRecord[] {
    return [...this.pending.values()].map((e) => ({ ...e.record }));
  }

  async request(input: LoginRequestInput): Promise<LoginResolveResult> {
    const parsed = parseHttpUrl(input.url);
    const scopeId = normalizeScopeId(input.scopeId ?? DEFAULT_CHAT_SCOPE);
    let entry = [...this.pending.values()].find((e) =>
      e.record.scopeId === scopeId && new URL(e.record.url).origin === parsed.origin
    ) ?? (scopeId === DEFAULT_CHAT_SCOPE ? [...this.pending.values()].find((e) =>
      this.matchesEntry(e.record, { origin: parsed.origin, secretPrefix: input.secretPrefix, site: input.site })
    ) : undefined);
    const created = !entry;
    if (!entry) {
      const browser = typeof this.browser === 'function' ? this.browser(scopeId) : this.browser;
      const record: LoginRequestRecord = {
        id: `login_${randomUUID().slice(0, 8)}`, scopeId,
        site: input.site.trim() || parsed.hostname, url: parsed.toString(),
        reason: input.reason.trim() || '需要完成网站登录后继续操作',
        secretPrefix: toSecretPrefix(input.site, parsed, input.secretPrefix),
        cdpUrl: browser.cdpUrl, browserReady: false, status: 'pending',
        browserMessage: '点击「重连 / 切换页面」打开目标站点，或填写可选凭据。',
        createdAt: new Date().toISOString(),
      };
      entry = { record, browser, waiters: [] };
      this.pending.set(record.id, entry);
    }
    const { record } = entry;
    const waited = input.waitForCompletion ? this.waitForEntry(entry, input.timeoutMs) : undefined;
    if (input.autoLaunch !== false && !record.browserReady) await this.launch(entry);
    if (!this.pending.has(record.id)) return waited ?? { requestId: record.id, status: 'cancelled', message: '登录请求已关闭' };
    if (created) {
      this.eventBus.emit('login.requested', { ...record });
      void this.notifier.notify(`需要登录 ${record.site}`, record.reason, 'urgent').catch(() => undefined);
    }
    return waited ?? {
      requestId: record.id, status: 'pending', browserReady: record.browserReady,
      message: `等待用户完成 ${record.site} 登录确认。`,
    };
  }

  private launch(entry: PendingEntry): Promise<void> {
    if (!entry.launching) {
      entry.launching = entry.browser.openUrl(entry.record.url).then((launch) => {
        entry.record.browserReady = launch.launched;
        entry.record.browserMessage = launch.message;
        entry.record.browserTargetId = launch.targetId;
      }, () => {
        entry.record.browserReady = false;
        entry.record.browserTargetId = undefined;
        entry.record.browserMessage = '打不开目标网站，请重连内置浏览器。';
      }).finally(() => { entry.launching = undefined; });
    }
    return entry.launching;
  }

  async relaunchBrowser(id: string): Promise<LoginRequestRecord | null> {
    const entry = this.pending.get(id);
    if (!entry) return null;
    await this.launch(entry);
    return this.pending.get(id) === entry ? { ...entry.record } : null;
  }

  async complete(id: string, input: LoginCompleteInput): Promise<LoginResolveResult | null> {
    const entry = this.pending.get(id);
    if (!entry) return null;
    if (entry.completing) throw new Error('正在确认同一个登录请求，请稍候。');
    entry.completing = true;
    try {
      const browserConnected = await entry.browser.isRunning();
      if (this.pending.get(id) !== entry) return null;
      const fields: Array<[string | undefined, string]> = [
        [input.username, 'USERNAME'], [input.password, 'PASSWORD'], [input.cookie, 'COOKIE'],
      ];
      const saved: Array<{ key: string; prior?: string }> = [];
      try {
        for (const [raw, suffix] of fields) {
          const val = raw?.trim();
          if (!val) continue;
          const key = `${entry.record.secretPrefix}_${suffix}`;
          saved.push({ key, prior: this.secrets.get(key) });
          this.secrets.set(key, val);
        }
        if (!browserConnected && saved.length === 0) throw new Error('请在内置浏览器完成登录，或提供登录凭据。');
        this.markSiteVerified(entry.record);
      } catch (err) {
        for (const { key, prior } of saved.reverse()) {
          try {
            if (prior === undefined) this.secrets.remove(key);
            else this.secrets.set(key, prior);
          } catch {}
        }
        throw err;
      }
      const result = {
        requestId: id, status: 'completed' as const, method: saved.length > 0 ? 'credentials' as const : 'browser' as const,
        browserConnected, savedSecretKeys: saved.map(({ key }) => key), note: input.note?.trim() || undefined,
        message: `${entry.record.site} 登录已完成`,
      };
      this.finish(entry, result);
      let origin = '';
      try { origin = new URL(entry.record.url).origin; } catch {}
      this.resolveMatching({ origin, secretPrefix: entry.record.secretPrefix, site: entry.record.site }, result.method, result.message, id);
      return result;
    } finally {
      entry.completing = false;
    }
  }

  private markSiteVerified(record: LoginRequestRecord): void {
    if (!this.settings) return;
    const origin = new URL(record.url).origin;
    const nowIso = new Date().toISOString();
    let changed = false;
    const sites = (this.settings.get().sites ?? []).map((site) => {
      if (site.secretPrefix !== record.secretPrefix && new URL(site.url).origin !== origin) return site;
      changed = true;
      return { ...site, lastVerifiedAt: nowIso };
    });
    if (changed) this.settings.update({ sites });
  }

  private finish(entry: PendingEntry, result: LoginResolveResult & { status: 'completed' | 'cancelled' | 'timed_out' }): void {
    const { id, site, url, scopeId } = entry.record;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    const waiters = entry.waiters.splice(0);
    for (const resolve of waiters) resolve(result);
    this.eventBus.emit('login.resolved', {
      id, site, url, scopeId, status: result.status, method: result.method,
      savedSecretKeys: result.savedSecretKeys, browserConnected: result.browserConnected,
      awaited: waiters.length > 0,
    });
    if (result.status === 'completed' && waiters.length === 0) this.onUnawaitedComplete?.({ ...entry.record }, result);
  }

  syncVerifiedSites(items: ReadonlyArray<{ name: string; url: string; loggedIn: boolean; status: string }>): string[] {
    const resolvedSites: string[] = [];
    for (const item of items) {
      if (!item.loggedIn) continue;
      let origin = '';
      try { origin = new URL(item.url).origin; } catch {}
      const method = item.status === 'token_configured' ? 'credentials' : 'browser';
      const resolved = this.resolveMatching({ origin, site: item.name }, method, `${item.name} 登录状态已核验有效`);
      if (resolved > 0 || this.hasLoginWaiter?.(item.name)) {
        resolvedSites.push(item.name);
        if (resolved === 0) {
          this.eventBus.emit('login.resolved', {
            id: `sync_${randomUUID().slice(0, 8)}`, site: item.name, url: item.url, scopeId: DEFAULT_CHAT_SCOPE,
            status: 'completed', method, savedSecretKeys: [], browserConnected: method === 'browser', awaited: false,
          });
        }
      }
    }
    return resolvedSites;
  }

  syncSecretSaved(secretKey: string): boolean {
    const sites = this.settings?.get().sites ?? [];
    const matched = sites.find((s) =>
      secretKey === `${s.secretPrefix}_TOKEN` || secretKey === `${s.secretPrefix}_COOKIE`
      || (s.authMode === 'token' && secretKey === `${s.secretPrefix}_PASSWORD`)
    );
    if (!matched) return false;
    let origin = '';
    try { origin = new URL(matched.url).origin; } catch {}
    const resolved = this.resolveMatching({ origin, secretPrefix: matched.secretPrefix, site: matched.name }, 'credentials', `已保存 ${matched.name} 凭据`);
    if (resolved > 0 || this.hasLoginWaiter?.(matched.name)) {
      if (resolved === 0) {
        this.eventBus.emit('login.resolved', {
          id: `sec_${randomUUID().slice(0, 8)}`, site: matched.name, url: matched.url, scopeId: DEFAULT_CHAT_SCOPE,
          status: 'completed', method: 'credentials', savedSecretKeys: [secretKey], browserConnected: false, awaited: false,
        });
      }
      return true;
    }
    return false;
  }

  cancel(id: string): LoginRequestRecord | null {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.finish(entry, { requestId: id, status: 'cancelled', message: '用户取消了登录' });
    return { ...entry.record, status: 'cancelled' };
  }

  dispose(): void {
    for (const id of [...this.pending.keys()]) this.cancel(id);
  }

  private waitForEntry(entry: PendingEntry, timeoutMs?: number): Promise<LoginResolveResult> {
    if (!entry.timer) {
      const ms = Math.min(Math.max(timeoutMs ?? 600_000, 1000), 1_800_000);
      entry.timer = setTimeout(() => {
        if (!this.pending.has(entry.record.id)) return;
        this.finish(entry, {
          requestId: entry.record.id,
          status: 'timed_out',
          browserConnected: false,
          message: '等待用户登录超时',
        });
      }, ms);
      entry.timer.unref();
    }
    return new Promise<LoginResolveResult>((resolve) => {
      entry.waiters.push(resolve);
    });
  }
}
