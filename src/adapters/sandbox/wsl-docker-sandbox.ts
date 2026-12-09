import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { SandboxExecRequest, SandboxExecResult, SandboxPort } from '../../contracts/ports.js';

export function toWslPath(winPath: string): string {
  const normalized = winPath.trim();
  const match = /^([a-zA-Z]):[\\/](.*)$/.exec(normalized);
  if (match) {
    const drive = match[1].toLowerCase();
    const rest = match[2].replace(/\\/g, '/').replace(/\/+$/, '');
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }
  return normalized.replace(/\\/g, '/');
}

export interface WslDockerSandboxOptions {
  distro?: string;
  image?: string;
  cpus?: string;
  memory?: string;
  pidsLimit?: number;
}

export class WslDockerSandbox implements SandboxPort {
  readonly name = 'wsl-docker';
  private readonly distro: string;
  private readonly image: string;
  private readonly cpus: string;
  private readonly memory: string;
  private readonly pidsLimit: number;

  constructor(options: WslDockerSandboxOptions = {}) {
    this.distro = options.distro ?? process.env.KITH_WSL_DISTRO ?? 'Ubuntu';
    this.image = options.image ?? process.env.KITH_SANDBOX_IMAGE ?? 'local/debian:13';
    this.cpus = options.cpus ?? '2';
    this.memory = options.memory ?? '1g';
    this.pidsLimit = options.pidsLimit ?? 128;
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const isWindows = process.platform === 'win32';
    const containerName = `kith-sbx-${randomUUID().slice(0, 8)}`;
    const timeoutMs = req.timeoutMs ?? 30_000;
    const image = req.image?.trim() || this.image;

    const dockerSubArgs = [
      'run',
      '--rm',
      '--name',
      containerName,
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=128m',
      '--cpus',
      this.cpus,
      '--memory',
      this.memory,
      '--pids-limit',
      String(this.pidsLimit),
    ];
    if (!req.allowNetwork) {
      dockerSubArgs.push('--network=none');
    }
    if (req.readOnlyMounts?.length) {
      for (const m of req.readOnlyMounts) {
        fs.mkdirSync(m.hostDir, { recursive: true });
        const hostMount = isWindows ? toWslPath(m.hostDir) : m.hostDir;
        dockerSubArgs.push('-v', `${hostMount}:${m.containerDir}:ro`);
      }
    } else {
      fs.mkdirSync(req.workDir, { recursive: true });
      const mountDir = isWindows ? toWslPath(req.workDir) : req.workDir;
      dockerSubArgs.push('-v', `${mountDir}:/work`);
    }
    dockerSubArgs.push('-w', '/work', image, 'sh', '-lc', req.command);

    const cmd = isWindows ? 'wsl' : 'docker';
    const args = isWindows ? ['-d', this.distro, '--', 'docker', ...dockerSubArgs] : dockerSubArgs;

    return new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(cmd, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      const timer = setTimeout(() => {
        timedOut = true;
        const rmCmd = isWindows ? 'wsl' : 'docker';
        const rmArgs = isWindows
          ? ['-d', this.distro, '--', 'docker', 'rm', '-f', containerName]
          : ['rm', '-f', containerName];
        spawn(rmCmd, rmArgs, { stdio: 'ignore', windowsHide: true });
        child.kill('SIGKILL');
      }, timeoutMs);

      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.once('close', (code) => {
        clearTimeout(timer);
        resolve({
          exitCode: timedOut ? 124 : (code ?? 1),
          stdout,
          stderr,
          timedOut,
        });
      });
    });
  }
}
