import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SecretsPort, SettingsPort } from '../../../contracts/ports.js';
import type { AcpSettings } from '../../../contracts/settings-types.js';
import type { EffortTier } from '../../../contracts/types.js';

const SAFE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
];

const TIER_SUFFIX_RE = /-(low|medium|high|xhigh)$/;

export function buildMinimalChildEnv(secrets?: SecretsPort, settings?: SettingsPort, profileHome?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = secrets?.get(key) ?? process.env[key];
    if (val !== undefined) env[key] = val;
  }
  if (profileHome) {
    env.HOME = profileHome;
    env.USERPROFILE = profileHome;
  }
  const proxyUrl = settings?.get().network?.proxyUrl?.trim();
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.ALL_PROXY = proxyUrl;
  }
  return env;
}

function resolveWindowsNpmBin(pkgRelJs: string): string | null {
  if (process.platform !== 'win32' || !process.env.APPDATA) return null;
  const candidate = path.join(process.env.APPDATA, 'npm', 'node_modules', ...pkgRelJs.split('/'));
  return fs.existsSync(candidate) ? candidate : null;
}

export function resolveLaunch(acpCfg?: AcpSettings): { command: string; args: string[]; authMethod: string } {
  if (process.env.KITH_ACP_CMD) {
    const extra = process.env.KITH_ACP_ARGS ? process.env.KITH_ACP_ARGS.split(' ').filter(Boolean) : ['--acp'];
    return { command: process.env.KITH_ACP_CMD, args: extra, authMethod: process.env.KITH_ACP_AUTH_METHOD || '' };
  }
  const preset = acpCfg?.preset ?? 'agy';
  const authMethod = acpCfg?.authMethod ?? process.env.KITH_ACP_AUTH_METHOD ?? '';
  if (preset === 'custom' && acpCfg?.customCommand) {
    return { command: acpCfg.customCommand, args: acpCfg.customArgs ?? ['--acp'], authMethod };
  }
  if (preset === 'agy') {
    return {
      command: process.platform === 'win32' ? 'agy.exe' : 'agy',
      args: ['acp', '--include-default-customizations=false', '--disable-telemetry'],
      authMethod: authMethod === 'gemini-api-key' ? 'gemini-api-key' : '',
    };
  }
  if (preset === 'gemini') {
    const js = resolveWindowsNpmBin('@google/gemini-cli/bundle/gemini.js');
    return js ? { command: process.execPath, args: [js, '--acp'], authMethod } : { command: 'gemini', args: ['--acp'], authMethod };
  }
  if (preset === 'codex') {
    return { command: process.platform === 'win32' ? 'codex.cmd' : 'codex', args: ['--acp'], authMethod };
  }
  if (preset === 'claude') {
    return { command: process.platform === 'win32' ? 'claude.cmd' : 'claude', args: ['--acp'], authMethod };
  }
  return { command: preset, args: ['--acp'], authMethod };
}

export function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  if (!child.pid || child.killed) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); return; } catch {}
  }
  child.kill('SIGKILL');
}

/**
 * Maps a reasoning effort tier to a concrete model ID in the same model family unless explicitly pinned.
 */
export function resolveEffortModelId(
  currentModel: string | undefined,
  availableModels: string[],
  tier: EffortTier,
  configuredModel?: string
): string | undefined {
  const pinned = configuredModel?.trim();
  if (pinned && TIER_SUFFIX_RE.test(pinned)) return pinned;

  const base = (pinned || currentModel || '').replace(TIER_SUFFIX_RE, '');
  if (!base) return undefined;

  const candidate = `${base}-${tier}`;
  if (availableModels.includes(candidate)) return candidate;
  if (tier === 'medium' && availableModels.includes(`${base}-low`)) return `${base}-low`;
  return undefined;
}
