import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  const agyLogged = fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  const agyAccount = readJsonField(path.join(homeDir, 'meta.json'), 'account');
  const geminiCreds = fs.existsSync(path.join(homeDir, '.gemini', 'oauth_creds.json'));
  const geminiAccount = readJsonField(path.join(homeDir, '.gemini', 'google_accounts.json'), 'active');
  const codexLogged = fs.existsSync(path.join(homeDir, '.codex', 'auth.json'));
  const claudeLogged =
    fs.existsSync(path.join(homeDir, '.claude', '.credentials.json')) ||
    fs.existsSync(path.join(homeDir, '.claude.json'));
  const opencodeLogged = fs.existsSync(path.join(homeDir, '.local', 'share', 'opencode', 'auth.json'));

  return {
    agy: { loggedIn: agyLogged, account: agyAccount, loginCmd: 'agy acp --login' },
    gemini: { loggedIn: geminiCreds, account: geminiAccount, loginCmd: 'gemini' },
    codex: { loggedIn: codexLogged, loginCmd: 'codex login' },
    claude: { loggedIn: claudeLogged, loginCmd: 'claude login' },
    opencode: { loggedIn: opencodeLogged, loginCmd: 'opencode auth login' },
  };
}

function hasSecret(secrets: SecretsPort, keys: string[]): string | undefined {
  return keys.find((k) => Boolean(secrets.get(k) || process.env[k]));
}

export function inspectAuthStatus(
  settings: KithSettings,
  secrets: SecretsPort,
  homeDir = os.homedir(),
  activeProfileHome?: string
): AuthStatusInfo {
  const localCliAuth = inspectLocalCliAuth(homeDir);
  const effectiveHome = activeProfileHome || homeDir;
  const activeCliAuth = effectiveHome === homeDir ? localCliAuth : inspectLocalCliAuth(effectiveHome);

  if (settings.chatEngine === 'model-provider') {
    const keyName = settings.modelProvider.apiKeySecretName || 'GEMINI_API_KEY';
    const ok = Boolean(hasSecret(secrets, [keyName]));
    return {
      authorized: ok,
      mode: 'model-provider',
      method: 'api-key',
      summary: ok ? `已配置 API 密钥 (${keyName})` : `未配置 API 密钥 (${keyName})`,
      localCliAuth,
      actionHint: ok ? undefined : `请在下方直接填入 ${keyName} 并点击「保存并验证授权」。`,
    };
  }

  const preset = settings.acp.preset;
  if (preset === 'agy') {
    if (settings.acp.authMethod === 'gemini-api-key') {
      const key = hasSecret(secrets, ['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
      return {
        authorized: Boolean(key),
        mode: 'acp',
        method: 'gemini-api-key',
        summary: key ? `已配置 ${key} 授权 Antigravity CLI` : 'Antigravity CLI 尚未配置 API Key',
        localCliAuth,
        actionHint: key ? undefined : '请在下方粘贴 GEMINI_API_KEY，或切回「本机账号授权」通过 OAuth 登录。',
      };
    }
    const info = activeCliAuth.agy;
    const fallbackKey = hasSecret(secrets, ['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
    const ok = Boolean(info.loggedIn || fallbackKey);
    return {
      authorized: ok,
      mode: 'acp',
      method: info.loggedIn ? 'oauth-personal' : 'gemini-api-key',
      account: info.account,
      summary: info.loggedIn
        ? `已授权 · Antigravity Google 账号${info.account ? ` (${info.account})` : ''}`
        : fallbackKey
          ? `已配置 ${fallbackKey} 授权 Antigravity CLI`
          : 'Antigravity CLI 尚未完成 Google 登录',
      localCliAuth,
      actionHint: ok ? undefined : '点击下方「获取授权链接」，在浏览器完成 Google 登录并粘贴授权码即可自动识别账号。',
    };
  }

  if (preset === 'gemini' && settings.acp.authMethod === 'oauth-personal') {
    const info = activeCliAuth.gemini;
    return {
      authorized: false,
      mode: 'acp',
      method: 'oauth-personal',
      account: info.account,
      summary: '旧版 Gemini CLI 个人版 OAuth 已被 Google 上游停用',
      localCliAuth,
      actionHint: '请将「默认 CLI」切换为 agy (Antigravity CLI) 进行 Google 登录，或改用 API Key 授权。',
    };
  }

  if (preset === 'gemini') {
    const key = hasSecret(secrets, ['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
    const oauthInfo = activeCliAuth.gemini;
    return {
      authorized: Boolean(key),
      mode: 'acp',
      method: 'api-key',
      summary: key ? `已配置 ${key} 授权 Gemini CLI` : 'Gemini CLI 尚未配置 API Key',
      localCliAuth,
      actionHint: key
        ? undefined
        : oauthInfo.loggedIn
          ? `检测到本机已登录 Google 账号 (${oauthInfo.account || 'OAuth'})，可直接切换为「本机账号登录授权」，或在下方填入 GEMINI_API_KEY。`
          : '请在下方粘贴 GEMINI_API_KEY，或先在终端运行 `gemini` 登录后选用本机账号授权。',
    };
  }

  if (preset === 'custom') {
    const ok = Boolean(settings.acp.customCommand?.trim());
    return {
      authorized: ok,
      mode: 'acp',
      method: 'custom',
      summary: ok ? `自定义命令: ${settings.acp.customCommand}` : '未填写自定义 ACP 启动命令',
      localCliAuth,
      actionHint: ok ? undefined : '请填写自定义启动命令后保存并验证。',
    };
  }

  const keyByPreset: Record<string, string[]> = {
    codex: ['OPENAI_API_KEY'],
    claude: ['ANTHROPIC_API_KEY'],
    opencode: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'],
  };
  const cliInfo = activeCliAuth[preset];
  const matchedKey = hasSecret(secrets, keyByPreset[preset] ?? []);
  const ok = Boolean(cliInfo?.loggedIn || matchedKey);
  return {
    authorized: ok,
    mode: 'acp',
    method: cliInfo?.loggedIn ? 'cli-oauth' : 'api-key',
    summary: ok
      ? cliInfo?.loggedIn
        ? `已授权 · 本机 ${preset} CLI 登录`
        : `已配置 ${matchedKey} 授权 ${preset}`
      : `${preset} 尚未完成登录或密钥配置`,
    localCliAuth,
    actionHint: ok ? undefined : `请运行 \`${cliInfo?.loginCmd ?? preset}\` 登录，或在下方填入 API Key。`,
  };
}

export async function probeUpstreamNetwork(
  proxyUrl?: string
): Promise<{ ok: boolean; latencyMs: number; detail: string; actionHint?: string }> {
  const started = Date.now();
  const proxy = proxyUrl?.trim() || '';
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
          detail: `WSL2 已成功连通 Google OAuth 服务 (HTTP ${code}${proxy ? ` · 经由代理 ${proxy}` : ' · 直连'})`,
        });
        return;
      }
      const errMsg = (stderr || err?.message || '连接超时').trim();
      resolve({
        ok: false,
        latencyMs,
        detail: `无法从 WSL2 访问 Google OAuth (${errMsg || 'HTTP 000'})`,
        actionHint: proxy
          ? `代理 ${proxy} 未连通：请确认宿主机代理软件已开启「允许局域网连接 (Allow LAN)」，且 Windows 防火墙放行该端口。`
          : '请在下方代理框填写 Windows 宿主机可达代理（如 http://172.25.192.1:7897 并开启 Allow LAN），或切换「API / 中转站」。',
      });
    });
  });
}
