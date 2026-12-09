import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCliProvider, type CliOAuthSpec } from '../../contracts/cli-providers.js';
import type { OAuthPort, SettingsPort } from '../../contracts/ports.js';
import type { AcpPreset, AuthProfileInfo, OAuthSessionInfo } from '../../contracts/settings-types.js';
import { inspectLocalCliAuth } from './auth-inspector.js';
import {
  VALID_PROFILE_ID,
  copyCredsToProfile,
  extractAuthorizationCode,
  readProfileMeta,
  slugifyAccountId,
  spawnOAuthProcess,
  stripAnsi,
  writeProfileMeta,
} from './oauth-helpers.js';

export { extractAuthorizationCode };

interface ActiveFlow {
  info: OAuthSessionInfo;
  oauth: CliOAuthSpec;
  stageDir: string;
  targetProfileId?: string;
  child: ChildProcessWithoutNullStreams | null;
  cleanLog: string;
  timer: ReturnType<typeof setTimeout>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OAuthManager implements OAuthPort {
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
    if (!VALID_PROFILE_ID.test(profileId) || !VALID_PROFILE_ID.test(preset)) throw new Error('Invalid profileId or preset.');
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
      const meta = readProfileMeta(dir);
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
    const provider = getCliProvider(preset);
    const oauth = provider?.oauth;
    if (!provider || !oauth) {
      throw new Error(`当前仅支持 agy、claude 与 gemini 的网页 OAuth URL 登录（收到: ${preset}）。`);
    }
    if (oauth.requiresLinuxPty && process.platform !== 'linux') {
      throw new Error('Google 网页授权 URL 生成依赖 Linux/WSL2 终端环境，请在 WSL2 中运行 Kith 服务。');
    }
    if (input.proxyUrl !== undefined) {
      const cur = this.settings.get();
      this.settings.update({ network: { ...cur.network, proxyUrl: input.proxyUrl.trim() } });
    }

    const targetProfileId = input.profileId && input.profileId !== 'default' && VALID_PROFILE_ID.test(input.profileId) ? input.profileId : undefined;
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-oauth-stage-'));
    try { fs.chmodSync(stageDir, 0o700); } catch {}
    if (oauth.seedGeminiOAuthSettings) {
      const gemDir = path.join(stageDir, '.gemini');
      fs.mkdirSync(gemDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(gemDir, 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }, null, 2) + '\n', { mode: 0o600 });
    }

    const proxy = this.settings.get().network?.proxyUrl?.trim();
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: stageDir, USERPROFILE: stageDir, NO_BROWSER: 'true', TERM: 'xterm-256color',
      ...(proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, ALL_PROXY: proxy } : {}),
    };
    const child = spawnOAuthProcess(preset, oauth, stageDir, env);
    const flowId = `oauth_${crypto.randomUUID().slice(0, 10)}`;
    const flow: ActiveFlow = {
      info: { flowId, preset, profileId: targetProfileId || 'pending', label: input.label?.trim() || oauth.defaultLabel, status: 'starting' },
      oauth, stageDir, targetProfileId, child, cleanLog: '',
      timer: setTimeout(() => this.finishFlow(flow, 'cancelled', '授权超时已自动取消'), 5 * 60_000),
    };
    flow.timer.unref();
    this.flows.set(flowId, flow);

    const urlRe = new RegExp(oauth.urlPattern);
    const onChunk = (buf: Buffer) => {
      flow.cleanLog = (flow.cleanLog + stripAnsi(buf.toString('utf8'))).slice(-12_000);
      if (!flow.info.authUrl) {
        const url = flow.cleanLog.match(urlRe)?.[0];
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
    flow.child.stdin.write(`${code}${flow.oauth.lineEnding}`);

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (inspectLocalCliAuth(flow.stageDir)[preset]?.loggedIn) {
        await sleep(flow.oauth.settleMs);
        const logEmail = flow.cleanLog.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/)?.[0];
        const acct = inspectLocalCliAuth(flow.stageDir)[preset]?.account || logEmail;
        const profileId = flow.targetProfileId || slugifyAccountId(acct);
        const label = acct || flow.oauth.accountFallbackLabel;
        const destHome = this.resolveProfileHome(preset, profileId);
        copyCredsToProfile(flow.oauth, flow.stageDir, destHome);
        writeProfileMeta(destHome, label, acct);

        const cur = this.settings.get();
        this.settings.update({
          chatEngine: 'acp',
          acp: { ...cur.acp, preset, profileId, authMethod: getCliProvider(preset)?.oauthAuthMethod ?? '' },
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
    if (!profileId || profileId === 'default' || !VALID_PROFILE_ID.test(profileId)) return false;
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
    this.flows.clear();
  }

  private finishFlow(flow: ActiveFlow, status: OAuthSessionInfo['status'], detail: string): void {
    clearTimeout(flow.timer);
    if (flow.child) { try { flow.child.kill('SIGKILL'); } catch {} flow.child = null; }
    try { fs.rmSync(flow.stageDir, { recursive: true, force: true }); } catch {}
    flow.info.status = status;
    flow.info.detail = detail;
    if (this.flows.size > 50) {
      const oldest = this.flows.keys().next().value;
      if (oldest && oldest !== flow.info.flowId) this.flows.delete(oldest);
    }
  }
}
