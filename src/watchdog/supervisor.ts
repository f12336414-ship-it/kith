import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CWD = process.cwd();
const PORT = Number(process.env.KITH_PORT || 3190);
const TIMEOUT_MS = Number(process.env.KITH_WATCHDOG_HEALTH_TIMEOUT_MS || 10_000);
const CMD = process.env.KITH_WATCHDOG_CMD || process.execPath;
const ARGS = (process.env.KITH_WATCHDOG_ARGS || 'dist/main.js').split(' ').filter(Boolean);
const ONCE = process.env.KITH_WATCHDOG_ONCE === '1';

function killChild(child: ChildProcess): void {
  if (!child.pid || child.killed) return;
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); return; } catch {}
  }
  child.kill('SIGKILL');
}

async function waitForHealth(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  child.once('exit', () => { exited = true; });
  while (Date.now() < deadline) {
    if (exited) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

function rollbackIfPossible(): boolean {
  const marker = path.join(CWD, '.kith-stable-commit');
  if (!fs.existsSync(marker)) return false;
  const stable = fs.readFileSync(marker, 'utf8').trim();
  const head = stable ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: CWD, encoding: 'utf8' }).trim() : '';
  if (!stable || head === stable) return false;
  execFileSync('git', ['reset', '--hard', stable], { cwd: CWD, stdio: 'inherit' });
  if (process.env.KITH_WATCHDOG_REBUILD_CMD) {
    execFileSync(process.env.KITH_WATCHDOG_REBUILD_CMD, { cwd: CWD, shell: true, stdio: 'inherit' });
  }
  console.error(`[watchdog] rolled back ${head.slice(0, 8)} -> ${stable.slice(0, 8)}`);
  return true;
}

async function run(): Promise<void> {
  let rolledBack = false;
  while (true) {
    const child = spawn(CMD, ARGS, { cwd: CWD, env: process.env, stdio: 'inherit', windowsHide: true });
    const healthy = await waitForHealth(child, TIMEOUT_MS);
    if (!healthy) {
      killChild(child);
      if (!rolledBack && rollbackIfPossible()) { rolledBack = true; continue; }
      process.exit(1);
    }
    if (ONCE) { killChild(child); process.exit(0); }
    const exitCode = await new Promise<number>((r) => child.once('exit', (c) => r(c ?? 1)));
    if (exitCode === 0) process.exit(0);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

void run();
