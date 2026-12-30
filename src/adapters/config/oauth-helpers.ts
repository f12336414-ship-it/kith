import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getCliProvider, type CliOAuthSpec } from '../../contracts/cli-providers.js';
import type { AcpPreset } from '../../contracts/model-types.js';

export const VALID_PROFILE_ID = /^[a-zA-Z0-9_-]{1,48}$/;

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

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

export function readProfileMeta(dir: string): { label?: string; account?: string; updatedAt?: string } {
  try {
    const p = path.join(dir, 'meta.json');
    return fs.existsSync(p)
      ? (JSON.parse(fs.readFileSync(p, 'utf8')) as { label?: string; account?: string; updatedAt?: string })
      : {};
  } catch {
    return {};
  }
}

export function writeProfileMeta(dir: string, label: string, account?: string): void {
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ label, ...(account ? { account } : {}), updatedAt: new Date().toISOString() }, null, 2) + '\n',
    { mode: 0o600 }
  );
}

export function copyCredsToProfile(oauth: CliOAuthSpec, stageDir: string, destHome: string): void {
  fs.mkdirSync(destHome, { recursive: true, mode: 0o700 });
  const srcSub = path.join(stageDir, ...oauth.credSubdir);
  const dstSub = path.join(destHome, ...oauth.credSubdir);
  if (oauth.copyOnlyFiles?.length) {
    fs.mkdirSync(dstSub, { recursive: true, mode: 0o700 });
    for (const f of oauth.copyOnlyFiles) {
      const srcFile = path.join(srcSub, f);
      if (fs.existsSync(srcFile)) {
        fs.cpSync(srcFile, path.join(dstSub, f), { force: true });
        try { fs.chmodSync(path.join(dstSub, f), 0o600); } catch {}
      }
    }
  } else if (fs.existsSync(srcSub)) {
    fs.cpSync(srcSub, dstSub, { recursive: true, force: true });
  }
  for (const extra of oauth.extraHomeFiles ?? []) {
    const srcFile = path.join(stageDir, extra);
    if (fs.existsSync(srcFile)) fs.cpSync(srcFile, path.join(destHome, extra), { force: true });
  }
}

const DARWIN_PTY_BRIDGE = [
  'import errno,os,pty,select,sys',
  'pid,fd=pty.fork()',
  'if pid==0: os.execvp(sys.argv[1],sys.argv[1:])',
  'in_open=True; status=None',
  'while True:',
  ' r,_,_=select.select([fd]+([0] if in_open else []),[],[],0.1)',
  ' if 0 in r:',
  '  d=os.read(0,4096)',
  '  if d:',
  '   try: os.write(fd,d)',
  '   except OSError: in_open=False',
  '  else: in_open=False',
  ' if fd in r:',
  '  try: o=os.read(fd,4096)',
  '  except OSError as e:',
  '   if e.errno==errno.EIO: break',
  '   raise',
  '  if not o: break',
  '  os.write(1,o)',
  ' if status is None:',
  '  w,s=os.waitpid(pid,os.WNOHANG)',
  '  if w==pid: status=s',
  ' elif not r: break',
  'if status is None: _,status=os.waitpid(pid,0)',
  'sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1)',
].join('\n');

function resolveDarwinPython3(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync
): string {
  for (const rawDir of (env.PATH || '').split(':')) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = path.posix.join(dir, 'python3');
    if (candidate !== '/usr/bin/python3' && exists(candidate)) return candidate;
  }
  for (const fallback of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']) {
    if (exists(fallback)) return fallback;
  }
  return 'python3';
}

export function buildPtySpawnSpec(
  ptyArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync
): { command: string; args: string[] } {
  if (platform === 'darwin') {
    return { command: resolveDarwinPython3(env, exists), args: ['-u', '-c', DARWIN_PTY_BRIDGE, ...ptyArgs] };
  }
  return { command: 'script', args: ['-q', '-e', '-c', ptyArgs.join(' '), '/dev/null'] };
}

export function spawnOAuthProcess(
  preset: AcpPreset,
  oauth: CliOAuthSpec,
  stageDir: string,
  env: NodeJS.ProcessEnv
): ChildProcessWithoutNullStreams {
  if (oauth.ptyArgs?.length) {
    const spec = buildPtySpawnSpec(oauth.ptyArgs, process.platform, env);
    return spawn(spec.command, spec.args, { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  const provider = getCliProvider(preset);
  const rawCmd = process.platform === 'win32' ? (provider?.winCmd ?? `${preset}.cmd`) : (provider?.unixCmd ?? preset);
  const args = oauth.directArgs ?? ['auth', 'login'];
  if (process.platform === 'win32' && (provider?.winUsesCmdShim || /\.(?:cmd|bat)$/i.test(rawCmd))) {
    return spawn('cmd.exe', ['/d', '/s', '/c', rawCmd, ...args], { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  }
  return spawn(rawCmd, args, { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}
