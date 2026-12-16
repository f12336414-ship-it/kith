import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { BrowserSessionCoordinatorPort } from '../../contracts/web-ports.js';
import { profileName, PROFILE_PORT_START, PROFILE_PORT_END } from '../../contracts/browser-profiles.js';
import { isWindowsHostBrowserMode } from './browser-launch-config.js';
import { LocalBrowserLauncher } from './local-browser-launcher.js';

function firstPort(name: string): number {
  const count = (PROFILE_PORT_END - PROFILE_PORT_START + 1) / 2;
  const index = createHash('sha256').update(name).digest().readUInt32LE() % count;
  return PROFILE_PORT_START + 2 * index;
}

export class BrowserProfiles {
  private readonly launchers = new Map<string, LocalBrowserLauncher>();
  private readonly bridges = new Map<number, ChildProcess>();
  constructor(
    private readonly workspace: string,
    private readonly proxy: () => string | undefined,
    private readonly coordinator?: BrowserSessionCoordinatorPort
  ) {}

  get(raw = ''): LocalBrowserLauncher {
    const name = profileName(raw);
    if (name === 'none') throw new Error('当前工位已禁用浏览器');
    const cached = this.launchers.get(name);
    if (cached) return cached;
    const port = name ? firstPort(name) : Number(process.env.KITH_BROWSER_CDP_PORT || 9222);
    if (name) {
      const reserved = [process.env.KITH_PORT, process.env.KITH_BROWSER_WIN_CDP_PORT, process.env.KITH_BROWSER_CDP_PORT];
      if (reserved.some(p => Number(p) === port || Number(p) === port + 1) ||
        [...this.launchers.values()].some(l => new URL(l.cdpUrl).port === String(port))) {
        throw new Error('浏览器档案端口冲突，请更换档案名');
      }
    }
    const bridge = name && isWindowsHostBrowserMode() ? () => this.bridge(port) : undefined;
    const launcher = new LocalBrowserLauncher(this.workspace, port, this.proxy, name, bridge, this.coordinator);
    this.launchers.set(name, launcher);
    return launcher;
  }

  // Use the same installed loopback bridge as the shared Windows browser.
  private bridge(port: number): void {
    if (this.bridges.has(port)) return;
    const child = spawn('/usr/bin/python3', ['-u', path.join(os.homedir(), '.local/bin/wsl_proxy_bridge.py')], {
      stdio: 'ignore', windowsHide: true,
      env: { PATH: process.env.PATH, HOME: os.homedir(), WSL_INTEROP: process.env.WSL_INTEROP,
        WSL_BRIDGE_LISTEN_HOST: '127.0.0.1', WSL_BRIDGE_TARGET_HOST: '127.0.0.1',
        WSL_BRIDGE_LISTEN_PORT: String(port), WSL_BRIDGE_TARGET_PORT: String(port + 1) },
    });
    this.bridges.set(port, child);
    child.once('error', () => this.bridges.delete(port));
    child.once('exit', () => this.bridges.delete(port));
  }

  dispose(): void {
    for (const child of this.bridges.values()) child.kill();
    for (const launcher of this.launchers.values()) launcher.dispose();
  }
}
