import {configuredProxyUrl} from '../../contracts/configured-proxy.js';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BrowserLauncherPort, NotifierPort } from '../../contracts/ports.js';

const port = 53682;
const consentUrl = /(?:^|\s)(http:\/\/127\.0\.0\.1:53682\/auth\?state=[a-zA-Z0-9_=-]{8,200})(?=\r?\n)/;
const remote = 'kith-drive';

function portFree(): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer(socket => socket.destroy());
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

function isTrustedExecutable(stat: fs.Stats, uid: number | undefined): boolean {
  return stat.isFile()
    && (stat.uid === 0 || (uid !== undefined && stat.uid === uid))
    && !(stat.mode & 0o022)
    && Boolean(stat.mode & 0o100);
}

export function resolveRcloneBinary(
  platform: NodeJS.Platform = process.platform,
  homeDir = os.homedir(),
  options?: { uid?: number; candidates?: readonly string[]; symlinkDirs?: readonly string[]; trustedSymlinkRoots?: readonly string[] }
): string | undefined {
  if (platform !== 'linux' && platform !== 'darwin') return;
  const uid = options?.uid ?? process.getuid?.();
  const candidates = options?.candidates ?? (platform === 'darwin'
    ? ['/opt/homebrew/bin/rclone', '/usr/local/bin/rclone', '/usr/bin/rclone', path.join(homeDir, '.local/bin/rclone')]
    : ['/usr/bin/rclone', '/usr/local/bin/rclone', path.join(homeDir, '.local/bin/rclone')]);
  const symlinkDirs = options?.symlinkDirs ?? (platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []);
  const trustedRoots = options?.trustedSymlinkRoots ?? (platform === 'darwin' ? ['/opt/homebrew/Cellar/rclone/', '/usr/local/Cellar/rclone/'] : []);

  for (const file of candidates) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    try {
      if (isTrustedExecutable(stat, uid) && fs.realpathSync(file) === file) return file;
      if (platform === 'darwin' && stat.isSymbolicLink() && (stat.uid === 0 || (uid !== undefined && stat.uid === uid)) && symlinkDirs.includes(path.dirname(file))) {
        const real = fs.realpathSync(file);
        if (!trustedRoots.some((root) => real.startsWith(root))) continue;
        const realStat = fs.lstatSync(real, { throwIfNoEntry: false });
        if (realStat && isTrustedExecutable(realStat, uid)) return real;
      }
    } catch {
      continue;
    }
  }
}

function privateDirectory(parent: string, name: string): string {
  const dir = path.join(parent, name);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) throw new Error('Unsafe authorization directory');
  return dir;
}

export interface DriveOptions {
  workspaceDir: string;
  browser: Pick<BrowserLauncherPort, 'openUrl'>;
  notifier: NotifierPort;
  proxyUrl: () => string | undefined;
}

export class DriveAuthorization {
  private busy = false;
  private readonly attempts = new WeakSet<AbortSignal>();
  private readonly config: string;

  constructor(private readonly options: DriveOptions) {
    this.config = path.join(options.workspaceDir, 'auth-profiles', 'drive', 'rclone.conf');
  }

  async status() {
    return { available: !!resolveRcloneBinary(), managedConfigPresent: fs.existsSync(this.config),
      authorizing: this.busy, callbackPortFree: !this.busy && await portFree() };
  }

  async connect(task: AbortSignal, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.busy) return { status: 'already_authorizing' };
    if (fs.existsSync(this.config)) return { status: 'already_configured', remote };
    if (this.attempts.has(task)) return { status: 'already_attempted', retry: false };
    const bin = resolveRcloneBinary();
    if (!bin) return { status: 'rclone_unavailable' };
    this.busy = true;
    let tmp: string | undefined;
    try {
      if (!await portFree()) return { status: 'port_busy', retry: false };
      signal.throwIfAborted();
      const parent = privateDirectory(fs.realpathSync(this.options.workspaceDir), 'auth-profiles');
      const dir = privateDirectory(parent, 'drive');
      const ignore = path.join(dir, '.gitignore');
      if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n', { mode: 0o600, flag: 'wx' });
      if (!fs.lstatSync(ignore).isFile() || fs.readFileSync(ignore, 'utf8').trim() !== '*') {
        throw new Error('Unsafe authorization directory');
      }
      tmp = fs.mkdtempSync(path.join(dir, 'pending-'));
      this.attempts.add(task);
      const ok = await runDriveAuthorization(this.options, bin, tmp, signal);
      signal.throwIfAborted();
      const staged = path.join(tmp, 'rclone.conf');
      if (!ok || !fs.lstatSync(staged, { throwIfNoEntry: false })?.isFile()) return { status: 'not_connected', retry: false };
      const contents = fs.readFileSync(staged, 'utf8');
      if (!/^\[kith-drive\]\s*$/m.test(contents) || !/^token = \{.*"access_token":"[^"]+"/m.test(contents)) {
        return { status: 'not_connected', retry: false };
      }
      fs.chmodSync(staged, 0o600);
      fs.linkSync(staged, this.config);
      return { status: 'connected', remote, scope: 'drive.file' };
    } finally {
      this.busy = false;
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

// Never take a script, process ID, OAuth URL or rclone arguments from the model.
export async function runDriveAuthorization(opts: DriveOptions, bin: string, cwd: string, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = { HOME: cwd, PATH: '/usr/bin:/bin', NO_PROXY: '127.0.0.1,localhost' };
  const rawProxy = opts.proxyUrl()?.trim();
  if(rawProxy){
    const proxy=configuredProxyUrl(rawProxy);
    if(!['http:','https:'].includes(proxy.protocol))throw Error('Google Drive 登录暂不支持 SOCKS 代理；未启动授权，也不会改为直连');
    env.HTTPS_PROXY=proxy.href;
  }
  const child = childProcess.spawn(bin, ['config', 'create', remote, 'drive', 'scope=drive.file',
    'config_is_local=true', 'config_auth_no_browser=true', '--config', path.join(cwd, 'rclone.conf'), '--no-output'],
    { cwd, env, shell: false, stdio: ['ignore', 'ignore', 'pipe'] });
  const lifetime = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
  let opened = false;
  let closed = false;
  let buffer = '';
  let opening = false;
  const open = async (url: string) => {
    const launch = await opts.browser.openUrl(url);
    if (closed || lifetime.aborted) return;
    if (!launch.launched) return stop();
    opened = true;
    void opts.notifier.notify('需要登录 Google Drive', '请在 Kith 浏览器中确认 Google 授权，仅访问此应用创建或选定的文件。完成后会自动继续。', 'urgent').catch(() => undefined);
  };
  lifetime.addEventListener('abort', stop, { once: true });
  try {
    const code = await new Promise<number | null>(resolve => {
      child.once('error', () => resolve(null));
      child.once('close', resolve);
      child.stderr.setEncoding('utf8').on('data', (data: string) => {
        if (opening || closed || lifetime.aborted) return;
        buffer = (buffer + data).slice(-4096);
        const url = consentUrl.exec(buffer)?.[1];
        if (!url) return;
        opening = true;
        void open(url).catch(stop);
      });
    });
    return code === 0 && opened && !lifetime.aborted;
  } finally {
    closed = true;
    lifetime.removeEventListener('abort', stop);
    stop();
  }
}
