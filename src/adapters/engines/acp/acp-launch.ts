import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getCliProvider } from '../../../contracts/cli-providers.js';
import type { SecretsPort, SettingsPort } from '../../../contracts/ports.js';
import type { AcpSettings } from '../../../contracts/settings-types.js';
import type { EffortTier } from '../../../contracts/types.js';

const BASE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
];

const ALL_PROVIDER_SECRET_KEYS = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
];

const TIER_SUFFIX_RE = /-(low|medium|high|xhigh)$/;

export function buildMinimalChildEnv(secrets?: SecretsPort, settings?: SettingsPort, profileHome?: string): NodeJS.ProcessEnv {
  const preset = settings?.get().acp.preset ?? 'agy';
  const provider = getCliProvider(preset);
  const allowedKeys = provider
    ? [...BASE_ENV_KEYS, ...provider.apiKeySecrets, ...(provider.extraEnvKeys ?? [])]
    : [...BASE_ENV_KEYS, ...ALL_PROVIDER_SECRET_KEYS];

  const env: NodeJS.ProcessEnv = {};
  for (const key of allowedKeys) {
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

function resolveWindowsNpmBin(pkgRelJs?: string): string | null {
  if (!pkgRelJs || process.platform !== 'win32' || !process.env.APPDATA) return null;
  const candidate = path.join(process.env.APPDATA, 'npm', 'node_modules', ...pkgRelJs.split('/'));
  return fs.existsSync(candidate) ? candidate : null;
}

function wrapWindowsCmdShim(command: string, args: string[], usesCmdShim?: boolean): { command: string; args: string[] } {
  if (process.platform === 'win32' && (usesCmdShim || /\.(?:cmd|bat)$/i.test(command))) {
    return { command: 'cmd.exe', args: ['/d', '/s', '/c', command, ...args] };
  }
  return { command, args };
}

export function resolveLaunch(acpCfg?: AcpSettings): { command: string; args: string[]; authMethod: string } {
  if (process.env.KITH_ACP_CMD) {
    const extra = process.env.KITH_ACP_ARGS ? process.env.KITH_ACP_ARGS.split(' ').filter(Boolean) : ['--acp'];
    const wrapped = wrapWindowsCmdShim(process.env.KITH_ACP_CMD, extra);
    return { ...wrapped, authMethod: process.env.KITH_ACP_AUTH_METHOD || '' };
  }
  const preset = acpCfg?.preset ?? 'agy';
  const rawAuthMethod = acpCfg?.authMethod ?? process.env.KITH_ACP_AUTH_METHOD ?? '';
  if (preset === 'custom' && acpCfg?.customCommand) {
    const wrapped = wrapWindowsCmdShim(acpCfg.customCommand, acpCfg.customArgs ?? ['--acp']);
    return { ...wrapped, authMethod: rawAuthMethod };
  }
  const provider = getCliProvider(preset);
  if (!provider) {
    return { command: preset, args: ['--acp'], authMethod: rawAuthMethod };
  }
  const authMethod = provider.onlyApiKeyAuthMethod
    ? (rawAuthMethod === provider.onlyApiKeyAuthMethod ? rawAuthMethod : '')
    : rawAuthMethod;

  const npmJs = resolveWindowsNpmBin(provider.winNpmEntryJs);
  if (npmJs) {
    return { command: process.execPath, args: [npmJs, ...provider.acpArgs], authMethod };
  }
  const rawCmd = process.platform === 'win32' ? provider.winCmd : provider.unixCmd;
  const wrapped = wrapWindowsCmdShim(rawCmd, provider.acpArgs, provider.winUsesCmdShim);
  return { ...wrapped, authMethod };
}

export async function killProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child.pid) return;
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  let terminated = false;
  if (process.platform === 'win32') {
    if (exited()) return;
    terminated = await new Promise<boolean>((resolve) => {
      execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, (error) => {
        resolve(!error);
      });
    });
  } else {
    try { terminated = process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
  if (exited()) return;
  if (!terminated) {
    try { child.kill('SIGKILL'); } catch {}
  }
  if (exited()) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      resolve();
    };
    const timer = setTimeout(done, 2000);
    child.once('exit', done);
  });
}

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
