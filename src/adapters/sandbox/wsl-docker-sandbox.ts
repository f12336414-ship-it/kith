import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { SandboxExecRequest, SandboxExecResult, SandboxPort } from '../../contracts/ports.js';

const SAFE_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/;
const SAFE_DISTRO_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SAFE_CONTAINER_DIR_RE = /^\/[a-zA-Z0-9._/-]+$/;
const SAFE_HOST_PATH_RE = /^[\p{L}\p{N}._:\\/ -]+$/u;
const SAFE_CPUS_RE = /^\d+(?:\.\d+)?$/;
const SAFE_MEMORY_RE = /^\d+(?:\.\d+)?[bkmgBKMG]?$/;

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

function assertSafeHostPath(raw: string, label: string): string {
  const trimmed = raw.trim();
  const body = /^[a-zA-Z]:[\\/]/.test(trimmed) ? trimmed.slice(2) : trimmed;
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    body.includes(':') ||
    !SAFE_HOST_PATH_RE.test(trimmed) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)
  ) {
    throw new Error(`Invalid ${label}: contains disallowed characters or traversal.`);
  }
  return trimmed;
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
    const distro = (options.distro ?? process.env.KITH_WSL_DISTRO ?? 'Ubuntu').trim();
    const image = (options.image ?? process.env.KITH_SANDBOX_IMAGE ?? 'local/debian:13').trim();
    const cpus = String(options.cpus ?? '2').trim();
    const memory = String(options.memory ?? '1g').trim();
    const pidsLimit = options.pidsLimit ?? 128;
    if (!SAFE_DISTRO_RE.test(distro)) throw new Error(`Invalid WSL distro name: ${distro}`);
    if (!SAFE_IMAGE_RE.test(image)) throw new Error(`Invalid sandbox image name: ${image}`);
    if (!SAFE_CPUS_RE.test(cpus)) throw new Error(`Invalid sandbox cpus limit: ${cpus}`);
    if (!SAFE_MEMORY_RE.test(memory)) throw new Error(`Invalid sandbox memory limit: ${memory}`);
    if (!Number.isInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 4096) {
      throw new Error(`Invalid sandbox pidsLimit: ${pidsLimit}`);
    }
    this.distro = distro;
    this.image = image;
    this.cpus = cpus;
    this.memory = memory;
    this.pidsLimit = pidsLimit;
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const isWindows = process.platform === 'win32';
    const containerName = `kith-sbx-${randomUUID().slice(0, 8)}`;
    const timeoutMs = req.timeoutMs ?? 30_000;
    const image = (req.image?.trim() || this.image).trim();
    if (!SAFE_IMAGE_RE.test(image)) {
      throw new Error(`Invalid sandbox image name: ${image}`);
    }

    const dockerSubArgs = [
      'run',
      '-i',
      '--rm',
      '--name',
      containerName,
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges',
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
        const safeHost = assertSafeHostPath(m.hostDir, 'readOnlyMount.hostDir');
        if (!SAFE_CONTAINER_DIR_RE.test(m.containerDir) || m.containerDir.includes('..')) {
          throw new Error(`Invalid container mount path: ${m.containerDir}`);
        }
        fs.mkdirSync(safeHost, { recursive: true });
        const hostMount = isWindows ? toWslPath(safeHost) : safeHost;
        dockerSubArgs.push('-v', `${hostMount}:${m.containerDir}:ro`);
      }
    } else {
      const safeWorkDir = assertSafeHostPath(req.workDir, 'workDir');
      fs.mkdirSync(safeWorkDir, { recursive: true });
      const mountDir = isWindows ? toWslPath(safeWorkDir) : safeWorkDir;
      dockerSubArgs.push('-v', `${mountDir}:/work`);
    }
    // Pass command via stdin (`sh -s`) so WSL/host shells never expand `$()`, backticks, or newlines.
    dockerSubArgs.push('-w', '/work', image, 'sh', '-s');

    const cmd = isWindows ? 'wsl' : 'docker';
    const args = isWindows ? ['-d', this.distro, '--exec', 'docker', ...dockerSubArgs] : dockerSubArgs;

    return new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(cmd, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      let timedOut = false;

      child.stdin.on('error', () => {
        // Ignore EPIPE if container exits before consuming full stdin.
      });
      child.stdin.end(`${req.command}\n`);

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
          ? ['-d', this.distro, '--exec', 'docker', 'rm', '-f', containerName]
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
