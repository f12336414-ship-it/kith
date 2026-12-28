import { DEFAULT_MEMORY_SERVICE_SETTINGS, DEFAULT_QQBOT_CONFIG, type MemoryServiceSettings } from '../../contracts/settings-types.js';
import { DEFAULT_DISCOVERY_SETTINGS } from '../../contracts/discovery-types.js';
import { sanitizeDiscoverySettings } from './discovery-settings.js';
import { ApprovalConfigError } from '../../contracts/permissions.js';
import { approvalNotices } from './approval-notices.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { CLI_PROVIDERS } from '../../contracts/cli-providers.js';
import type { SettingsPort } from '../../contracts/ports.js';
import type { DetectedCliInfo, KithSettings, PersonaSettings, PersonaTonePreset, QqBotConfig, SiteBinding, WeixinConfig } from '../../contracts/settings-types.js';
import { SandboxConfigError, sandboxSettings } from '../../contracts/sandbox-settings.js';
import { sanitizeEmails } from './email-settings.js';
import { extractLegacyApprovalRules, persistMigratedApprovalRules } from './legacy-approval-migration.js';
import type { LocalExecutionConstraintRepo } from '../../contracts/memory-constraints.js';
const DEFAULT_WEIXIN_CONFIG: WeixinConfig = {
  enabled: false,
  baseUrl: 'https://ilinkai.weixin.qq.com',
  botId: '',
  tokenSecretName: 'WEIXIN_BOT_TOKEN',
  allowedUserIds: [],
  notifyEnabled: true,
};

function sanitizeWeixin(base: WeixinConfig, patch?: Partial<WeixinConfig>): WeixinConfig {
  if (!patch || typeof patch !== 'object') return base;
  const rawList = (patch as { allowedUserIds?: unknown }).allowedUserIds;
  const list = Array.isArray(rawList)
    ? rawList.map((s) => String(s).trim()).filter(Boolean)
    : typeof rawList === 'string'
      ? rawList.split(/[,\n\r\s]+/).map((s) => s.trim()).filter(Boolean)
      : base.allowedUserIds;
  let nextUrl = base.baseUrl;
  if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
    try {
      const parsed = new URL(patch.baseUrl.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') nextUrl = parsed.origin;
    } catch {}
  }
  const rawSec = typeof patch.tokenSecretName === 'string' ? patch.tokenSecretName.trim().replace(/[^A-Za-z0-9_]/g, '') : '';
  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    baseUrl: nextUrl,
    botId: typeof patch.botId === 'string' ? patch.botId.trim().slice(0, 128) : base.botId,
    tokenSecretName: rawSec || base.tokenSecretName || 'WEIXIN_BOT_TOKEN',
    allowedUserIds: [...new Set(list)].slice(0, 64),
    notifyEnabled: patch.notifyEnabled !== undefined ? Boolean(patch.notifyEnabled) : base.notifyEnabled,
  };
}
function sanitizeQqBot(base: QqBotConfig, patch?: Partial<QqBotConfig>): QqBotConfig {
  if (!patch || typeof patch !== 'object') return base;
  const rawList = (patch as { allowedOpenIds?: unknown }).allowedOpenIds;
  const list = Array.isArray(rawList)
    ? rawList.map((s) => String(s).trim()).filter(Boolean)
    : typeof rawList === 'string'
      ? rawList.split(/[,\n\r\s]+/).map((s) => s.trim()).filter(Boolean)
      : typeof patch.appId === 'string' && patch.appId.trim() !== base.appId ? [] : base.allowedOpenIds;
  const rawSecretName = typeof patch.appSecretName === 'string' ? patch.appSecretName.trim().replace(/[^A-Za-z0-9_]/g, '') : '';
  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    mode: patch.mode === 'webhook' || patch.mode === 'websocket' ? patch.mode : base.mode,
    appId: typeof patch.appId === 'string' ? patch.appId.trim().slice(0, 64) : base.appId,
    appSecretName: rawSecretName || base.appSecretName || 'QQBOT_APP_SECRET',
    sandbox: patch.sandbox !== undefined ? Boolean(patch.sandbox) : base.sandbox,
    allowedOpenIds: [...new Set(list)].slice(0, 64),
    allowGroupAt: patch.allowGroupAt !== undefined ? Boolean(patch.allowGroupAt) : base.allowGroupAt,
    notifyEnabled: patch.notifyEnabled !== undefined ? Boolean(patch.notifyEnabled) : base.notifyEnabled,
  };
}

const DEFAULT_PERSONA: PersonaSettings = {
  assistantName: 'Kith',
  userName: '',
  tonePreset: 'default',
  stylePrompt: '',
};

const VALID_TONE_PRESETS = new Set<PersonaTonePreset>(['default', 'patrick', 'worker', 'concise', 'warm', 'custom']);

function sanitizePersona(base: PersonaSettings, patch?: Partial<PersonaSettings>): PersonaSettings {
  if (!patch || typeof patch !== 'object') return base;
  const tonePreset = patch.tonePreset && VALID_TONE_PRESETS.has(patch.tonePreset) ? patch.tonePreset : base.tonePreset;
  const assistantName = typeof patch.assistantName === 'string' ? patch.assistantName.trim().slice(0, 40) : base.assistantName;
  const userName = typeof patch.userName === 'string' ? patch.userName.trim().slice(0, 40) : base.userName;
  const stylePrompt = typeof patch.stylePrompt === 'string' ? patch.stylePrompt.trim().slice(0, 1200) : base.stylePrompt;
  return { assistantName: assistantName || 'Kith', userName, tonePreset, stylePrompt };
}
const DEFAULT_SITE_BINDINGS: SiteBinding[] = [
  { id: 'github', name: 'GitHub', url: 'https://github.com/', authMode: 'token', secretPrefix: 'GITHUB', note: '推荐配置 Personal Access Token 或网页登录' },
  { id: 'gitee', name: 'Gitee', url: 'https://gitee.com/', authMode: 'token', secretPrefix: 'GITEE', note: '推荐配置私人令牌 (Token) 或网页登录' },
  { id: 'csdn', name: 'CSDN', url: 'https://mp.csdn.net/', authMode: 'browser', secretPrefix: 'CSDN', note: '创作者中心，建议专用浏览器扫码登录' },
  { id: 'x', name: 'X', url: 'https://x.com/', authMode: 'browser', secretPrefix: 'X', note: '建议专用浏览器登录（需要可用网络代理）' },
];

function sanitizeSites(list: SiteBinding[]): SiteBinding[] {
  const out: SiteBinding[] = [];
  const seenIds = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
    if (!name || !rawUrl) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch { continue; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    const rawId = (typeof item.id === 'string' && item.id.trim() ? item.id : name).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
    const hostSlug = parsed.hostname.replace(/^www\./, '').split('.')[0]?.toLowerCase().replace(/[^a-z0-9_-]+/g, '_') || 'site';
    const baseId = rawId || hostSlug;
    let id = baseId;
    let n = 2;
    while (seenIds.has(id)) { id = `${baseId}_${n}`; n += 1; }
    seenIds.add(id);
    const authMode = item.authMode === 'token' ? 'token' : 'browser';
    const rawPrefix = (typeof item.secretPrefix === 'string' && item.secretPrefix.trim() ? item.secretPrefix : id).toUpperCase();
    const secretPrefix = rawPrefix.replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'SITE';
    const lastVerifiedAt = typeof item.lastVerifiedAt === 'string' && item.lastVerifiedAt.trim() ? item.lastVerifiedAt.trim() : undefined;
    const note = typeof item.note === 'string' && item.note.trim() ? item.note.trim() : undefined;
    out.push({ id, name, url: parsed.toString(), authMode, secretPrefix, ...(lastVerifiedAt ? { lastVerifiedAt } : {}), ...(note ? { note } : {}) });
  }
  return out;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

function sanitizeMemoryService(base: MemoryServiceSettings, patch?: Partial<MemoryServiceSettings>): MemoryServiceSettings {
  if (!patch || typeof patch !== 'object') return structuredClone(base);
  const clamp = (v: unknown, fb: number, min: number, max: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fb;
  };
  let baseUrl = base.baseUrl;
  if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
    try {
      const parsed = new URL(patch.baseUrl.trim());
      if ((parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()))) && !parsed.username && !parsed.password) baseUrl = parsed.origin;
    } catch {}
  }
  let mcpGatewayUrl = base.mcpGatewayUrl;
  if (patch.mcpGatewayUrl === '') mcpGatewayUrl = undefined;
  else if (typeof patch.mcpGatewayUrl === 'string' && patch.mcpGatewayUrl.trim()) {
    try {
      const parsed = new URL(patch.mcpGatewayUrl.trim());
      if ((parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()))) && !parsed.username && !parsed.password) mcpGatewayUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
    } catch {}
  }
  let mcpGatewayRoot = base.mcpGatewayRoot;
  if (patch.mcpGatewayRoot === '') mcpGatewayRoot = undefined;
  else if (typeof patch.mcpGatewayRoot === 'string' && patch.mcpGatewayRoot.trim() && path.isAbsolute(patch.mcpGatewayRoot.trim())) {
    mcpGatewayRoot = path.resolve(patch.mcpGatewayRoot.trim());
  }
  const safeId = (v: unknown, fb: string) => (typeof v === 'string' && SAFE_ID_RE.test(v.trim()) ? v.trim() : fb);
  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    baseUrl,
    ...(mcpGatewayUrl ? { mcpGatewayUrl } : {}),
    ...(mcpGatewayRoot ? { mcpGatewayRoot } : {}),
    ownerId: safeId(patch.ownerId, base.ownerId),
    sourceId: safeId(patch.sourceId, base.sourceId),
    autoRecall: patch.autoRecall !== undefined ? Boolean(patch.autoRecall) : base.autoRecall,
    primaryTimeoutMs: clamp(patch.primaryTimeoutMs, base.primaryTimeoutMs, 20, 5000),
    semanticTimeoutMs: clamp(patch.semanticTimeoutMs, base.semanticTimeoutMs, 50, 10_000),
    maxItemsPerTurn: clamp(patch.maxItemsPerTurn, base.maxItemsPerTurn, 1, 20),
    maxCharsPerTurn: clamp(patch.maxCharsPerTurn, base.maxCharsPerTurn, 100, 8000),
    acpCumulativeMaxChars: clamp(patch.acpCumulativeMaxChars, base.acpCumulativeMaxChars, 400, 32_000),
  };
}

function createDefaultSettings(): KithSettings {
  return {
    approvalNotices: [],
    models: { revision: 0, connections: [], defaults: {}, workstreams: {} },
    sandbox: sandboxSettings({}, process.env),
    network: {
      proxyUrl: process.env.KITH_PROXY_URL || '',
    },
    radar: {
      pollIntervalMs: 300_000,
      watchDirs: [],
      feeds: [],
    },
    im: {
      feishuEnabled: false,
      feishuWebhookSecretName: 'FEISHU_WEBHOOK_URL',
      telegramEnabled: false,
      telegramBotTokenSecretName: 'TELEGRAM_BOT_TOKEN',
      telegramChatId: '',
      qqBot: structuredClone(DEFAULT_QQBOT_CONFIG),
      weixin: structuredClone(DEFAULT_WEIXIN_CONFIG),
    },
    observability: {
      langfuseEnabled: false,
      langfuseBaseUrl: process.env.LANGFUSE_BASE_URL || 'http://127.0.0.1:3001',
      langfusePublicKeySecretName: 'LANGFUSE_PUBLIC_KEY',
      langfuseSecretKeySecretName: 'LANGFUSE_SECRET_KEY',
    },
    sites: structuredClone(DEFAULT_SITE_BINDINGS),
    emails: [],
    persona: structuredClone(DEFAULT_PERSONA),
    discovery: structuredClone(DEFAULT_DISCOVERY_SETTINGS),
    memoryService: structuredClone(DEFAULT_MEMORY_SERVICE_SETTINGS),
  };
}

function mergeSettings(base: KithSettings, patch: Partial<KithSettings>): KithSettings {
  if (patch.sandbox !== undefined && (!patch.sandbox || typeof patch.sandbox !== 'object' || Array.isArray(patch.sandbox))) {
    throw new SandboxConfigError('Invalid sandbox settings');
  }
  return {
    approvalNotices: approvalNotices(patch.approvalNotices !== undefined ? patch.approvalNotices : base.approvalNotices),
    models: structuredClone(patch.models ?? base.models),
    sandbox: sandboxSettings({ ...base.sandbox, ...patch.sandbox }),
    network: { ...base.network, ...(patch.network ?? {}) },
    radar: { ...base.radar, ...(patch.radar ?? {}) },
    im: {
      ...base.im,
      ...(patch.im ?? {}),
      qqBot: sanitizeQqBot(base.im.qqBot ?? DEFAULT_QQBOT_CONFIG, patch.im?.qqBot),
      weixin: sanitizeWeixin(base.im.weixin ?? DEFAULT_WEIXIN_CONFIG, patch.im?.weixin),
    },
    observability: { ...base.observability, ...(patch.observability ?? {}) },
    sites: Array.isArray(patch.sites) ? sanitizeSites(patch.sites) : base.sites,
    emails: Array.isArray(patch.emails) ? sanitizeEmails(patch.emails) : (base.emails ?? []),
    persona: sanitizePersona(base.persona ?? DEFAULT_PERSONA, patch.persona),
    discovery: sanitizeDiscoverySettings(base.discovery ?? DEFAULT_DISCOVERY_SETTINGS, patch.discovery),
    memoryService: sanitizeMemoryService(base.memoryService ?? DEFAULT_MEMORY_SERVICE_SETTINGS, patch.memoryService),
  };
}

export class SettingsStore implements SettingsPort {
  private readonly settingsPath: string;
  private current: KithSettings;
  private cliSnapshot?: { expires: number; tools: DetectedCliInfo[] };

  constructor(workspaceDir: string, private readonly localConstraints?: Pick<LocalExecutionConstraintRepo, 'upsert'>) {
    this.settingsPath = path.join(workspaceDir, 'config', 'settings.json');
    fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    this.current = this.loadFromDisk();
  }

  get(): KithSettings {
    return structuredClone(this.current);
  }

  update(patch: Partial<KithSettings>): KithSettings {
    if (Object.hasOwn(patch, 'approvals')) throw new ApprovalConfigError('旧审批权限矩阵已移除；请使用目标委托。');
    const next = mergeSettings(this.current, patch);
    this.persist(next);
    this.current = next;
    return this.get();
  }

  detectAcpClis(): DetectedCliInfo[] {
    if (this.cliSnapshot && this.cliSnapshot.expires > Date.now()) return structuredClone(this.cliSnapshot.tools);
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    const tools = CLI_PROVIDERS.map((provider) => {
      try {
        const out = execFileSync(locator, [provider.detectBinary], { timeout: 1500, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const firstLine = out.split(/\r?\n/).find(Boolean);
        return { name: provider.id, available: Boolean(firstLine), path: firstLine };
      } catch {
        return { name: provider.id, available: false };
      }
    });
    this.cliSnapshot = { expires: Date.now() + 30_000, tools };
    return structuredClone(tools);
  }

  private loadFromDisk(): KithSettings {
    const defaults = createDefaultSettings();
    if (!fs.existsSync(this.settingsPath)) {
      this.persist(defaults);
      return defaults;
    }
    const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8')) as Partial<KithSettings>;
    const migration = extractLegacyApprovalRules(parsed);
    let next: KithSettings;
    try { next = mergeSettings(defaults, migration.patch); }
    catch (error) {
      if (!(error instanceof SandboxConfigError)) throw error;
      console.warn('[kith] Sandbox disabled pending correction:', error.message);
      next = mergeSettings(defaults, { ...migration.patch, sandbox: { ...defaults.sandbox, enabled: false } });
    }
    persistMigratedApprovalRules(next, migration, this.localConstraints, settings => this.persist(settings));
    return next;
  }

  private persist(settings: KithSettings): void {
    const tmp = `${this.settingsPath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(tmp, this.settingsPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}
