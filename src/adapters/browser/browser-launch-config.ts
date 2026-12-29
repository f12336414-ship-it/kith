import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {configuredProxyUrl,proxyDriverOptions} from '../../contracts/configured-proxy.js';

const WINDOWS_HOST_BINARIES = [
  '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe',
];

const DEFAULT_WINDOWS_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

export interface WindowsHostBrowserConfig {
  bin: string | null;
  cdpPort: number;
  profileDir: string;
  proxyUrl?: string;
  background: boolean;
  userAgent?: string;
}

/** Validate an HTTP/HTTPS navigation URL before passing it to Chrome or CDP. */
export function validateHttpUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** Resolve an explicit or environment proxy URL when its protocol is allowed. */
export function resolveBrowserProxyUrl(configured?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = configured?.trim() || env.HTTPS_PROXY?.trim() || env.HTTP_PROXY?.trim()
    || env.ALL_PROXY?.trim() || env.https_proxy?.trim() || env.http_proxy?.trim() || env.all_proxy?.trim();
  if (!raw) return undefined;
  configuredProxyUrl(raw);
  return raw;
}

/** Build deterministic Chromium launch flags for desktop, Xvfb, or headless modes. */
export function buildBrowserLaunchArgs(opts: {
  cdpPort: number;
  profileDir: string;
  url: string;
  proxyUrl?: string;
  headless?: boolean;
  hideAutomation?: boolean;
  disableDevShm?: boolean;
  userAgent?: string;
}): string[] {
  const args = [
    `--remote-debugging-port=${opts.cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${opts.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1180,820',
  ];
  if (opts.disableDevShm !== false) args.push('--disable-dev-shm-usage');
  if (opts.headless) {
    args.push('--headless=new', '--disable-blink-features=AutomationControlled');
  } else if (opts.hideAutomation) {
    args.push('--disable-blink-features=AutomationControlled');
  }
  if (opts.userAgent) args.push(`--user-agent=${opts.userAgent}`);
  if (opts.proxyUrl) {
    const proxy=new URL(proxyDriverOptions(opts.proxyUrl).uri);
    if(proxy.username||proxy.password)throw Error('Chromium 不支持此代理的内嵌认证，未启动浏览器');
    args.push(`--proxy-server=${proxy.protocol}//${proxy.host}`, '--proxy-bypass-list=127.0.0.1;localhost');
    if(proxy.protocol==='socks5:')args.push(`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${proxy.hostname}, EXCLUDE localhost`);
  }else args.push('--no-proxy-server');
  args.push(opts.url);
  return args;
}

/** Detect whether WSL Kith should delegate browser automation to Windows host Chrome. */
export function isWindowsHostBrowserMode(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === 'linux' && (env.KITH_BROWSER_MODE || '').trim().toLowerCase() === 'windows-host';
}

/** Resolve a Windows host Chrome/Edge executable accessible from WSL. */
function resolveWindowsHostBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.KITH_BROWSER_WIN_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  return WINDOWS_HOST_BINARIES.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function resolveWindowsDefaultProfileDir(): string {
  try {
    const out = execFileSync('/mnt/c/Windows/System32/cmd.exe', ['/c', 'echo', '%LOCALAPPDATA%'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (out && out !== '%LOCALAPPDATA%' && /^[A-Za-z]:\\/.test(out)) {
      return `${out.replace(/\\+$/, '')}\\Kith\\BrowserProfile`;
    }
  } catch {}
  return 'C:\\Users\\Public\\KithBrowserProfile';
}

/** Resolve Windows host Chrome binary, CDP port, profile directory, and optional Win-only proxy. */
export function resolveWindowsHostConfig(env: NodeJS.ProcessEnv = process.env): WindowsHostBrowserConfig {
  const rawPort = Number(env.KITH_BROWSER_WIN_CDP_PORT);
  const cdpPort = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 9223;
  const profileDir = env.KITH_BROWSER_WIN_PROFILE_DIR?.trim() || resolveWindowsDefaultProfileDir();
  // Never pass WSL's 127.0.0.1:17897 bridge to Windows Chrome; require an explicit Windows proxy; otherwise use direct.
  const proxyUrl = resolveBrowserProxyUrl(env.KITH_BROWSER_WIN_PROXY, {});
  const bgFlag = (env.KITH_BROWSER_WIN_BACKGROUND || '').trim().toLowerCase();
  const background = bgFlag !== '0' && bgFlag !== 'false';
  const explicitUa = env.KITH_BROWSER_WIN_UA?.trim();
  const userAgent = explicitUa || (background ? DEFAULT_WINDOWS_USER_AGENT : undefined);
  return { bin: resolveWindowsHostBinary(env), cdpPort, profileDir, proxyUrl, background, userAgent };
}

export function resolveWindowsProfileDir(baseDir: string, profile: string): string {
  const clean = baseDir.replace(/[\\/]+$/, '');
  return profile ? path.win32.join(`${clean}s`, profile) : clean;
}

export function hasLinuxBinary(cmd: string): boolean {
  try {
    return Boolean(execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return false;
  }
}

export async function startXvfbDisplay(): Promise<{ child: ChildProcess; display: string } | null> {
  for (let n = 99; n <= 120; n += 1) {
    const sock = `/tmp/.X11-unix/X${n}`;
    if (fs.existsSync(sock)) continue;
    const display = `:${n}`;
    const child = spawn('Xvfb', [display, '-screen', '0', '1280x860x24', '-nolisten', 'tcp'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (fs.existsSync(sock)) return { child, display };
      await new Promise((r) => setTimeout(r, 80));
    }
    try { child.kill('SIGTERM'); } catch {}
  }
  return null;
}

function signedChrome(bundle: string): boolean {
  try {
    execFileSync('/usr/bin/codesign', [
      '--verify', '-R=anchor apple generic and identifier "com.google.Chrome" and certificate leaf[subject.OU] = "EQHXZ8M8AV"',
      bundle,
    ], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch { return false; }
}

// A removable disk may contain an unrelated executable named Google Chrome.
export function mountedChrome(root = '/Volumes', verify = signedChrome): string | null {
  let volumes: fs.Dirent[];
  try { volumes = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return null; }
  for (const volume of volumes) {
    if (!volume.isDirectory() || volume.name.startsWith('.')) continue;
    const bundle = path.join(root, volume.name, 'Applications', 'Google Chrome.app');
    const bin = path.join(bundle, 'Contents', 'MacOS', 'Google Chrome');
    try {
      if (!fs.lstatSync(bin).isFile() || fs.realpathSync(bin) !== bin) continue;
      fs.accessSync(bin, fs.constants.X_OK);
      if (verify(bundle)) return bin;
    } catch { continue; } // Inaccessible or unmounted during discovery.
  }
  return null;
}

/** Resolve local Playwright or system Chromium/Chrome binary for same-OS browser mode. */
export function resolveLocalBrowserBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  opts?: { arch?: string; homeDir?: string; systemApps?: readonly string[]; volumesDir?: string }
): string | null {
  const explicit = env.KITH_BROWSER_BIN?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const homeDir = opts?.homeDir ?? os.homedir();
  const arch = opts?.arch ?? process.arch;
  const explicitPw = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  const pwRoots = explicitPw
    ? [explicitPw]
    : platform === 'darwin'
      ? [path.join(homeDir, 'Library', 'Caches', 'ms-playwright'), path.join(homeDir, '.cache', 'ms-playwright')]
      : [path.join(homeDir, '.cache', 'ms-playwright')];

  for (const pwRoot of pwRoots) {
    if (!fs.existsSync(pwRoot)) continue;
    const dirs = fs.readdirSync(pwRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      const candidates = platform === 'win32'
        ? [path.join(pwRoot, dir, 'chrome-win', 'chrome.exe'), path.join(pwRoot, dir, 'chrome-linux64', 'chrome')]
        : platform === 'darwin'
          ? (arch === 'arm64' ? ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64'] : ['chrome-mac-x64', 'chrome-mac', 'chrome-mac-arm64'])
            .flatMap((sub) => [
              path.join(pwRoot, dir, sub, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
              path.join(pwRoot, dir, sub, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
            ])
          : [path.join(pwRoot, dir, 'chrome-linux64', 'chrome'), path.join(pwRoot, dir, 'chrome-linux', 'chrome')];
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
    }
  }

  if (platform === 'win32') {
    const winCandidates = [
      path.join(env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    ];
    return winCandidates.find((c) => fs.existsSync(c)) ?? null;
  }

  if (platform === 'darwin') {
    const macApps = opts?.systemApps ?? [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(homeDir, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(homeDir, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ];
    const foundApp = macApps.find((c) => fs.existsSync(c));
    if (foundApp) return foundApp;
    const external = mountedChrome(opts?.volumesDir);
    if (external) return external;
  }

  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const found = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (found) return found.split(/\r?\n/)[0];
    } catch {}
  }
  return null;
}
