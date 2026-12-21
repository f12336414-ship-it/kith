import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export function macBackground(platform = process.platform, mode = process.env.KITH_BROWSER_MODE) {
  return platform === 'darwin' && (!mode?.trim() || mode.trim().toLowerCase() === 'embedded');
}

// Address only the new profile process, never Chrome by bundle identifier.
export async function hideMacBrowser(pid: number) {
  const script = `ObjC.import('AppKit')
    const app = () => $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid})
    for (let i = 0; i < 20 && !app().hidden; i++) { app().hide; delay(0.1) }
    if (!app().hidden) throw Error("Cannot hide browser")`;
  await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 3000 });
}

export async function hideProfileWindow(profile: string, port: number) {
  if (!macBackground()) return;
  const { stdout } = await promisify(execFile)('/bin/ps', ['-axo', 'pid=,command='], { maxBuffer: 8 * 1024 * 1024 });
  const line = stdout.split('\n').find(row =>
    row.includes(' --remote-debugging-port=' + port + ' ') &&
    row.includes(' --user-data-dir=' + profile + ' ') && !row.includes(' --type='));
  if (line) await hideMacBrowser(parseInt(line.trim(), 10));
}
