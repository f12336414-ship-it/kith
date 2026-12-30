import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { NotifierPort } from '../../contracts/ports.js';

const WSL_POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const WIN_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
const MACOS_OSASCRIPT = '/usr/bin/osascript';

export function resolveToastPowershellBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync
): string | null {
  if (env.KITH_DISABLE_TOAST === '1' || env.NODE_TEST_CONTEXT) return null;
  if (platform === 'win32') return 'powershell';
  if (platform === 'linux' && exists(WSL_POWERSHELL)) return WSL_POWERSHELL;
  return null;
}

export function resolveToastBackend(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync
): { kind: 'osascript' | 'powershell'; bin: string } | null {
  if (env.KITH_DISABLE_TOAST === '1' || env.NODE_TEST_CONTEXT) return null;
  if (platform === 'darwin' && exists(MACOS_OSASCRIPT)) return { kind: 'osascript', bin: MACOS_OSASCRIPT };
  const psBin = resolveToastPowershellBin(platform, env, exists);
  return psBin ? { kind: 'powershell', bin: psBin } : null;
}

export function buildMacOsToastArgs(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): string[] {
  const cleanTitle = title.replace(/[\r\n]+/g, ' ').trim().slice(0, 90);
  const cleanBody = body.replace(/[\r\n]+/g, ' | ').trim().slice(0, 220);
  const cmd = urgency === 'urgent'
    ? 'display notification (item 2 of argv) with title (item 1 of argv) sound name "default"'
    : 'display notification (item 2 of argv) with title (item 1 of argv)';
  return ['-e', 'on run argv', '-e', cmd, '-e', 'end run', '--', cleanTitle, cleanBody];
}

export function buildToastEncodedCommand(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): string {
  const titleB64 = Buffer.from(title.replace(/[\r\n]+/g, ' ').trim().slice(0, 90), 'utf8').toString('base64');
  const bodyB64 = Buffer.from(body.replace(/[\r\n]+/g, ' | ').trim().slice(0, 220), 'utf8').toString('base64');
  const durAttr = urgency === 'urgent' ? ' duration="long"' : '';
  const balloonMs = urgency === 'urgent' ? 8000 : 4000;
  const script = [
    `$t = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${titleB64}'));`,
    `$b = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${bodyB64}'));`,
    'try {',
    '  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null;',
    '  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null;',
    '  $et = [System.Security.SecurityElement]::Escape($t);',
    '  $eb = [System.Security.SecurityElement]::Escape($b);',
    '  $x = New-Object Windows.Data.Xml.Dom.XmlDocument;',
    `  $x.LoadXml("<toast${durAttr}><visual><binding template='ToastGeneric'><text>$et</text><text>$eb</text></binding></visual></toast>");`,
    '  $toast = New-Object Windows.UI.Notifications.ToastNotification $x;',
    `  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${WIN_APP_ID}').Show($toast);`,
    '} catch {',
    '  Add-Type -AssemblyName System.Windows.Forms;',
    '  $n = New-Object System.Windows.Forms.NotifyIcon;',
    '  $n.Icon = [System.Drawing.SystemIcons]::Information;',
    '  $n.BalloonTipTitle = $t;',
    '  $n.BalloonTipText = $b;',
    '  $n.Visible = $true;',
    `  $n.ShowBalloonTip(${balloonMs});`,
    '  Start-Sleep -Milliseconds 6000;',
    '  $n.Dispose();',
    '}',
  ].join(' ');
  return Buffer.from(script, 'utf16le').toString('base64');
}

export class ToastNotifier implements NotifierPort {
  destination() { return resolveToastBackend() ? 'desktop' : undefined; }

  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal') {
    if (urgency !== 'urgent' && process.env.KITH_ENABLE_TOAST !== '1') return 'skipped' as const;
    const backend = resolveToastBackend();
    if (!backend) return 'skipped' as const;

    const args = backend.kind === 'osascript'
      ? buildMacOsToastArgs(title, body, urgency)
      : ['-NoProfile', '-NonInteractive', '-EncodedCommand', buildToastEncodedCommand(title, body, urgency)];
    const child = spawn(backend.bin, args, {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    await new Promise<void>((resolve,reject)=>child.once('spawn',resolve).once('error',reject));
    child.unref();
  }
}
