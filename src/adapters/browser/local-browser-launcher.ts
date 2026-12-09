import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserLauncherPort } from '../../contracts/ports.js';
import type { BrowserLaunchResult } from '../../contracts/runtime-types.js';

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

function validateHttpUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export function resolveBrowserProxyUrl(configured?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = configured?.trim() || env.HTTPS_PROXY?.trim() || env.HTTP_PROXY?.trim()
    || env.ALL_PROXY?.trim() || env.https_proxy?.trim() || env.http_proxy?.trim() || env.all_proxy?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function buildBrowserLaunchArgs(opts: { cdpPort: number; profileDir: string; url: string; proxyUrl?: string }): string[] {
  const args = [
    `--remote-debugging-port=${opts.cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${opts.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--window-size=1180,820',
  ];
  if (opts.proxyUrl) {
    args.push(`--proxy-server=${opts.proxyUrl}`, '--proxy-bypass-list=127.0.0.1;localhost');
  }
  args.push(opts.url);
  return args;
}

export class LocalBrowserLauncher implements BrowserLauncherPort {
  private readonly profileDir: string;
  readonly cdpUrl: string;
  private launchedPid: number | null = null;
  private launchedProxyUrl: string | null = null;

  constructor(
    workspaceDir: string,
    private readonly cdpPort = Number(process.env.KITH_BROWSER_CDP_PORT || 9222),
    private readonly getProxyUrl?: () => string | undefined
  ) {
    this.profileDir = path.join(workspaceDir, 'browser-profile');
    this.cdpUrl = `http://127.0.0.1:${this.cdpPort}`;
  }

  async isRunning(): Promise<boolean> {
    try {
      const res = await fetch(`${this.cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async openUrl(rawUrl: string): Promise<BrowserLaunchResult> {
    const safeUrl = validateHttpUrl(rawUrl);
    const proxyUrl = resolveBrowserProxyUrl(this.getProxyUrl?.());
    if (await this.isRunning()) {
      if (this.launchedProxyUrl !== null && this.launchedProxyUrl !== (proxyUrl ?? '') && this.launchedPid) {
        try { process.kill(this.launchedPid, 'SIGTERM'); } catch {}
        const stopAt = Date.now() + 2000;
        while (Date.now() < stopAt && (await this.isRunning())) await new Promise((r) => setTimeout(r, 150));
        this.launchedPid = null;
      } else {
        await this.openOrFocusTab(safeUrl);
        return { launched: true, alreadyRunning: true, cdpUrl: this.cdpUrl, message: '已在专用浏览器窗口中打开登录页' };
      }
    }

    const bin = this.resolveBinary();
    if (!bin) {
      return {
        launched: false,
        alreadyRunning: false,
        cdpUrl: this.cdpUrl,
        message: '未找到本地 Chromium/Chrome，请安装 Playwright Chromium 或设置 KITH_BROWSER_BIN',
      };
    }

    fs.mkdirSync(this.profileDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
    if (proxyUrl) {
      env.HTTP_PROXY = proxyUrl;
      env.HTTPS_PROXY = proxyUrl;
      env.ALL_PROXY = proxyUrl;
      env.http_proxy = proxyUrl;
      env.https_proxy = proxyUrl;
      env.all_proxy = proxyUrl;
    }
    if (process.platform !== 'win32') {
      if (!env.DISPLAY && fs.existsSync('/tmp/.X11-unix/X0')) env.DISPLAY = ':0';
      if (!env.WAYLAND_DISPLAY && fs.existsSync('/mnt/wslg/runtime-dir/wayland-0')) env.WAYLAND_DISPLAY = 'wayland-0';
    }

    const args = buildBrowserLaunchArgs({ cdpPort: this.cdpPort, profileDir: this.profileDir, url: safeUrl, proxyUrl });
    const child = spawn(bin, args, { detached: true, stdio: 'ignore', env });
    this.launchedPid = child.pid ?? null;
    this.launchedProxyUrl = proxyUrl ?? '';
    child.unref();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await this.isRunning()) {
        return {
          launched: true,
          alreadyRunning: false,
          cdpUrl: this.cdpUrl,
          message: '已自动弹出专用登录浏览器，完成后点击下方确认（登录态将持久保留）',
        };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return {
      launched: false,
      alreadyRunning: false,
      cdpUrl: this.cdpUrl,
      message: '浏览器已拉起但调试端口暂未就绪，请稍候点击「重新打开浏览器」',
    };
  }

  private async openOrFocusTab(safeUrl: string): Promise<void> {
    try {
      const target = new URL(safeUrl);
      const listRes = await fetch(`${this.cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
      if (listRes.ok) {
        const tabs = (await listRes.json()) as Array<{ id?: string; type?: string; url?: string }>;
        const match = tabs.find((t) => {
          if (t.type !== 'page' || !t.id || !t.url) return false;
          if (t.url === safeUrl) return true;
          try {
            const u = new URL(t.url);
            return u.origin === target.origin && u.pathname === target.pathname;
          } catch { return false; }
        });
        if (match?.id) {
          await fetch(`${this.cdpUrl}/json/activate/${encodeURIComponent(match.id)}`, { signal: AbortSignal.timeout(2000) });
          return;
        }
      }
    } catch {}

    try {
      const putRes = await fetch(`${this.cdpUrl}/json/new?${encodeURIComponent(safeUrl)}`, {
        method: 'PUT',
        signal: AbortSignal.timeout(3000),
      });
      if (putRes.status === 405) {
        await fetch(`${this.cdpUrl}/json/new?${encodeURIComponent(safeUrl)}`, { signal: AbortSignal.timeout(3000) });
      }
    } catch {}
  }

  private resolveBinary(): string | null {
    const explicit = process.env.KITH_BROWSER_BIN?.trim();
    if (explicit && fs.existsSync(explicit)) return explicit;

    const pwRoot = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim() || path.join(os.homedir(), '.cache', 'ms-playwright');
    if (fs.existsSync(pwRoot)) {
      const dirs = fs.readdirSync(pwRoot)
        .filter((d) => /^chromium-\d+$/.test(d))
        .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
      for (const dir of dirs) {
        const candidates = process.platform === 'win32'
          ? [path.join(pwRoot, dir, 'chrome-win', 'chrome.exe'), path.join(pwRoot, dir, 'chrome-linux64', 'chrome')]
          : [path.join(pwRoot, dir, 'chrome-linux64', 'chrome'), path.join(pwRoot, dir, 'chrome-linux', 'chrome')];
        for (const c of candidates) {
          if (fs.existsSync(c)) return c;
        }
      }
    }

    if (process.platform === 'win32') {
      const winCandidates = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      ];
      return winCandidates.find((c) => fs.existsSync(c)) ?? null;
    }

    for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
      try {
        const found = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (found) return found.split(/\r?\n/)[0];
      } catch {}
    }
    return null;
  }
}
