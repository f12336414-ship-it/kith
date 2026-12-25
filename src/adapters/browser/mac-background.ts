import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { listCdpPageTabs, resolveBrowserWsUrl } from './cdp-profile.js';
import { CdpSessionClient } from './cdp-session.js';

export function macBackground(platform = process.platform, mode = process.env.KITH_BROWSER_MODE) {
  return platform === 'darwin' && (!mode?.trim() || mode.trim().toLowerCase() === 'embedded');
}

async function ensureUnhidden(profile: string, port: number): Promise<void> {
  const { stdout } = await promisify(execFile)('/bin/ps', ['-axo', 'pid=,command='], { maxBuffer: 8 * 1024 * 1024 });
  const line = stdout.split('\n').find(row =>
    row.includes(' --remote-debugging-port=' + port + ' ') &&
    row.includes(' --user-data-dir=' + profile + ' ') && !row.includes(' --type='));
  if (!line) return;
  const pid = parseInt(line.trim(), 10);
  // Chrome 159 on macOS suspends CDP Input.dispatchMouseEvent when NSRunningApplication.hidden is true.
  const script = `ObjC.import('AppKit')
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid})
    if (app && app.hidden) app.unhide`;
  await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 3000 });
}

async function moveWindowOffscreen(port: number): Promise<void> {
  const cdpUrl = `http://127.0.0.1:${port}`;
  const [verRes, tabs] = await Promise.all([
    fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) }),
    listCdpPageTabs(cdpUrl),
  ]);
  const wsUrl = verRes.ok ? await resolveBrowserWsUrl(verRes) : null;
  if (!wsUrl || !tabs.length) return;
  const client = await CdpSessionClient.connect(wsUrl);
  try {
    const { windowId } = (await client.send('Browser.getWindowForTarget', { targetId: tabs[0].id })) as { windowId?: number };
    if (windowId === undefined) return;
    await client.send('Browser.setWindowBounds', {
      windowId,
      bounds: { left: -4000, top: -4000, width: 1180, height: 820 },
    });
  } finally {
    client.close();
  }
}

export async function hideProfileWindow(profile: string, port: number) {
  if (!macBackground()) return;
  await ensureUnhidden(profile, port);
  await moveWindowOffscreen(port);
}
