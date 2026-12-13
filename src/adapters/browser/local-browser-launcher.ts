import { verifyProfile } from './cdp-profile.js';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserLauncherPort } from '../../contracts/ports.js';
import type { BrowserLaunchResult } from '../../contracts/runtime-types.js';
import type { BrowserLaunchMode } from '../../contracts/web-ports.js';
import {
  buildBrowserLaunchArgs,
  isWindowsHostBrowserMode,
  resolveBrowserProxyUrl,
  resolveLocalBrowserBinary,
  resolveWindowsHostConfig,
  validateHttpUrl,
} from './browser-launch-config.js';

export { buildBrowserLaunchArgs, resolveBrowserProxyUrl };

function hasLinuxBinary(cmd: string): boolean {
  try {
    return Boolean(execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return false;
  }
}

export class LocalBrowserLauncher implements BrowserLauncherPort {
  private readonly profileDir: string;
  readonly cdpUrl: string;
  mode: BrowserLaunchMode = process.platform === 'win32'
    ? 'desktop'
    : (isWindowsHostBrowserMode() && !resolveWindowsHostConfig().background ? 'desktop' : 'headless');
  private launchedPid: number | null = null;
  private launchedProxyUrl: string | null = null;
  private xvfbChild: ChildProcess | null = null;
  private xvfbDisplay: string | null = null;

  constructor(
    workspaceDir: string,
    private readonly cdpPort = Number(process.env.KITH_BROWSER_CDP_PORT || 9222),
    private readonly getProxyUrl?: () => string | undefined,
    private readonly profile = '', private readonly ensureBridge?: () => void
  ) {
    this.profileDir = profile ? path.join(workspaceDir, 'browser-profiles', profile) : path.join(workspaceDir, 'browser-profile');
    this.cdpUrl = `http://127.0.0.1:${this.cdpPort}`;
  }

  dispose(): void {
    if (this.xvfbChild) {
      try { this.xvfbChild.kill('SIGTERM'); } catch {}
      this.xvfbChild = null;
      this.xvfbDisplay = null;
    }
  }

  private windowsConfig() {
    const cfg = resolveWindowsHostConfig();
    return this.profile ? { ...cfg, profileDir: path.win32.join(cfg.profileDir + 's', this.profile), cdpPort: this.cdpPort + 1 } : cfg;
  }

  async isRunning(): Promise<boolean> {
    this.ensureBridge?.();
    try {
      const res = await fetch(`${this.cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok || !this.profile) return res.ok;
      return await verifyProfile(res, isWindowsHostBrowserMode() ? this.windowsConfig().profileDir : this.profileDir);
    } catch {
      return false;
    }
  }

  warmUp(): void {
    if (isWindowsHostBrowserMode()) {
      void this.ensureRunning().catch(() => undefined);
    }
  }

  async ensureRunning(): Promise<boolean> {
    if (await this.isRunning()) return true;
    if (isWindowsHostBrowserMode()) return (await this.spawnWindowsHost()).ok;
    const proxyUrl = resolveBrowserProxyUrl(this.getProxyUrl?.());
    return (await this.spawnLocalBrowser(proxyUrl)).ok;
  }

  async openUrl(rawUrl: string): Promise<BrowserLaunchResult> {
    const safeUrl = validateHttpUrl(rawUrl);
    if (isWindowsHostBrowserMode()) return this.openWindowsHostUrl(safeUrl);

    const proxyUrl = resolveBrowserProxyUrl(this.getProxyUrl?.());
    if (await this.isRunning()) {
      if (this.launchedProxyUrl !== null && this.launchedProxyUrl !== (proxyUrl ?? '') && this.launchedPid) {
        try { process.kill(this.launchedPid, 'SIGTERM'); } catch {}
        const stopAt = Date.now() + 2000;
        while (Date.now() < stopAt && (await this.isRunning())) await new Promise((r) => setTimeout(r, 150));
        this.launchedPid = null;
      } else {
        const targetId = await this.openOrFocusTab(safeUrl);
        const message = this.mode === 'desktop'
          ? '已在专用浏览器窗口中打开登录页'
          : '已在 Kith 内置浏览器中打开目标页面';
        return { launched: true, alreadyRunning: true, cdpUrl: this.cdpUrl, targetId, message };
      }
    }

    const started = await this.spawnLocalBrowser(proxyUrl);
    if (!started.ok) {
      return { launched: false, alreadyRunning: false, cdpUrl: this.cdpUrl, message: started.error! };
    }
    const targetId = await this.openOrFocusTab(safeUrl);
    const message = this.mode === 'desktop'
      ? '已自动弹出专用登录浏览器，完成后点击下方确认（登录态将持久保留）'
      : '内置浏览器已在后台就绪，可直接在下方实时窗口操作登录（登录态将持久保留）';
    return { launched: true, alreadyRunning: false, cdpUrl: this.cdpUrl, targetId, message };
  }

  private async spawnLocalBrowser(proxyUrl?: string): Promise<{ ok: boolean; error?: string }> {
    const bin = resolveLocalBrowserBinary();
    if (!bin) {
      return { ok: false, error: '未找到本地 Chromium/Chrome，请安装 Playwright Chromium 或设置 KITH_BROWSER_BIN' };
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
    const headless = await this.configureDisplayMode(env);
    const args = buildBrowserLaunchArgs({ cdpPort: this.cdpPort, profileDir: this.profileDir, url: 'about:blank', proxyUrl, headless });
    const ok = await this.spawnAndWaitForCdp(bin, args, env, proxyUrl ?? '', 8000);
    return ok ? { ok: true } : { ok: false, error: '浏览器已拉起但调试端口暂未就绪，请稍候点击「重新连接」' };
  }

  private async openWindowsHostUrl(safeUrl: string): Promise<BrowserLaunchResult> {
    if (await this.isRunning()) {
      const targetId = await this.openOrFocusTab(safeUrl);
      const message = this.mode === 'headless'
        ? '已在 Windows 后台 Chrome 中打开目标页面'
        : '已在 Windows 桌面浏览器中打开目标页面';
      return { launched: true, alreadyRunning: true, cdpUrl: this.cdpUrl, targetId, message };
    }
    const started = await this.spawnWindowsHost();
    if (!started.ok) {
      return { launched: false, alreadyRunning: false, cdpUrl: this.cdpUrl, message: started.error! };
    }
    const targetId = await this.openOrFocusTab(safeUrl);
    const message = this.mode === 'headless'
      ? 'Windows 后台 Chrome 已就绪，可直接在下方实时窗口操作登录（登录态将持久保留）'
      : '已自动启动 Windows 原生 Chrome，可直接操作或在下方实时窗口登录（登录态将持久保留）';
    return {
      launched: true,
      alreadyRunning: false,
      cdpUrl: this.cdpUrl,
      targetId,
      message,
    };
  }

  private async spawnWindowsHost(): Promise<{ ok: boolean; error?: string; cdpPort: number }> {
    const cfg = this.windowsConfig();
    if (!cfg.bin) {
      return { ok: false, cdpPort: cfg.cdpPort, error: '未找到 Windows Chrome/Edge，请安装 Chrome 或设置 KITH_BROWSER_WIN_BIN' };
    }
    this.mode = cfg.background ? 'headless' : 'desktop';
    const args = buildBrowserLaunchArgs({
      cdpPort: cfg.cdpPort,
      profileDir: cfg.profileDir,
      url: 'about:blank',
      proxyUrl: cfg.proxyUrl,
      headless: cfg.background,
      hideAutomation: !cfg.background,
      disableDevShm: false,
      userAgent: cfg.userAgent,
    });
    const ok = await this.spawnAndWaitForCdp(cfg.bin, args, undefined, cfg.proxyUrl ?? '', 12_000);
    return ok
      ? { ok: true, cdpPort: cfg.cdpPort }
      : { ok: false, cdpPort: cfg.cdpPort, error: `Windows Chrome 已拉起但未能通过 wsl-cdp-bridge 连接到端口 ${cfg.cdpPort}，请检查 wsl-cdp-bridge 服务状态` };
  }

  private async spawnAndWaitForCdp(
    bin: string,
    args: string[],
    env: NodeJS.ProcessEnv | undefined,
    proxyKey: string,
    timeoutMs: number
  ): Promise<boolean> {
    if (this.profile) args.unshift('--enable-automation');
    const child = spawn(bin, args, { detached: true, stdio: 'ignore', ...(env ? { env } : {}) });
    let launchError: Error | undefined;
    child.once('error', (err) => { launchError = err; });
    this.launchedPid = child.pid ?? null;
    this.launchedProxyUrl = proxyKey;
    child.unref();

    const deadline = Date.now() + timeoutMs;
    while (!launchError && Date.now() < deadline) {
      if (await this.isRunning()) return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }

  private async configureDisplayMode(env: NodeJS.ProcessEnv): Promise<boolean> {
    if (process.platform === 'win32') {
      this.mode = 'desktop';
      return false;
    }
    const desired = (process.env.KITH_BROWSER_MODE || 'embedded').trim().toLowerCase();
    if (desired === 'desktop') {
      if (!env.DISPLAY && fs.existsSync('/tmp/.X11-unix/X0')) env.DISPLAY = ':0';
      if (!env.WAYLAND_DISPLAY && fs.existsSync('/mnt/wslg/runtime-dir/wayland-0')) env.WAYLAND_DISPLAY = 'wayland-0';
      this.mode = 'desktop';
      return false;
    }
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    if (desired !== 'headless' && hasLinuxBinary('Xvfb')) {
      const display = await this.ensureXvfb();
      if (display) {
        env.DISPLAY = display;
        this.mode = 'xvfb';
        return false;
      }
    }
    this.mode = 'headless';
    return true;
  }

  private async ensureXvfb(): Promise<string | null> {
    if (this.xvfbChild && !this.xvfbChild.killed && this.xvfbDisplay) return this.xvfbDisplay;
    for (let n = 99; n <= 120; n += 1) {
      const sock = `/tmp/.X11-unix/X${n}`;
      if (fs.existsSync(sock)) continue;
      const display = `:${n}`;
      const xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x860x24', '-nolisten', 'tcp'], {
        detached: true,
        stdio: 'ignore',
      });
      xvfb.unref();
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (fs.existsSync(sock)) {
          this.xvfbChild = xvfb;
          this.xvfbDisplay = display;
          return display;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      try { xvfb.kill('SIGTERM'); } catch {}
    }
    return null;
  }

  private async openOrFocusTab(safeUrl: string): Promise<string> {
    const listRes = await fetch(`${this.cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
    if (!listRes.ok) throw new Error('无法读取内置浏览器标签页');
    const tabs = (await listRes.json()) as Array<{ id?: string; type?: string; url?: string }>;
    const match = tabs.find((t) => t.type === 'page' && t.id && t.url === safeUrl);
    if (match?.id) {
      const res = await fetch(`${this.cdpUrl}/json/activate/${encodeURIComponent(match.id)}`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return match.id;
    }

    const url = `${this.cdpUrl}/json/new?${encodeURIComponent(safeUrl)}`;
    let res = await fetch(url, { method: 'PUT', signal: AbortSignal.timeout(3000) });
    if (res.status === 405) res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error('内置浏览器打不开指定网址');
    const tab = (await res.json()) as { id?: string };
    if (!tab.id) throw new Error('内置浏览器未返回目标标签');
    return tab.id;
  }
}
