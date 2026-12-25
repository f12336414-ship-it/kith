import { hideProfileWindow, macBackground } from './mac-background.js';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserLauncherPort } from '../../contracts/ports.js';
import type { BrowserLaunchResult } from '../../contracts/runtime-types.js';
import type { BrowserLaunchMode, BrowserSessionCoordinatorPort } from '../../contracts/web-ports.js';
import {
  buildBrowserLaunchArgs,
  hasLinuxBinary,
  isWindowsHostBrowserMode,
  resolveBrowserProxyUrl,
  resolveLocalBrowserBinary,
  resolveWindowsHostConfig,
  resolveWindowsProfileDir,
  startXvfbDisplay,
  validateHttpUrl,
} from './browser-launch-config.js';
import {
  ensureProfileSentinel,
  openOrFocusCdpTab,
  readProfileSentinel,
  resolveBrowserWsUrl,
  stampProfile,
  verifyProfile,
} from './cdp-profile.js';

export { buildBrowserLaunchArgs, resolveBrowserProxyUrl, resolveWindowsProfileDir };

export class LocalBrowserLauncher implements BrowserLauncherPort {
  private readonly profileDir: string;
  readonly cdpUrl: string;
  mode: BrowserLaunchMode = process.platform === 'win32' || macBackground()
    ? 'desktop'
    : (process.env.KITH_BROWSER_MODE || '').trim().toLowerCase() === 'xvfb'
      ? 'xvfb'
      : (isWindowsHostBrowserMode() && !resolveWindowsHostConfig().background ? 'desktop' : 'headless');
  private launchedPid: number | null = null;
  private launchedProxyUrl: string | null = null;
  private xvfbChild: ChildProcess | null = null;
  private xvfbDisplay: string | null = null;

  constructor(
    workspaceDir: string,
    private readonly cdpPort = Number(process.env.KITH_BROWSER_CDP_PORT || 9222),
    private readonly getProxyUrl?: () => string | undefined,
    private readonly profile = '', private readonly ensureBridge?: () => void,
    private readonly coordinator?: BrowserSessionCoordinatorPort
  ) {
    this.profileDir = profile ? path.join(workspaceDir, 'browser-profiles', profile) : path.join(workspaceDir, 'browser-profile');
    this.cdpUrl = `http://127.0.0.1:${this.cdpPort}`;
  }

  hideWindow() { return hideProfileWindow(this.profileDir, this.cdpPort); }
  get profileName(): string { return this.profile || 'default'; }

  dispose(): void {
    if (this.xvfbChild) {
      try { this.xvfbChild.kill('SIGTERM'); } catch {}
      this.xvfbChild = null;
      this.xvfbDisplay = null;
    }
  }

  private windowsConfig() {
    const cfg = resolveWindowsHostConfig();
    return this.profile ? { ...cfg, profileDir: resolveWindowsProfileDir(cfg.profileDir, this.profile), cdpPort: this.cdpPort + 1 } : cfg;
  }
  private async fetchVersionWs(): Promise<string | null> {
    this.ensureBridge?.();
    try {
      const res = await fetch(`${this.cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
      return res.ok ? await resolveBrowserWsUrl(res) : null;
    } catch {
      return null;
    }
  }

  async isRunning(): Promise<boolean> {
    this.ensureBridge?.();
    try {
      if (!this.profile) {
        const res = await fetch(`${this.cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) });
        return res.ok;
      }
      const sentinel = readProfileSentinel(this.profileDir);
      if (!sentinel) return false;
      const wsUrl = await this.fetchVersionWs();
      return wsUrl ? await verifyProfile(wsUrl, sentinel) : false;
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
        const targetId = await openOrFocusCdpTab(this.cdpUrl, safeUrl, { protectedIds: this.coordinator?.getProtectedTargetIds(this.cdpUrl) });
        await this.hideWindow();
        const message = this.mode === 'desktop' && !macBackground()
          ? '已在专用浏览器窗口中打开登录页'
          : '已在 Kith 内置浏览器中打开目标页面';
        return { launched: true, alreadyRunning: true, cdpUrl: this.cdpUrl, targetId, message };
      }
    }

    const started = await this.spawnLocalBrowser(proxyUrl);
    if (!started.ok) {
      return { launched: false, alreadyRunning: false, cdpUrl: this.cdpUrl, message: started.error! };
    }
    const targetId = await openOrFocusCdpTab(this.cdpUrl, safeUrl, { protectedIds: this.coordinator?.getProtectedTargetIds(this.cdpUrl) });
    await this.hideWindow();
    const message = this.mode === 'desktop' && !macBackground()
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
    const args = buildBrowserLaunchArgs({
      cdpPort: this.cdpPort,
      profileDir: this.profileDir,
      url: 'about:blank',
      proxyUrl,
      headless,
      disableDevShm: process.platform === 'linux',
    });
    const ok = await this.spawnAndWaitForCdp(bin, args, env, proxyUrl ?? '', 8000);
    if (ok && macBackground() && this.launchedPid) {
      try { await this.hideWindow(); }
      catch { return { ok: false, error: 'Chrome 已启动，但未能隐藏独立窗口' }; }
    }
    if (ok) return { ok: true };
    const msg = this.profile
      ? '独立浏览器档案未能启动，或目标 CDP 端口已被其他浏览器占用'
      : '浏览器已拉起但调试端口暂未就绪，请稍候点击「重新连接」';
    return { ok: false, error: msg };
  }
  private async openWindowsHostUrl(safeUrl: string): Promise<BrowserLaunchResult> {
    const protectedIds = this.coordinator?.getProtectedTargetIds(this.cdpUrl);
    if (await this.isRunning()) {
      const targetId = await openOrFocusCdpTab(this.cdpUrl, safeUrl, { protectedIds });
      const message = this.mode === 'headless'
        ? '已在 Windows 后台 Chrome 中打开目标页面'
        : '已在 Windows 桌面浏览器中打开目标页面';
      return { launched: true, alreadyRunning: true, cdpUrl: this.cdpUrl, targetId, message };
    }
    const started = await this.spawnWindowsHost();
    if (!started.ok) {
      return { launched: false, alreadyRunning: false, cdpUrl: this.cdpUrl, message: started.error! };
    }
    const targetId = await openOrFocusCdpTab(this.cdpUrl, safeUrl, { protectedIds });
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
    if (ok) return { ok: true, cdpPort: cfg.cdpPort };
    const msg = this.profile
      ? `独立 Windows Chrome 档案（端口 ${cfg.cdpPort}）未能启动或校验通过，请检查端口是否被其他浏览器占用`
      : `Windows Chrome 已拉起但未能通过 wsl-cdp-bridge 连接到端口 ${cfg.cdpPort}，请检查 wsl-cdp-bridge 服务状态`;
    return { ok: false, cdpPort: cfg.cdpPort, error: msg };
  }
  private async spawnAndWaitForCdp(
    bin: string,
    args: string[],
    env: NodeJS.ProcessEnv | undefined,
    proxyKey: string,
    timeoutMs: number
  ): Promise<boolean> {
    if (this.profile) {
      const existingWs = await this.fetchVersionWs();
      if (existingWs) {
        const sentinel = readProfileSentinel(this.profileDir);
        return Boolean(sentinel && (await verifyProfile(existingWs, sentinel)));
      }
    }
    const child = spawn(bin, args, { detached: true, stdio: 'ignore', ...(env ? { env } : {}) });
    let launchError: Error | undefined;
    child.once('error', (err) => { launchError = err; });
    this.launchedPid = child.pid ?? null;
    this.launchedProxyUrl = proxyKey;
    child.unref();

    const deadline = Date.now() + timeoutMs;
    while (!launchError && Date.now() < deadline) {
      if (!this.profile) {
        if (await this.isRunning()) return true;
      } else {
        const wsUrl = await this.fetchVersionWs();
        if (wsUrl) {
          const sentinel = ensureProfileSentinel(this.profileDir);
          if (await verifyProfile(wsUrl, sentinel)) return true;
          if (await stampProfile(wsUrl, sentinel)) return true;
        }
      }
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
    if (desired === 'desktop' || macBackground()) {
      if (process.platform === 'linux') {
        if (!env.DISPLAY && fs.existsSync('/tmp/.X11-unix/X0')) env.DISPLAY = ':0';
        if (!env.WAYLAND_DISPLAY && fs.existsSync('/mnt/wslg/runtime-dir/wayland-0')) env.WAYLAND_DISPLAY = 'wayland-0';
      }
      this.mode = 'desktop';
      return false;
    }
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    if (process.platform === 'linux' && desired !== 'headless' && hasLinuxBinary('Xvfb')) {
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
    const started = await startXvfbDisplay();
    if (!started) return null;
    this.xvfbChild = started.child;
    this.xvfbDisplay = started.display;
    return started.display;
  }
}
