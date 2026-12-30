import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { MemoryHistoryEntry } from '../../contracts/settings-types.js';

export function atomicWriteFile(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}

export class MemoryGit {
  constructor(
    private readonly workspaceDir: string,
    private readonly enabled: boolean,
    private readonly shouldTrackCore: () => boolean = () => true,
  ) {}

  ensureRepo(): void {
    if (!this.enabled) return;
    try {
      const gitDir = path.join(this.workspaceDir, '.git');
      if (!fs.existsSync(gitDir)) {
        execFileSync('git', ['init'], { cwd: this.workspaceDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Kith Memory'], { cwd: this.workspaceDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'kith@local'], { cwd: this.workspaceDir, stdio: 'ignore' });
        atomicWriteFile(path.join(this.workspaceDir, '.gitignore'), 'kith.db*\nartifacts/\narchive/\nsandbox/\nconfig/secrets.env\nmemory/inbox.md\n');
        this.commit('chore(memory): initialize workspace memory repository');
      }
    } catch {
      // Non-fatal if git binary is unavailable.
    }
  }

  commit(message: string): void {
    if (!this.enabled) return;
    try {
      const targets = [
        'memory/projects',
        ...(this.shouldTrackCore() ? ['memory/core.md'] : []),
        'lessons',
        '.gitignore',
      ].filter((rel) => fs.existsSync(path.join(this.workspaceDir, rel)));
      if (targets.length === 0) return;
      execFileSync('git', ['add', '--', ...targets], { cwd: this.workspaceDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', message, '--allow-empty'], { cwd: this.workspaceDir, stdio: 'ignore' });
    } catch {
      // Best-effort versioning.
    }
  }

  listHistory(limit = 30): MemoryHistoryEntry[] {
    if (!this.enabled || !fs.existsSync(path.join(this.workspaceDir, '.git'))) return [];
    try {
      const out = execFileSync(
        'git',
        ['log', `-n`, String(limit), '--pretty=format:%H%x1f%aI%x1f%s'],
        { cwd: this.workspaceDir, encoding: 'utf8' }
      ).trim();
      if (!out) return [];
      return out.split(/\r?\n/).map((line) => {
        const [hash = '', date = '', message = ''] = line.split('\x1f');
        return { hash, date, message };
      });
    } catch {
      return [];
    }
  }

  getDiff(hash: string): string {
    const cleanHash = hash.trim().replace(/[^a-fA-F0-9]/g, '');
    if (!cleanHash || !this.enabled) return '';
    try {
      return execFileSync('git', ['show', '--stat', '--patch', cleanHash], {
        cwd: this.workspaceDir,
        encoding: 'utf8',
      });
    } catch {
      return '';
    }
  }

  revertCommit(hash: string): boolean {
    const cleanHash = hash.trim().replace(/[^a-fA-F0-9]/g, '');
    if (!cleanHash || !this.enabled) return false;
    try {
      execFileSync('git', ['revert', '--no-edit', cleanHash], { cwd: this.workspaceDir, stdio: 'pipe' });
      return true;
    } catch {
      try {
        execFileSync('git', ['revert', '--abort'], { cwd: this.workspaceDir, stdio: 'ignore' });
      } catch {}
      return false;
    }
  }
}
