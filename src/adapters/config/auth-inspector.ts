import { execFile } from 'node:child_process';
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
  const args = [
    ...(proxy ? ['-x', proxy] : []),
    '-sS',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    '--max-time',
    '4',
    'https://oauth2.googleapis.com/token',
  ];
  return new Promise((resolve) => {
    execFile('curl', args, { encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
      const latencyMs = Date.now() - started;
      const code = (stdout || '').trim();
      if (!err && code && code !== '000') {
        resolve({
          ok: true,
          latencyMs,
          detail: `${hostLabel}已成功连通 Google OAuth 服务 (HTTP ${code}${proxy ? ` · 经由代理 ${proxy}` : ' · 直连'})`,
        });
        return;
      }
      const errMsg = (stderr || err?.message || '连接超时').trim();
      const noProxyHint = isWsl
        ? '请在下方代理框填写 Windows 宿主机可达代理（如 http://172.25.192.1:7897 并开启 Allow LAN），或切换「API / 中转站」。'
        : '请在下方代理框填写本机可达代理（如 http://127.0.0.1:7890），或切换「API / 中转站」。';
      const failedProxyHint = isWsl
        ? `代理 ${proxy} 未连通：请确认宿主机代理软件已开启「允许局域网连接 (Allow LAN)」，且 Windows 防火墙放行该端口。`
        : `代理 ${proxy} 未连通：请确认本地代理服务已启动且端口配置正确。`;
      resolve({
        ok: false,
        latencyMs,
        detail: `无法从${hostLabel}访问 Google OAuth (${errMsg || 'HTTP 000'})`,
        actionHint: proxy ? failedProxyHint : noProxyHint,
      });
    });
  });
}
