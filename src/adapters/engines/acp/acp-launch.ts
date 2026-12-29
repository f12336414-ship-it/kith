import {configuredProxyUrl} from '../../../contracts/configured-proxy.js';
import { execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { profileEnv, getCliProvider } from '../../../contracts/cli-providers.js';
import type { AcpSettings } from '../../../contracts/model-types.js';
import type { EffortTier, AcpMcpServerConfig } from '../../../contracts/types.js';
import { buildXdgHomeEnv, computeNextPersonalMemoryDepth, provisionManagedAcpHome } from './acp-managed-home.js';

export interface AcpChildEnvOptions {
  workspaceDir?: string;
  connectionId?: string;
  sourceHomeDir?: string;
  authCheckFiles?: readonly (readonly string[])[];
  baseEnv?: NodeJS.ProcessEnv;
  extraEnv?: Readonly<Record<string, string>>;
}

const ALLOWED_TASK_CREDENTIAL_ENV_KEYS = new Set(['GH_TOKEN']);

const BASE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'NO_PROXY',
];

const TIER_SUFFIX_RE = /-(low|medium|high|xhigh)$/;

export function buildMinimalChildEnv(
  cfg: AcpSettings,
  apiKey?: string,
  profileHome?: string,
  proxyUrl?: string,
  opts?: AcpChildEnvOptions,
): NodeJS.ProcessEnv {
  const sourceEnv = opts?.baseEnv ?? process.env;
  const rawProxy=proxyUrl===undefined?(sourceEnv.HTTPS_PROXY??sourceEnv.HTTP_PROXY??sourceEnv.ALL_PROXY):proxyUrl;
  const proxy=rawProxy?.trim()?configuredProxyUrl(rawProxy.trim()):undefined;
  if(proxy&&!['http:','https:'].includes(proxy.protocol))throw Error('此旧版 ACP CLI 未核实 SOCKS 支持；不会启动或改为直连');
  const env: NodeJS.ProcessEnv = {};
  const allowed = getCliProvider(cfg.preset)?.apiKeySecrets;
  const keyName = cfg.apiKeyEnv ?? allowed?.[0];
  if (apiKey && keyName && allowed?.includes(keyName)) env[keyName] = apiKey;
  for (const key of BASE_ENV_KEYS) {
    const val = sourceEnv[key];
    if (val !== undefined) env[key] = val;
  }
  const isolatedHome = profileHome
    ? { homeDir: profileHome, env: buildXdgHomeEnv(profileHome) }
    : opts?.workspaceDir
      ? provisionManagedAcpHome({
          workspaceDir: opts.workspaceDir,
          preset: cfg.preset,
          connectionId: opts.connectionId,
          sourceHomeDir: opts.sourceHomeDir,
          authCheckFiles: opts.authCheckFiles,
        })
      : undefined;
  if (isolatedHome) {
    Object.assign(env, isolatedHome.env, profileEnv(cfg.preset, isolatedHome.homeDir, process.platform));
    env.APPDATA = path.join(isolatedHome.homeDir, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(isolatedHome.homeDir, 'AppData', 'Local');
  }
  env.PERSONAL_MEMORY_DEPTH = computeNextPersonalMemoryDepth(sourceEnv);
  if (opts?.extraEnv) {
    for (const [key, val] of Object.entries(opts.extraEnv)) {
      if (ALLOWED_TASK_CREDENTIAL_ENV_KEYS.has(key) && typeof val === 'string' && val.trim()) env[key] = val.trim();
    }
  }
  if (proxy) {
    env.NO_PROXY='127.0.0.1,localhost,::1';
    env.no_proxy=env.NO_PROXY;
    env.HTTP_PROXY = proxy.href;
    env.HTTPS_PROXY = proxy.href;
    env.http_proxy = proxy.href;
    env.https_proxy = proxy.href;
    env.ALL_PROXY = proxy.href;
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

export function resolveLaunch(acpCfg: AcpSettings): { command: string; args: string[]; authMethod: string } {
  const preset = acpCfg.preset;
  const rawAuthMethod = acpCfg.authMethod ?? '';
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
  if (pinned) return pinned;

  const base = (currentModel || '').replace(TIER_SUFFIX_RE, '');
  if (!base) return undefined;

  const candidate = `${base}-${tier}`;
  if (availableModels.includes(candidate)) return candidate;
  if (tier === 'medium' && availableModels.includes(`${base}-low`)) return `${base}-low`;
  return undefined;
}

export function bridgeHttpMcpServers(
  servers: readonly AcpMcpServerConfig[],
  shimScriptPath: string,
): AcpMcpServerConfig[] {
  if (!fs.existsSync(shimScriptPath)) {
    return servers.filter((s) => !('type' in s) || s.type !== 'http');
  }
  return servers.map((server) => {
    if (!('type' in server) || server.type !== 'http') return server;
    const headers: Record<string, string> = {};
    for (const h of server.headers) headers[h.name] = h.value;
    return {
      name: server.name,
      command: process.execPath,
      args: [shimScriptPath],
      env: [
        { name: 'MCP_GATEWAY_URL', value: server.url },
        { name: 'MCP_GATEWAY_HEADERS_JSON', value: JSON.stringify(headers) },
      ],
    };
  });
}
