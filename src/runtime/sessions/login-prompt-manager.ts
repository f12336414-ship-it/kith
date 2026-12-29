import { randomUUID } from 'node:crypto';
import { DEFAULT_CHAT_SCOPE, normalizeScopeId } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type {
  BrowserLauncherPort, BrowserSessionCoordinatorPort, HumanBrowserLease, NotifierPort, SecretsPort, SettingsPort,
} from '../../contracts/ports.js';
import type { LoginCompleteInput, LoginRequestInput, LoginRequestRecord, LoginResolveResult } from '../../contracts/runtime-types.js';
import {
  formatBoundSitesSummary, markSiteVerifiedInSettings, matchesLoginEntry, parseHttpUrl, toSecretPrefix,
} from './login-prompt-helpers.js';

export { formatBoundSitesSummary };

interface PendingEntry {
  browser: BrowserLauncherPort;
  record: LoginRequestRecord;
  taskId?: string;
  humanLease?: HumanBrowserLease;
  waiters: Array<(res: LoginResolveResult) => void>;
  timer?: ReturnType<typeof setTimeout>;
  completing?: boolean;
  launching?: Promise<void>;
}

export class LoginPromptManager {
  private readonly pending = new Map<string, PendingEntry>();
  private probeSiteLoggedIn?: (browser: BrowserLauncherPort, siteUrl: string) => Promise<string | null>;

  constructor(
    private readonly browser: BrowserLauncherPort | ((scope: string) => BrowserLauncherPort),
    private readonly secrets: SecretsPort,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly onUnawaitedComplete?: (record: LoginRequestRecord, result: LoginResolveResult) => void,
    private readonly settings?: SettingsPort,
    private readonly hasLoginWaiter?: (site: string) => boolean,
    private readonly coordinator?: BrowserSessionCoordinatorPort
  ) {}

  setSessionProbe(probe: (browser: BrowserLauncherPort, siteUrl: string) => Promise<string | null>): void {
    this.probeSiteLoggedIn = probe;
  }

  private resolveMatching(
    match: { origin?: string; secretPrefix?: string; site?: string },
    method: 'browser' | 'credentials',
    note: string,
    excludeId?: string
  ): number {
    let count = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.record.id === excludeId || !matchesLoginEntry(entry.record, match)) continue;
      count++;
      this.finish(entry, {
        requestId: entry.record.id, status: 'completed', method,
        browserConnected: method === 'browser', savedSecretKeys: [], message: note,
      });
    }
    return count;
  }

  hasPendingForTask(taskId: string): boolean { return [...this.pending.values()].some((e) => e.taskId === taskId); }
  cancelForTask(taskId: string): number {
    let n = 0;
    for (const e of [...this.pending.values()]) { if (e.taskId === taskId) { this.cancel(e.record.id); n++; } }
    return n;
  }
  browserFor(id: string): BrowserLauncherPort {
    const entry = this.pending.get(id);
    if (!entry) throw new Error('登录请求已关闭');
    return entry.browser;
  }
  getSessionContext(id: string): {
    browser: BrowserLauncherPort; ownerId: string; desiredUrl: string; targetId?: string; onTargetBound: (targetId: string) => void;
  } {
    const entry = this.pending.get(id);
    if (!entry) throw new Error('登录请求已关闭');
    return {
      browser: entry.browser, ownerId: id, desiredUrl: entry.record.url, targetId: entry.record.browserTargetId,
      onTargetBound: (targetId: string) => {
        if (entry.record.browserTargetId && entry.record.browserTargetId !== targetId) entry.humanLease?.unpinTarget(entry.record.browserTargetId);
        entry.record.browserTargetId = targetId;
        entry.humanLease?.pinTarget(targetId);
      },
    };
  }
  listPending(): LoginRequestRecord[] { return [...this.pending.values()].map((e) => ({ ...e.record })); }

  async request(input: LoginRequestInput): Promise<LoginResolveResult> {
    const parsed = parseHttpUrl(input.url);
    const scopeId = normalizeScopeId(input.scopeId ?? DEFAULT_CHAT_SCOPE);
    const siteName = input.site.trim() || parsed.hostname;
    const secretPrefix = toSecretPrefix(input.site, parsed, input.secretPrefix);
    const resolvedBrowser = typeof this.browser === 'function' ? this.browser(scopeId) : this.browser;
    if (input.skipIfLoggedIn && this.probeSiteLoggedIn) {
      const matched = await this.probeSiteLoggedIn(resolvedBrowser, parsed.toString()).catch(() => null);
      if (matched) {
        markSiteVerifiedInSettings(this.settings, {
          id: 'probe', scopeId, site: siteName, url: parsed.toString(), reason: '',
          secretPrefix, cdpUrl: resolvedBrowser.cdpUrl, browserReady: true,
          browserMessage: '', status: 'completed', createdAt: new Date().toISOString(),
        });
        return {
          requestId: `already_${randomUUID().slice(0, 8)}`, status: 'completed', method: 'browser',
          browserConnected: true, savedSecretKeys: [],
          message: `检测到 ${siteName} 在内置浏览器中已有有效登录态 (${matched})，无需重复弹窗登录，请刷新或切换目标页面继续操作。`,
        };
      }
    }
    let entry = [...this.pending.values()].find((e) =>
      e.record.scopeId === scopeId && new URL(e.record.url).origin === parsed.origin
    ) ?? (scopeId === DEFAULT_CHAT_SCOPE ? [...this.pending.values()].find((e) =>
      matchesLoginEntry(e.record, { origin: parsed.origin, secretPrefix: input.secretPrefix, site: input.site })
    ) : undefined);
    const created = !entry;
    if (!entry) {
      const record: LoginRequestRecord = {
        id: `login_${randomUUID().slice(0, 8)}`, scopeId,
        site: siteName, url: parsed.toString(),
        reason: input.reason.trim() || '需要完成网站登录后继续操作',
        secretPrefix, cdpUrl: resolvedBrowser.cdpUrl, browserReady: false, status: 'pending',
        browserMessage: '点击「重连 / 切换页面」打开目标站点，或填写可选凭据。',
        createdAt: new Date().toISOString(),
      };
      const humanLease = this.coordinator?.acquireHumanLease({
        ownerId: record.id, cdpUrl: resolvedBrowser.cdpUrl, profileName: resolvedBrowser.profileName, skipLock: Boolean(input.taskId),
      });
      entry = { record, browser: resolvedBrowser, taskId: input.taskId, humanLease, waiters: [] };
      this.pending.set(record.id, entry);
    } else if (input.taskId) {
      entry.taskId = input.taskId;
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
        if (launch.targetId) entry.humanLease?.pinTarget(launch.targetId);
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
      const fields: Array<[string | undefined, string]> = [[input.username, 'USERNAME'], [input.password, 'PASSWORD'], [input.cookie, 'COOKIE']];
      const saved: Array<{ key: string; prior?: string }> = [];
      try {
        for (const [raw, suffix] of fields) {
          const val = raw?.trim();
          if (!val) continue;
          const key = `${entry.record.secretPrefix}_${suffix}`;
          saved.push({ key, prior: this.secrets.get(key) }); this.secrets.set(key, val);
        }
        if (!browserConnected && saved.length === 0) throw new Error('请在内置浏览器完成登录，或提供登录凭据。');
        markSiteVerifiedInSettings(this.settings, entry.record);
      } catch (err) {
        for (const { key, prior } of saved.reverse()) { try { if (prior === undefined) this.secrets.remove(key); else this.secrets.set(key, prior); } catch {} }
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

  private finish(entry: PendingEntry, result: LoginResolveResult & { status: 'completed' | 'cancelled' | 'timed_out' }): void {
    const { id, site, url, scopeId } = entry.record;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.humanLease?.release();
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
