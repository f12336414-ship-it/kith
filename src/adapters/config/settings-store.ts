import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SettingsPort } from '../../contracts/ports.js';
import type { DetectedCliInfo, KithSettings } from '../../contracts/settings-types.js';

export function createDefaultSettings(): KithSettings {
  return {
    chatEngine: 'acp',
    taskEngine: 'acp',
    acp: {
      preset: 'agy',
      authMethod: process.env.KITH_ACP_AUTH_METHOD || '',
    },
    modelProvider: {
      provider: 'google',
      model: 'gemini-2.5-flash',
      baseUrl: '',
      apiKeySecretName: 'GEMINI_API_KEY',
      temperature: 0.4,
    },
    sandbox: {
      enabled: true,
      distro: process.env.KITH_WSL_DISTRO || 'Ubuntu',
      image: process.env.KITH_SANDBOX_IMAGE || 'local/debian:13',
      defaultTimeoutMs: 30_000,
    },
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
    },
    observability: {
      langfuseEnabled: false,
      langfuseBaseUrl: process.env.LANGFUSE_BASE_URL || 'http://127.0.0.1:3001',
      langfusePublicKeySecretName: 'LANGFUSE_PUBLIC_KEY',
      langfuseSecretKeySecretName: 'LANGFUSE_SECRET_KEY',
    },
  };
}

function mergeSettings(base: KithSettings, patch: Partial<KithSettings>): KithSettings {
  return {
    chatEngine: patch.chatEngine ?? base.chatEngine,
    taskEngine: patch.taskEngine ?? base.taskEngine,
    acp: { ...base.acp, ...(patch.acp ?? {}) },
    modelProvider: { ...base.modelProvider, ...(patch.modelProvider ?? {}) },
    sandbox: { ...base.sandbox, ...(patch.sandbox ?? {}) },
    network: { ...base.network, ...(patch.network ?? {}) },
    radar: { ...base.radar, ...(patch.radar ?? {}) },
    im: { ...base.im, ...(patch.im ?? {}) },
    observability: { ...base.observability, ...(patch.observability ?? {}) },
  };
}

export class SettingsStore implements SettingsPort {
  private readonly settingsPath: string;
  private current: KithSettings;

  constructor(workspaceDir: string) {
    this.settingsPath = path.join(workspaceDir, 'config', 'settings.json');
    fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    this.current = this.loadFromDisk();
  }

  get(): KithSettings {
    return structuredClone(this.current);
  }

  update(patch: Partial<KithSettings>): KithSettings {
    this.current = mergeSettings(this.current, patch);
    this.persist();
    return this.get();
  }

  detectAcpClis(): DetectedCliInfo[] {
    const names = ['agy', 'gemini', 'codex', 'claude', 'opencode'];
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    return names.map((name) => {
      try {
        const out = execFileSync(locator, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const firstLine = out.split(/\r?\n/).find(Boolean);
        return { name, available: Boolean(firstLine), path: firstLine };
      } catch {
        return { name, available: false };
      }
    });
  }

  private loadFromDisk(): KithSettings {
    const defaults = createDefaultSettings();
    if (!fs.existsSync(this.settingsPath)) {
      this.current = defaults;
      this.persist();
      return defaults;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8')) as Partial<KithSettings>;
      return mergeSettings(defaults, parsed);
    } catch {
      return defaults;
    }
  }

  private persist(): void {
    const tmp = `${this.settingsPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.current, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.settingsPath);
  }
}
