import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BackupPort } from '../../contracts/ports.js';

const EXPORT_TARGETS = [
  'memory',
  'lessons',
  'skills',
  'tools',
  'config/settings.json',
  'config/mcp.json',
];

export class WorkspaceBackup implements BackupPort {
  constructor(private readonly workspaceDir: string) {}

  async exportWorkspaceArchive(): Promise<{ filename: string; buffer: Buffer }> {
    const existing = EXPORT_TARGETS.filter((rel) => fs.existsSync(path.join(this.workspaceDir, rel)));
    if (existing.length === 0) {
      throw new Error('Workspace has no exportable directories yet.');
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `kith-workspace-backup-${stamp}.tar.gz`;

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        'tar',
        ['-czf', '-', '-C', this.workspaceDir, ...existing],
        { encoding: 'buffer', maxBuffer: 50 * 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          if (err) return reject(err);
          resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
        }
      );
      child.once('error', reject);
    });

    return { filename, buffer };
  }
}
