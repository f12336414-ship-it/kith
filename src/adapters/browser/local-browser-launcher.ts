import {proveBrowserLaunch,stopUnprovenBrowser,type BrowserLaunchIdentity} from './browser-launch-proof.js';
import {beginBrowserLaunch,browserLaunchPending,browserProfileIdentity,recordBrowserRoute,verifiedBrowserRoute} from './browser-route-proof.js';
import { hideProfileWindow, macBackground, showProfileWindow } from './mac-background.js';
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
  openOrFocusCdpTab,
  resolveBrowserWsUrl,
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
  private launching:Promise<boolean>|null=null;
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
      const res = await fetch(`${this.cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500),redirect:'error' });
      return res.ok ? await resolveBrowserWsUrl(res) : null;
    } catch {
      return null;
    }
  }

  private launchProfilePath(){return isWindowsHostBrowserMode()?path.win32.normalize(this.windowsConfig().profileDir):fs.realpathSync(this.profileDir);}
  private networkRoute() {
    const globalProxy=resolveBrowserProxyUrl(this.getProxyUrl?.(),this.getProxyUrl?{}:process.env)??'';
    const effectiveProxy=isWindowsHostBrowserMode()?this.windowsConfig().proxyUrl??'':globalProxy;
    if(isWindowsHostBrowserMode()&&globalProxy&&!effectiveProxy)throw Error('Windows 宿主浏览器需明确配置可达代理');
    return {globalProxy,effectiveProxy};
  }
  async verifiedBrowserWs():Promise<string|null>{
    try{
      const route=this.networkRoute(),launchProfile=this.launchProfilePath(),ws=await this.fetchVersionWs();
      if(!ws||!await verifiedBrowserRoute(this.profileDir,launchProfile,ws,route.globalProxy,route.effectiveProxy))return null;
      const current=this.networkRoute();
      return current.globalProxy===route.globalProxy&&current.effectiveProxy===route.effectiveProxy&&this.launchProfilePath()===launchProfile?ws:null;
    }catch{return null;}
  }
  async isRunning(): Promise<boolean> {return Boolean(await this.verifiedBrowserWs());}

  warmUp(): void {
    if (isWindowsHostBrowserMode()) void this.ensureRunning().catch(() => undefined);
  }

  async ensureRunning(): Promise<boolean> {
    if(!this.launching)this.launching=this.startOrVerify().finally(()=>{this.launching=null;});
    return this.launching;
  }
  private async startOrVerify():Promise<boolean>{
    try{
      if(await this.isRunning())return true;
      // Do not kill an active owner browser, attach to an unverified process, or start a second one on its port.
      if(await this.fetchVersionWs())return false;
      const route=this.networkRoute();
      const started=isWindowsHostBrowserMode()?await this.spawnWindowsHost(route):await this.spawnLocalBrowser(route);
      return started.ok&&await this.isRunning();
    }catch{return false;}
  }

  async openUrl(rawUrl: string): Promise<BrowserLaunchResult> {
    const safeUrl=validateHttpUrl(rawUrl),alreadyRunning=await this.isRunning();
    if(!await this.ensureRunning()||!await this.isRunning())return {launched:false,alreadyRunning:false,cdpUrl:this.cdpUrl,message:browserLaunchPending(this.profileDir)?'上次专用浏览器退出未核实。请确认专用档案进程全部退出，再按文档清理启动待核实标记。':'浏览器路由未核实或已发生变化，请安全关闭原专用浏览器后重试，并检查代理配置'};
    const targetId=await openOrFocusCdpTab(this.cdpUrl,safeUrl,{protectedIds:this.coordinator?.getProtectedTargetIds(this.cdpUrl)});
    await this.hideWindow();
    return {launched:true,alreadyRunning,cdpUrl:this.cdpUrl,targetId,message:'专用浏览器已打开目标页面（档案登录态保留）'};
  }
  async openUrlForLogin(rawUrl: string): Promise<BrowserLaunchResult> {
    const safeUrl=validateHttpUrl(rawUrl),alreadyRunning=await this.isRunning();
    if(!await this.ensureRunning()||!await this.isRunning())return {launched:false,alreadyRunning:false,cdpUrl:this.cdpUrl,message:browserLaunchPending(this.profileDir)?'上次专用浏览器退出未核实。请确认专用档案进程全部退出，再按文档清理启动待核实标记。':'浏览器路由未核实或已发生变化，请安全关闭原专用浏览器后重试，并检查代理配置'};
    const targetId=await openOrFocusCdpTab(this.cdpUrl,safeUrl,{protectedIds:this.coordinator?.getProtectedTargetIds(this.cdpUrl)});
    await showProfileWindow(this.profileDir,this.cdpPort).catch(()=>undefined);
    return {launched:true,alreadyRunning,cdpUrl:this.cdpUrl,targetId,message:'已在专用浏览器打开登录页，登录完成后请点击「核对浏览器登录记录」'};
  }
  private async spawnLocalBrowser(route:{globalProxy:string;effectiveProxy:string}): Promise<{ ok: boolean; error?: string }> {
    const proxyUrl=route.effectiveProxy;
    const bin = resolveLocalBrowserBinary();
    if (!bin) {
      return { ok: false, error: '未找到本地 Chromium/Chrome，请安装 Playwright Chromium 或设置 KITH_BROWSER_BIN' };
    }
    fs.mkdirSync(this.profileDir, { recursive: true });
    const env: NodeJS.ProcessEnv = { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
    for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])delete env[key];
    const headless = await this.configureDisplayMode(env);
    const args = buildBrowserLaunchArgs({
      cdpPort: this.cdpPort,
      profileDir: this.launchProfilePath(),
      url: 'about:blank',
      proxyUrl,
      headless,
      disableDevShm: process.platform === 'linux',
    });
    const ok = await this.spawnAndWaitForCdp(bin, args, env, route, 8000);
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
  private async spawnWindowsHost(route:{globalProxy:string;effectiveProxy:string}): Promise<{ ok: boolean; error?: string; cdpPort: number }> {
    const cfg = this.windowsConfig();
    if (!cfg.bin) {
      return { ok: false, cdpPort: cfg.cdpPort, error: '未找到 Windows Chrome/Edge，请安装 Chrome 或设置 KITH_BROWSER_WIN_BIN' };
    }
    this.mode = cfg.background ? 'headless' : 'desktop';
    const args = buildBrowserLaunchArgs({
      cdpPort: cfg.cdpPort,
      profileDir: path.win32.normalize(cfg.profileDir),
      url: 'about:blank',
      proxyUrl: route.effectiveProxy,
      headless: cfg.background,
      hideAutomation: !cfg.background,
      disableDevShm: false,
      userAgent: cfg.userAgent,
    });
    const ok = await this.spawnAndWaitForCdp(cfg.bin, args, undefined, route, 12_000);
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
    route:{globalProxy:string;effectiveProxy:string},
    timeoutMs: number
  ): Promise<boolean> {
    if(await this.fetchVersionWs())return false;
    const settle=beginBrowserLaunch(this.profileDir),ownedPosixGroup=process.platform!=='win32'&&!isWindowsHostBrowserMode();
    let child:ChildProcess|undefined,admitted=false,proof:BrowserLaunchIdentity|null=null;
    try{
      const launchProfileDir=this.launchProfilePath(),profileIdentity=browserProfileIdentity(this.profileDir,launchProfileDir);
      const profileArgs=args.filter(arg=>arg.startsWith('--user-data-dir='));
      if(profileArgs.length!==1||profileArgs[0]!=='--user-data-dir='+launchProfileDir)return false;
      child=spawn(bin,['--remote-debugging-pipe',...args],{detached:true,stdio:['ignore','ignore','ignore','pipe','pipe'],...(env?{env}:{})});
      let launchError:Error|undefined;
      child.once('error',err=>{launchError=err;});
      this.launchedPid=child.pid??null;
      child.unref();
      const deadline=Date.now()+timeoutMs;
      while(!launchError&&child.exitCode===null&&child.signalCode===null&&Date.now()<deadline){
        const ws=await this.fetchVersionWs();
        if(ws){
          proof=await proveBrowserLaunch(child,ws);
          if(!proof||child.exitCode!==null||child.signalCode!==null||ws!==await this.fetchVersionWs())return false;
          if(this.launchProfilePath()!==launchProfileDir)return false;
          recordBrowserRoute(this.profileDir,{launchProfileDir,profileIdentity,wsUrl:ws,...route,contextId:proof.contextId});
          settle();
          admitted=true;return true;
        }
        await new Promise(r=>setTimeout(r,250));
      }
      return false;
    }finally{
      // A previous or unrelated CDP is never terminated. This child has not been handed to a user.
      if(!admitted&&proof)await proof.dispose();
      if(admitted){/* receipt and pending marker settled together before admission */}
      else if(!child||await stopUnprovenBrowser(child,ownedPosixGroup)){
        this.launchedPid=null;
        try{settle();}catch{}
      }else{
        // A crash or unverified exit keeps the profile quarantined; never spin up more children.
        const own=child;
        own.once('exit',()=>{void stopUnprovenBrowser(own,ownedPosixGroup).then(ok=>{if(ok)settle();}).catch(()=>{});});
      }
    }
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
