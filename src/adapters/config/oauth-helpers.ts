import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getCliProvider, type CliOAuthSpec } from '../../contracts/cli-providers.js';
import type { AcpPreset } from '../../contracts/settings-types.js';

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

export function slugifyAccountId(account?: string): string {
  const cleaned = (account || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return `acct_${crypto.randomUUID().slice(0, 8)}`;
  const id = `acc_${cleaned}`.slice(0, 44);
  return VALID_PROFILE_ID.test(id) ? id : `acct_${crypto.randomUUID().slice(0, 8)}`;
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

export function spawnOAuthProcess(
  preset: AcpPreset,
  oauth: CliOAuthSpec,
  stageDir: string,
  env: NodeJS.ProcessEnv
): ChildProcessWithoutNullStreams {
  if (oauth.ptyCommand) {
    return spawn('script', ['-q', '-e', '-c', oauth.ptyCommand, '/dev/null'], { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  const provider = getCliProvider(preset);
  const rawCmd = process.platform === 'win32' ? (provider?.winCmd ?? `${preset}.cmd`) : (provider?.unixCmd ?? preset);
  const args = oauth.directArgs ?? ['auth', 'login'];
  if (process.platform === 'win32' && (provider?.winUsesCmdShim || /\.(?:cmd|bat)$/i.test(rawCmd))) {
    return spawn('cmd.exe', ['/d', '/s', '/c', rawCmd, ...args], { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  }
  return spawn(rawCmd, args, { cwd: stageDir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}
