import { randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { BrowserLauncherPort, NotifierPort, SecretsPort, SettingsPort } from '../contracts/ports.js';
import type {
  LoginCompleteInput,
  LoginRequestInput,
  LoginRequestRecord,
  LoginResolveResult,
} from '../contracts/runtime-types.js';
import type { SiteBinding } from '../contracts/settings-types.js';

export function formatBoundSitesSummary(sites: SiteBinding[], hasSecret: (key: string) => boolean): string {
  if (!sites.length) return 'none';
  return sites
    .map((s) => {
      const hasCred = ['TOKEN', 'COOKIE', 'PASSWORD'].some((suf) => hasSecret(`${s.secretPrefix}_${suf}`));
      const status = hasCred ? '(已存凭据)' : s.lastVerifiedAt ? '(已浏览器登录)' : '(待登录)';
      return `${s.name}[${s.authMode}]=${s.url}${status}`;
    })
    .join('; ');
}

interface PendingEntry {
  record: LoginRequestRecord;
  waiters: Array<(res: LoginResolveResult) => void>;
  timer?: ReturnType<typeof setTimeout>;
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
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported login URL protocol: ${parsed.protocol}`);
  }
  return parsed;
}

export class LoginPromptManager {
  private readonly pending = new Map<string, PendingEntry>();

  constructor(
    private readonly browser: BrowserLauncherPort,
    private readonly secrets: SecretsPort,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly onUnawaitedComplete?: (record: LoginRequestRecord, result: LoginResolveResult) => void,
    private readonly settings?: SettingsPort
  ) {}

  listPending(): LoginRequestRecord[] {
    return [...this.pending.values()].map((e) => ({ ...e.record }));
  }

  async request(input: LoginRequestInput): Promise<LoginResolveResult> {
    const parsed = parseHttpUrl(input.url);
    const existing = [...this.pending.values()].find((e) => {
      try { return new URL(e.record.url).origin === parsed.origin; } catch { return false; }
    });
    if (existing) {
      if (input.autoLaunch !== false && !existing.record.browserReady) {
        const launch = await this.browser.openUrl(parsed.toString());
        existing.record.browserReady = launch.launched;
        existing.record.browserMessage = launch.message;
      }
      if (input.waitForCompletion) return this.waitForEntry(existing, input.timeoutMs);
      return {
        requestId: existing.record.id,
        status: 'pending',
        browserReady: existing.record.browserReady,
        message: `已在 Kith 页面自动弹出 ${existing.record.site} 登录弹窗，等待用户完成确认。`,
      };
    }

    const launch = input.autoLaunch === false
      ? {
          launched: await this.browser.isRunning(),
          alreadyRunning: false,
          cdpUrl: this.browser.cdpUrl,
          message: '点击「打开登录浏览器」后完成登录，或在下方填写可选凭据。',
        }
      : await this.browser.openUrl(parsed.toString());

    const record: LoginRequestRecord = {
      id: `login_${randomUUID().slice(0, 8)}`,
      site: input.site.trim() || parsed.hostname,
      url: parsed.toString(),
      reason: input.reason.trim() || '需要完成网站登录后继续操作',
      secretPrefix: toSecretPrefix(input.site, parsed, input.secretPrefix),
      cdpUrl: launch.cdpUrl,
      browserReady: launch.launched,
      browserMessage: launch.message,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    const entry: PendingEntry = { record, waiters: [] };
    this.pending.set(record.id, entry);
    this.eventBus.emit('login.requested', { ...record });
    void this.notifier.notify(`需要登录 ${record.site}`, record.reason, 'urgent');

    if (input.waitForCompletion) return this.waitForEntry(entry, input.timeoutMs);
    return {
      requestId: record.id,
      status: 'pending',
      browserReady: record.browserReady,
      message: `已在 Kith 页面自动弹出 ${record.site} 登录弹窗，等待用户完成确认。`,
    };
  }

  async relaunchBrowser(id: string): Promise<LoginRequestRecord | null> {
    const entry = this.pending.get(id);
    if (!entry) return null;
    const launch = await this.browser.openUrl(entry.record.url);
    entry.record.browserReady = launch.launched;
    entry.record.browserMessage = launch.message;
    return { ...entry.record };
  }

  async complete(id: string, input: LoginCompleteInput): Promise<LoginResolveResult | null> {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);

    const savedSecretKeys: string[] = [];
    const fields: Array<[string | undefined, string]> = [
      [input.username, 'USERNAME'],
      [input.password, 'PASSWORD'],
      [input.cookie, 'COOKIE'],
    ];
    for (const [raw, suffix] of fields) {
      const val = raw?.trim();
      if (val) {
        const key = `${entry.record.secretPrefix}_${suffix}`;
        this.secrets.set(key, val);
        savedSecretKeys.push(key);
      }
    }

    const browserConnected = await this.browser.isRunning();
    const method: 'browser' | 'credentials' = savedSecretKeys.length > 0 ? 'credentials' : 'browser';
    if (this.settings) {
      const curSites = this.settings.get().sites ?? [];
      const targetOrigin = (() => { try { return new URL(entry.record.url).origin; } catch { return ''; } })();
      const nowIso = new Date().toISOString();
      let changed = false;
      const updated = curSites.map((s) => {
        const sameOrigin = (() => { try { return Boolean(targetOrigin) && new URL(s.url).origin === targetOrigin; } catch { return false; } })();
        if (s.secretPrefix === entry.record.secretPrefix || sameOrigin) {
          changed = true;
          return { ...s, lastVerifiedAt: nowIso };
        }
        return s;
      });
      if (changed) this.settings.update({ sites: updated });
    }
    const result: LoginResolveResult = {
      requestId: id,
      status: 'completed',
      method,
      browserConnected,
      savedSecretKeys,
      note: input.note?.trim() || undefined,
      message: `${entry.record.site} 登录已完成`,
    };

    const waiters = entry.waiters.splice(0);
    const awaited = waiters.length > 0;
    this.eventBus.emit('login.resolved', {
      id,
      site: entry.record.site,
      url: entry.record.url,
      status: 'completed',
      method,
      savedSecretKeys,
      browserConnected,
      awaited,
    });

    for (const resolve of waiters) resolve(result);
    if (!awaited) this.onUnawaitedComplete?.({ ...entry.record }, result);
    return result;
  }

  cancel(id: string): LoginRequestRecord | null {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    const result: LoginResolveResult = { requestId: id, status: 'cancelled', message: '用户取消了登录' };
    this.eventBus.emit('login.resolved', {
      id,
      site: entry.record.site,
      url: entry.record.url,
      status: 'cancelled',
    });
    for (const resolve of entry.waiters.splice(0)) resolve(result);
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
        this.pending.delete(entry.record.id);
        const res: LoginResolveResult = {
          requestId: entry.record.id,
          status: 'timed_out',
          browserConnected: false,
          message: '等待用户登录超时',
        };
        this.eventBus.emit('login.resolved', {
          id: entry.record.id,
          site: entry.record.site,
          url: entry.record.url,
          status: 'timed_out',
        });
        for (const resolve of entry.waiters.splice(0)) resolve(res);
      }, ms);
      entry.timer.unref();
    }
    return new Promise<LoginResolveResult>((resolve) => {
      entry.waiters.push(resolve);
    });
  }
}
