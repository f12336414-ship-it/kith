import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CWD = process.cwd();
const PORT = Number(process.env.KITH_PORT || 3190);
const TIMEOUT_MS = Number(process.env.KITH_WATCHDOG_HEALTH_TIMEOUT_MS || 10_000);
const CMD = process.env.KITH_WATCHDOG_CMD || process.execPath;
const ARGS = (process.env.KITH_WATCHDOG_ARGS || 'dist/main.js').split(' ').filter(Boolean);
const ONCE = process.env.KITH_WATCHDOG_ONCE === '1';

function killChild(child: ChildProcess): void {
  if (!child.pid || child.killed || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); return; } catch {}
  }
  child.kill('SIGKILL');
}

async function waitForHealth(child: ChildProcess, timeoutMs: number, bootId: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())), redirect: 'error',
      });
      await res.body?.cancel();
      if (Date.now() < deadline && res.ok && res.headers.get('x-kith-boot-id') === bootId) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(150, deadline - Date.now()))));
  }
  return false;
}

function rollbackIfPossible(): boolean {
  const marker = path.join(CWD, '.kith-stable-commit');
  if (!fs.existsSync(marker)) return false;
  const stable = fs.readFileSync(marker, 'utf8').trim();
  const head = stable ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: CWD, encoding: 'utf8' }).trim() : '';
  if (!/^[a-f0-9]{40,64}$/.test(stable) || head === stable) return false;
  if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: CWD, encoding: 'utf8' }).trim()) return false;
  if (execFileSync('git', ['rev-parse', 'HEAD^1'], { cwd: CWD, encoding: 'utf8' }).trim() !== stable) return false;
  execFileSync('git', ['reset', '--hard', stable], { cwd: CWD, stdio: 'inherit' });
  if (process.env.KITH_WATCHDOG_REBUILD_CMD) {
    execFileSync(process.env.KITH_WATCHDOG_REBUILD_CMD, { cwd: CWD, shell: true, stdio: 'inherit' });
  } else if (ARGS[0] === 'dist/main.js') {
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc'], { cwd: CWD, stdio: 'inherit' });
  }
  console.error(`[watchdog] rolled back ${head.slice(0, 8)} -> ${stable.slice(0, 8)}`);
  return true;
}

async function run(): Promise<void> {
  let rolledBack = false;
  while (true) {
    const bootId = randomUUID();
    const child = spawn(CMD, ARGS, { cwd: CWD, env: { ...process.env, KITH_BOOT_ID: bootId }, stdio: 'inherit', windowsHide: true });
    const exit = new Promise<number>((r) => child.once('exit', (c) => r(c ?? 1)).once('error', () => r(1)));
    const healthy = await Promise.race([waitForHealth(child, TIMEOUT_MS, bootId), exit.then(() => false)]);
    if (!healthy) {
      if (child.exitCode === 78) process.exit(78);
      killChild(child);
      await exit;
      if (!rolledBack && rollbackIfPossible()) { rolledBack = true; continue; }
      process.exit(1);
    }
    if (ONCE) { killChild(child); process.exit(0); }
    const exitCode = await exit;
    if (exitCode === 0) process.exit(0);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

void run();
