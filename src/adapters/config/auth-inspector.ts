import {ProxyAgent,fetch} from 'undici';
import {proxyDriverOptions} from '../../contracts/configured-proxy.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_PROVIDERS } from '../../contracts/cli-providers.js';
import type { SecretsPort } from '../../contracts/ports.js';
import type { AuthStatusInfo, KithSettings, LocalCliAuthInfo } from '../../contracts/settings-types.js';

function readJsonField(filePath: string, key: string): string | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    return typeof raw[key] === 'string' && raw[key] ? raw[key] : undefined;
  } catch {
    return undefined;
  }
}

export function inspectLocalCliAuth(homeDir = os.homedir()): Record<string, LocalCliAuthInfo> {
  const result: Record<string, LocalCliAuthInfo> = {};
  for (const provider of CLI_PROVIDERS) {
    const loggedIn = provider.authCheckFiles.some((parts) => fs.existsSync(path.join(homeDir, ...parts)));
    const account = provider.accountJson
      ? readJsonField(path.join(homeDir, ...provider.accountJson.relPath), provider.accountJson.field)
      : undefined;
    result[provider.id] = { loggedIn, ...(account ? { account } : {}), loginCmd: provider.loginCmd };
  }
  return result;
}

export function inspectAuthStatus(
  settings: KithSettings,
  secrets: Pick<SecretsPort, 'get'>,
  homeDir = os.homedir(),
  activeProfileHome?: string
): AuthStatusInfo {
  const localCliAuth = inspectLocalCliAuth(homeDir);
  const choice = settings.models.defaults.chat;
  const c = settings.models.connections.find(item => item.id === choice?.connectionId);
  const mode = c?.kind ?? 'acp';
  if (!c) return { authorized: false, mode, method: '', summary: '请先添加连接并分配默认对话模型。', localCliAuth };
  const info = c.kind === 'acp' ? inspectLocalCliAuth(activeProfileHome || homeDir)[c.acp.preset] : undefined;
  if (c.kind === 'acp' && c.acp.preset === 'gemini' && c.acp.authMethod === 'oauth-personal') {
    return { authorized: false, mode, method: 'oauth-personal', summary: '旧版 Gemini CLI 个人 OAuth 已停用，请使用密钥或 Antigravity', localCliAuth };
  }
  const loggedIn = c.kind === 'acp' && (c.acp.preset === 'custom' || Boolean(info?.loggedIn));
  const authorized = c.secretName ? Boolean(secrets.get(c.secretName)) : c.kind === 'api' || loggedIn;
  const method = c.secretName ? 'api-key' : c.kind === 'api' ? 'local' : 'cli';
  return { authorized, mode, method, localCliAuth, account: loggedIn && !c.secretName ? info?.account : undefined,
    summary: authorized ? c.name + ' · 已配置' : c.name + ' · 凭据不可用，请检查连接' };
}

export async function probeUpstreamNetwork(
  proxyUrl?: string
): Promise<{ ok: boolean; latencyMs: number; detail: string; actionHint?: string }> {
  const started = Date.now();
  const proxy = proxyUrl?.trim() || '';
  const isWsl = process.platform === 'linux' && (Boolean(process.env.WSL_DISTRO_NAME) || fs.existsSync('/mnt/c/Windows'));
  const hostLabel = isWsl ? 'WSL2' : '本机';
  let dispatcher:ProxyAgent|undefined;
  try {
    if(proxy)dispatcher=new ProxyAgent(proxyDriverOptions(proxy));
    const response=await fetch('https://oauth2.googleapis.com/token',{method:'HEAD',redirect:'error',signal:AbortSignal.timeout(4000),dispatcher});
    await response.body?.cancel();
    return {ok:true,latencyMs:Date.now()-started,detail:hostLabel+'已连通 Google OAuth (HTTP '+response.status+(proxy?' · 经由已配置代理)':' · 直连)')};
  } catch {
    const hint=proxy?'请确认已配置的代理协议、认证和网络连通性。':'请检查本机网络或配置可访问 Google OAuth 的代理。';
    return {ok:false,latencyMs:Date.now()-started,detail:'无法从'+hostLabel+'访问 Google OAuth',actionHint:hint};
  } finally { await dispatcher?.destroy(); }
}
