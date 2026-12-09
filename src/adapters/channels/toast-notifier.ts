import { spawn } from 'node:child_process';
import type { NotifierPort } from '../../contracts/ports.js';

export class ToastNotifier implements NotifierPort {
  async notify(title: string, body: string, urgency: 'normal' | 'urgent' = 'normal'): Promise<void> {
    if (process.platform !== 'win32' || process.env.KITH_ENABLE_TOAST !== '1') {
      return;
    }
    const cleanTitle = title.replace(/['"\r\n]/g, ' ').slice(0, 80);
    const cleanBody = body.replace(/['"\r\n]/g, ' ').slice(0, 200);
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$n = New-Object System.Windows.Forms.NotifyIcon;',
      '$n.Icon = [System.Drawing.SystemIcons]::Information;',
      `$n.BalloonTipTitle = '${cleanTitle}';`,
      `$n.BalloonTipText = '${cleanBody}';`,
      '$n.Visible = $true;',
      `$n.ShowBalloonTip(${urgency === 'urgent' ? 8000 : 4000});`,
      'Start-Sleep -Milliseconds 1500;',
      '$n.Dispose();',
    ].join(' ');

    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    child.unref();
  }
}
