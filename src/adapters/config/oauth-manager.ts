import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SettingsPort } from '../../contracts/ports.js';
import type { AcpPreset, AuthProfileInfo, OAuthSessionInfo } from '../../contracts/settings-types.js';
import { inspectLocalCliAuth } from './auth-inspector.js';

interface ActiveFlow {
  info: OAuthSessionInfo;
  stageDir: string;
  targetProfileId?: string;
  child: ChildProcessWithoutNullStreams | null;
  cleanLog: string;
  timer: ReturnType<typeof setTimeout>;
}

const VALID_ID = /^[a-zA-Z0-9_-]{1,48}$/;
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function extractAuthorizationCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('code=')) {
    try {
      const u = new URL(trimmed.startsWith('http') ? trimmed : `https://dummy.local/?${trimmed.replace(/^[?#]+/, '')}`);
      const c = u.searchParams.get('code');
      if (c) return c.trim();
    } catch {}
  }
  return trimmed;
}

function slugifyAccountId(account?: string): string {
  const cleaned = (account || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return `acct_${crypto.randomUUID().slice(0, 8)}`;
  const id = `acc_${cleaned}`.slice(0, 44);
  return VALID_ID.test(id) ? id : `acct_${crypto.randomUUID().slice(0, 8)}`;
}

function readMeta(dir: string): { label?: string; account?: string; updatedAt?: string } {
  try {
    const p = path.join(dir, 'meta.json');
    return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')) as { label?: string; account?: string; updatedAt?: string }) : {};
  } catch { return {}; }
}

function writeMeta(dir: string, label: string, account?: string): void {
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ label, ...(account ? { account } : {}), updatedAt: new Date().toISOString() }, null, 2) + '\n',
    { mode: 0o600 }
  );
}

function matchAuthUrl(preset: AcpPreset, text: string): string | undefined {
  const re =
    preset === 'agy' || preset === 'gemini'
      ? /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>]+/
      : /https:\/\/(?:claude\.ai|console\.anthropic\.com)\/[^\s"'<>]+/;
  return text.match(re)?.[0];
}

function copyCredsToProfile(preset: AcpPreset, stageDir: string, destHome: string): void {
  fs.mkdirSync(destHome, { recursive: true, mode: 0o700 });
  if (preset === 'agy') {
    const srcDir = path.join(stageDir, '.gemini', 'antigravity-cli');
    const dstDir = path.join(destHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    for (const f of ['antigravity-oauth-token', 'settings.json']) {
      const srcFile = path.join(srcDir, f);
      if (fs.existsSync(srcFile)) {
        fs.cpSync(srcFile, path.join(dstDir, f), { force: true });
        try { fs.chmodSync(path.join(dstDir, f), 0o600); } catch {}
      }
    }
    return;
  }
  const credSub = preset === 'gemini' ? '.gemini' : '.claude';
  const srcSub = path.join(stageDir, credSub);
  if (fs.existsSync(srcSub)) fs.cpSync(srcSub, path.join(destHome, credSub), { recursive: true, force: true });
  const claudeJson = path.join(stageDir, '.claude.json');
  if (preset === 'claude' && fs.existsSync(claudeJson)) fs.cpSync(claudeJson, path.join(destHome, '.claude.json'), { force: true });
}

export class OAuthManager {
  private readonly flows = new Map<string, ActiveFlow>();

  constructor(
    private readonly workspaceDir: string,
    private readonly settings: SettingsPort,
    private onActivated?: () => Promise<void>
  ) {}

  setOnAuthorized(cb: () => Promise<void>): void {
    this.onActivated = cb;
  }

  resolveProfileHome(preset: string, profileId?: string): string {
    if (!profileId || profileId === 'default') return os.homedir();
    if (!VALID_ID.test(profileId) || !VALID_ID.test(preset)) throw new Error('Invalid profileId or preset.');
    return path.join(this.workspaceDir, 'auth-profiles', preset, profileId);
  }

  listProfiles(preset: AcpPreset, activeProfileId?: string): AuthProfileInfo[] {
    const sys = inspectLocalCliAuth(os.homedir())[preset];
    const items: AuthProfileInfo[] = [{
      id: 'default', preset, label: '本机默认账号', account: sys?.account,
      loggedIn: Boolean(sys?.loggedIn), isSystem: true, active: !activeProfileId || activeProfileId === 'default',
    }];
    const presetDir = path.join(this.workspaceDir, 'auth-profiles', preset);
    if (!fs.existsSync(presetDir)) return items;
    for (const d of fs.readdirSync(presetDir, { withFileTypes: true }).filter((x) => x.isDirectory())) {
      const dir = path.join(presetDir, d.name);
      const local = inspectLocalCliAuth(dir)[preset];
      if (!local?.loggedIn) continue;
      const meta = readMeta(dir);
      const acct = local.account || meta.account;
      items.push({
        id: d.name, preset, label: acct || meta.label || d.name, account: acct,
        loggedIn: true, isSystem: false, active: activeProfileId === d.name, updatedAt: meta.updatedAt,
      });
    }
    return items;
  }

  async startFlow(input: { preset: AcpPreset; label?: string; profileId?: string; proxyUrl?: string }): Promise<OAuthSessionInfo> {
    const { preset } = input;
    if (preset !== 'agy' && preset !== 'gemini' && preset !== 'claude') {
      throw new Error(`当前仅支持 agy、claude 与 gemini 的网页 OAuth URL 登录（收到: ${preset}）。`);
    }
    if ((preset === 'agy' || preset === 'gemini') && process.platform !== 'linux') {
      throw new Error('Google 网页授权 URL 生成依赖 Linux/WSL2 终端环境，请在 WSL2 中运行 Kith 服务。');
    }
    if (input.proxyUrl !== undefined) {
      const cur = this.settings.get();
      this.settings.update({ network: { ...cur.network, proxyUrl: input.proxyUrl.trim() } });
    }

    const targetProfileId = input.profileId && input.profileId !== 'default' && VALID_ID.test(input.profileId) ? input.profileId : undefined;
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-oauth-stage-'));
    try { fs.chmodSync(stageDir, 0o700); } catch {}
    if (preset === 'gemini') {
      const gemDir = path.join(stageDir, '.gemini');
      fs.mkdirSync(gemDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(gemDir, 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }, null, 2) + '\n', { mode: 0o600 });
    }

    const proxy = this.settings.get().network?.proxyUrl?.trim();
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: stageDir, USERPROFILE: stageDir, NO_BROWSER: 'true', TERM: 'xterm-256color',
      ...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, ALL_PROXY: proxy } : {}),
    };
    const child = preset === 'agy'
      ? spawn('script', ['-q', '-e', '-c', 'agy acp --login', '/dev/null'], { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
      : preset === 'gemini'
        ? spawn('script', ['-q', '-e', '-c', 'NO_BROWSER=true gemini', '/dev/null'], { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'] })
        : spawn(process.platform === 'win32' ? 'claude.cmd' : 'claude', ['auth', 'login'], { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

    const flowId = `oauth_${crypto.randomUUID().slice(0, 10)}`;
    const label = input.label?.trim() || (preset === 'claude' ? 'Claude 账号授权' : 'Google 账号授权');
    const flow: ActiveFlow = {
      info: { flowId, preset, profileId: targetProfileId || 'pending', label, status: 'starting' },
      stageDir, targetProfileId, child, cleanLog: '',
      timer: setTimeout(() => this.finishFlow(flow, 'cancelled', '授权超时已自动取消'), 5 * 60_000),
    };
    flow.timer.unref();
    this.flows.set(flowId, flow);

    const onChunk = (buf: Buffer) => {
      flow.cleanLog = (flow.cleanLog + stripAnsi(buf.toString('utf8'))).slice(-12_000);
      if (!flow.info.authUrl) {
        const url = matchAuthUrl(preset, flow.cleanLog);
        if (url) { flow.info.authUrl = url; flow.info.status = 'waiting_code'; }
      }
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.once('error', (err) => { if (flow.info.status === 'starting' || flow.info.status === 'exchanging') this.finishFlow(flow, 'failed', err.message); });
    child.once('exit', (code) => {
      flow.child = null;
      if (flow.info.status === 'starting') this.finishFlow(flow, 'failed', `未能获取授权链接 (exit=${code ?? 'null'}): ${flow.cleanLog.slice(-300).trim()}`);
    });

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && !flow.info.authUrl && flow.info.status !== 'failed') await sleep(200);
    if (!flow.info.authUrl && flow.info.status !== 'failed') {
      this.finishFlow(flow, 'failed', '等待生成授权链接超时，请确认 CLI 已安装或展开代理设置后重试。');
    }
    return { ...flow.info };
  }

  getFlow(flowId: string): OAuthSessionInfo | null {
    const f = this.flows.get(flowId);
    return f ? { ...f.info } : null;
  }

  async submitCode(flowId: string, rawCode: string): Promise<OAuthSessionInfo> {
    const flow = this.flows.get(flowId);
    if (!flow) throw new Error('授权会话不存在或已过期，请重新获取授权链接。');
    if (flow.info.status !== 'waiting_code' || !flow.child) throw new Error(`当前授权状态不可提交授权码 (${flow.info.status})。`);
    const code = extractAuthorizationCode(rawCode);
    if (!code) throw new Error('请输入有效的授权码或回调链接。');

    const { preset } = flow.info;
    flow.info.status = 'exchanging';
    flow.cleanLog = '';
    flow.child.stdin.write(preset === 'agy' || preset === 'gemini' ? `${code}\r` : `${code}\n`);

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (inspectLocalCliAuth(flow.stageDir)[preset]?.loggedIn) {
        await sleep(preset === 'gemini' ? 1200 : 400);
        const logEmail = flow.cleanLog.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)?.[0];
        const acct = inspectLocalCliAuth(flow.stageDir)[preset]?.account || logEmail;
        const profileId = flow.targetProfileId || slugifyAccountId(acct);
        const label = acct || (preset === 'claude' ? 'Claude 账号' : 'Antigravity 账号');
        const destHome = this.resolveProfileHome(preset, profileId);
        copyCredsToProfile(preset, flow.stageDir, destHome);
        writeMeta(destHome, label, acct);

        const cur = this.settings.get();
        this.settings.update({
          chatEngine: 'acp',
          acp: { ...cur.acp, preset, profileId, authMethod: preset === 'gemini' ? 'oauth-personal' : '' },
        });
        await this.onActivated?.();
        flow.info.profileId = profileId;
        flow.info.label = label;
        flow.info.account = acct;
        this.finishFlow(flow, 'succeeded', acct ? `已自动识别并授权账号 ${acct}` : '已成功换取 Token 并完成授权');
        return { ...flow.info };
      }
      if (/couldn't log in:|Failed to authenticate|invalid_grant|ETIMEDOUT|ECONNREFUSED|fetch failed/i.test(flow.cleanLog) || !flow.child) {
        const net = /ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(flow.cleanLog);
        this.finishFlow(flow, 'failed', net
          ? '换取 Token 时网络连接上游失败，请展开下方「网络代理」填写可达的代理地址后重试。'
          : `授权码无效或已过期，请重新获取授权链接重试。(${flow.cleanLog.slice(-240).trim()})`);
        return { ...flow.info };
      }
      await sleep(250);
    }

    this.finishFlow(flow, 'failed', '换取 Token 超时 (25s)：如果使用 WSL2，请确认「网络代理」已配置并可连通上游。');
    return { ...flow.info };
  }

  cancelFlow(flowId: string): { cancelled: boolean } {
    const flow = this.flows.get(flowId);
    if (!flow) return { cancelled: false };
    this.finishFlow(flow, 'cancelled', '已取消授权');
    return { cancelled: true };
  }

  deleteProfile(preset: AcpPreset, profileId: string): boolean {
    if (!profileId || profileId === 'default' || !VALID_ID.test(profileId)) return false;
    const dir = this.resolveProfileHome(preset, profileId);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    const cur = this.settings.get();
    if (cur.acp.preset === preset && cur.acp.profileId === profileId) {
      this.settings.update({ acp: { ...cur.acp, profileId: 'default' } });
    }
    return true;
  }

  dispose(): void {
    for (const flow of this.flows.values()) this.finishFlow(flow, 'cancelled', 'service stopping');
  }

  private finishFlow(flow: ActiveFlow, status: OAuthSessionInfo['status'], detail: string): void {
    clearTimeout(flow.timer);
    if (flow.child) { try { flow.child.kill('SIGKILL'); } catch {} flow.child = null; }
    try { fs.rmSync(flow.stageDir, { recursive: true, force: true }); } catch {}
    flow.info.status = status;
    flow.info.detail = detail;
  }
}
