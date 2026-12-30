import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../../kernel/dlp.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { EvolutionRepo, SandboxPort } from '../../contracts/ports.js';
import type { EvolutionRunRecord } from '../../contracts/runtime-types.js';

import { storageName } from '../../kernel/project-slug.js';

export class EvolutionService {
  constructor(
    private readonly repoRoot: string,
    private readonly workspaceDir: string,
    private readonly repo: EvolutionRepo,
    private readonly sandbox: SandboxPort,
    private readonly eventBus: EventBusPort
  ) {}

  listRuns(limit = 50): EvolutionRunRecord[] {
    return this.repo.list(limit);
  }

  applyL1Skill(name: string, description: string, scope: string, content: string): EvolutionRunRecord {
    const slug = storageName(name.trim());
    const root = path.join(this.workspaceDir, 'skills');
    fs.mkdirSync(root, { recursive: true });
    if (fs.lstatSync(root).isSymbolicLink()) throw new Error('Unsafe skill directory');
    const skillDir = path.join(root, slug);
    fs.mkdirSync(skillDir, { recursive: true });
    if (fs.lstatSync(skillDir).isSymbolicLink()) throw new Error('Unsafe skill destination');
    const target = path.join(skillDir, 'SKILL.md');
    const body = content.startsWith('---')
      ? content
      : `---\nname: ${name}\ndescription: ${description}\nscope: ${scope}\n---\n\n${content}`;
    const tmp = `${target}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, target);

    const now = new Date().toISOString();
    const run: EvolutionRunRecord = {
      id: `evo_${randomUUID().slice(0, 8)}`,
      tier: 'L1',
      summary: `L1 skill: ${slug}`,
      checksPassed: true,
      status: 'applied',
      createdAt: now,
      updatedAt: now,
    };
    this.repo.create(run);
    this.eventBus.emit('evolution.updated', { runId: run.id, tier: 'L1', status: run.status, summary: run.summary });
    return run;
  }

  async validateAndRegisterL2Tool(
    toolName: string,
    scriptFilename: string,
    scriptContent: string,
    testCommand: string,
    signal?: AbortSignal
  ): Promise<EvolutionRunRecord> {
    const slug = storageName(toolName.trim());
    const filename = path.basename(scriptFilename);
    if (!/^[\w-][\w.-]*$/.test(filename)) throw new Error('Invalid tool filename');
    const tools = path.join(this.workspaceDir, 'tools');
    const tmp = path.join(this.workspaceDir, 'sandbox');
    for (const root of [tools, tmp]) {
      fs.mkdirSync(root, { recursive: true });
      if (fs.lstatSync(root).isSymbolicLink()) throw new Error('Unsafe tool directory');
    }
    const staging = fs.mkdtempSync(path.join(tmp, 'tool-'));
    const candidate = path.join(staging, filename);
    let ok = false;
    let detail = '';
    try {
      fs.writeFileSync(candidate, scriptContent, 'utf8');
      const res = await this.sandbox.exec({
        workDir: staging, workspaceRoot: this.workspaceDir, command: testCommand, signal, timeoutMs: 25_000, allowNetwork: false,
      });
      signal?.throwIfAborted();
      ok = res.exitCode === 0 && !res.timedOut && fs.lstatSync(candidate).isFile() &&
        fs.readFileSync(candidate, 'utf8') === scriptContent;
      detail = res.stdout || res.stderr;
      if (ok) {
        const toolDir = path.join(tools, slug);
        fs.mkdirSync(toolDir, { recursive: true });
        if (fs.lstatSync(toolDir).isSymbolicLink()) throw new Error('Unsafe tool destination');
        const publish = path.join(staging, randomUUID());
        fs.writeFileSync(publish, scriptContent, { flag: 'wx' });
        fs.renameSync(publish, path.join(toolDir, filename));
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
    const now = new Date().toISOString();
    const run: EvolutionRunRecord = {
      id: `evo_${randomUUID().slice(0, 8)}`,
      tier: 'L2',
      summary: `L2 tool ${slug}: ${ok ? 'sandbox verified' : 'sandbox check failed'}`,
      checksPassed: ok,
      status: ok ? 'applied' : 'failed',
      diffSummary: redactSecrets(detail).slice(0, 500),
      createdAt: now,
      updatedAt: now,
    };
    this.repo.create(run);
    this.eventBus.emit('evolution.updated', { runId: run.id, tier: 'L2', status: run.status, summary: run.summary });
    return run;
  }

  createL3Worktree(summary: string): { run: EvolutionRunRecord; worktreePath: string } {
    const id = `evo_${randomUUID().slice(0, 8)}`;
    const branchName = `evolution/${id}`;
    const worktreesRoot = path.join(this.repoRoot, '.kith-worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const worktreePath = path.join(worktreesRoot, id);

    const stableCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: this.repoRoot, encoding: 'utf8' }).trim();
    execFileSync('git', ['worktree', 'add', '-b', branchName, worktreePath, 'HEAD'], { cwd: this.repoRoot, stdio: 'pipe' });

    const now = new Date().toISOString();
    const run: EvolutionRunRecord = {
      id,
      tier: 'L3',
      branchName,
      summary,
      checksPassed: false,
      status: 'pending',
      stableCommit,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.create(run);
    this.eventBus.emit('evolution.updated', { runId: id, tier: 'L3', status: 'pending', summary });
    return { run, worktreePath };
  }

  verifyL3Run(
    runId: string,
    verifyCommands: Array<{ cmd: string; args: string[] }> = [
      { cmd: 'npm', args: ['run', 'check:arch'] },
      { cmd: 'npm', args: ['run', 'typecheck'] },
      { cmd: 'npm', args: ['test'] },
    ]
  ): EvolutionRunRecord {
    const run = this.repo.getById(runId);
    if (!run || run.tier !== 'L3' || !run.branchName) throw new Error(`L3 run not found: ${runId}`);
    const worktreePath = path.join(this.repoRoot, '.kith-worktrees', runId);

    const verifiedCommit = this.gitValue(worktreePath, 'rev-parse', 'HEAD');
    const changed = execFileSync('git', ['diff', '--no-renames', '--name-only', `${run.stableCommit ?? 'HEAD'}..HEAD`], {
      cwd: worktreePath,
      encoding: 'utf8',
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (changed.some((f) => f.startsWith('src/watchdog/'))) {
      const failed = this.repo.update(runId, {
        status: 'failed',
        checksPassed: false,
        diffSummary: 'Forbidden modification in src/watchdog/',
      })!;
      this.eventBus.emit('evolution.updated', { runId, tier: 'L3', status: 'failed', summary: failed.summary });
      return failed;
    }

    const diffStat = execFileSync('git', ['diff', '--stat', `${run.stableCommit ?? 'HEAD'}..HEAD`], {
      cwd: worktreePath,
      encoding: 'utf8',
    }).trim();

    try {
      if (!verifyCommands.length || !run.stableCommit) throw new Error('Missing verification commands or base');
      this.assertClean(worktreePath, verifiedCommit);
      execFileSync('git', ['merge-base', '--is-ancestor', run.stableCommit, verifiedCommit], { cwd: worktreePath });
      for (const step of verifyCommands) {
        if (process.platform === 'win32' && step.cmd === 'npm') {
          execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm', ...step.args], { cwd: worktreePath, stdio: 'pipe' });
        } else {
          execFileSync(step.cmd, step.args, { cwd: worktreePath, stdio: 'pipe' });
        }
      }
      this.assertClean(worktreePath, verifiedCommit);
      const verified = this.repo.update(runId, {
        verifiedCommit,
        status: 'waiting_approval',
        checksPassed: true,
        diffSummary: diffStat || '(no diff)',
      })!;
      this.eventBus.emit('evolution.updated', { runId, tier: 'L3', status: 'waiting_approval', summary: verified.summary });
      return verified;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed = this.repo.update(runId, { status: 'failed', checksPassed: false, diffSummary: redactSecrets(msg).slice(0, 500) })!;
      this.eventBus.emit('evolution.updated', { runId, tier: 'L3', status: 'failed', summary: failed.summary });
      return failed;
    }
  }

  approveAndMergeL3(runId: string): EvolutionRunRecord {
    const run = this.repo.getById(runId);
    if (!run || run.tier !== 'L3' || !run.verifiedCommit || !run.stableCommit || run.status !== 'waiting_approval' || !run.checksPassed || !run.branchName) {
      throw new Error(`L3 run ${runId} is not verified and waiting for approval.`);
    }
    const worktreePath = path.join(this.repoRoot, '.kith-worktrees', runId);
    this.assertClean(worktreePath, run.verifiedCommit);
    if (this.gitValue(this.repoRoot, 'rev-parse', run.branchName) !== run.verifiedCommit) throw new Error('Verified branch changed');
    this.assertClean(this.repoRoot, run.stableCommit, true);
    fs.writeFileSync(path.join(this.repoRoot, '.kith-stable-commit'), run.stableCommit + '\n', 'utf8');
    execFileSync('git', ['merge', '--no-ff', run.verifiedCommit, '-m', `evolution(${runId}): ${run.summary}`], {
      cwd: this.repoRoot,
      stdio: 'pipe',
    });
    this.cleanupWorktree(worktreePath, run.branchName);
    const applied = this.repo.update(runId, { status: 'applied' })!;
    this.eventBus.emit('evolution.updated', { runId, tier: 'L3', status: 'applied', summary: applied.summary });
    return applied;
  }

  rejectL3Run(runId: string): EvolutionRunRecord {
    const run = this.repo.getById(runId);
    if (!run) throw new Error(`L3 run not found: ${runId}`);
    if (run.branchName) {
      this.cleanupWorktree(path.join(this.repoRoot, '.kith-worktrees', runId), run.branchName);
    }
    const rejected = this.repo.update(runId, { status: 'rejected' })!;
    this.eventBus.emit('evolution.updated', { runId, tier: 'L3', status: 'rejected', summary: rejected.summary });
    return rejected;
  }

  private gitValue(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  private assertClean(cwd: string, commit: string, root = false): void {
    const status = this.gitValue(cwd, 'status', '--porcelain', ...(root ? ['--untracked-files=no'] : []));
    if (status || this.gitValue(cwd, 'rev-parse', 'HEAD') !== commit) throw new Error('Commit or working tree changed, verify again');
  }

  private cleanupWorktree(worktreePath: string, branchName: string): void {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktreePath], { cwd: this.repoRoot, stdio: 'ignore' });
    } catch {
      fs.rmSync(worktreePath, { recursive: true, force: true });
    }
    try {
      execFileSync('git', ['branch', '-D', branchName], { cwd: this.repoRoot, stdio: 'ignore' });
    } catch {
      // Ignore if already deleted.
    }
  }
}
