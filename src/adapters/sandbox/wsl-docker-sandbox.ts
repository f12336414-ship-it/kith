import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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

function resolveMount(raw: string, label: string, workspaceRoot?: string): string {
  const target = path.resolve(assertSafeHostPath(raw, label));
  if (!workspaceRoot) {
    fs.mkdirSync(target, { recursive: true });
    return fs.realpathSync(target);
  }
  const root = fs.realpathSync(workspaceRoot);
  const check = (candidate: string) => {
    const rel = path.relative(root, fs.realpathSync(candidate));
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error('Sandbox mount must resolve within its workspace root.');
    }
  };
  let parent = target;
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  check(parent);
  fs.mkdirSync(target, { recursive: true });
  check(target);
  return fs.realpathSync(target);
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
    req.signal?.throwIfAborted();
    const containerName = `kith-sbx-${randomUUID()}`;
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(120_000, Math.trunc(req.timeoutMs ?? 30_000))));
    const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
    const image = (req.image?.trim() || this.image).trim();
    if (!SAFE_IMAGE_RE.test(image)) throw new Error(`Invalid sandbox image name: ${image}`);

    const createArgs = [
      'create', '-i', '--name', containerName, '--read-only', '--cap-drop=ALL',
      '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m',
      '--cpus', this.cpus, '--memory', this.memory, '--pids-limit', String(this.pidsLimit),
    ];
    if (!req.allowNetwork) createArgs.push('--network=none');
    if (req.readOnlyMounts?.length) {
      for (const mount of req.readOnlyMounts) {
        if (!SAFE_CONTAINER_DIR_RE.test(mount.containerDir) || mount.containerDir.includes('..')) {
          throw new Error(`Invalid container mount path: ${mount.containerDir}`);
        }
        const host = resolveMount(mount.hostDir, 'readOnlyMount.hostDir', req.workspaceRoot);
        createArgs.push('-v', `${isWindows ? toWslPath(host) : host}:${mount.containerDir}:ro`);
      }
    } else {
      const host = resolveMount(req.workDir, 'workDir', req.workspaceRoot);
      createArgs.push('-v', `${isWindows ? toWslPath(host) : host}:/work`);
    }
    createArgs.push('-w', '/work', image, 'sh', '-s');

    let created = false;
    try {
      const create = await this.docker(createArgs, signal);
      if (create.exitCode !== 0) return { ...create, timedOut: false };
      created = true;
      signal.throwIfAborted();
      const result = await this.docker(['start', '--attach', '--interactive', containerName], signal, `${req.command}\n`);
      return { ...result, timedOut: false };
    } catch (err) {
      req.signal?.throwIfAborted();
      if (timeout.aborted) return { exitCode: 124, stdout: '', stderr: 'Sandbox execution timed out.', timedOut: true };
      throw err;
    } finally {
      // A timed-out create may have registered an inert container just before its client was stopped.
      if (created || signal.aborted) {
        const result = await this.docker(['rm', '-f', containerName], AbortSignal.timeout(10_000));
        if (result.exitCode !== 0 && !/No such container/i.test(result.stderr)) {
          throw new Error(`Unable to confirm sandbox teardown (exit code ${result.exitCode}).`);
        }
      }
    }
  }

  private docker(args: string[], signal: AbortSignal, input = ''): Promise<Omit<SandboxExecResult, 'timedOut'>> {
    signal.throwIfAborted();
    const isWindows = process.platform === 'win32';
    const cmd = isWindows ? 'wsl' : 'docker';
    const argv = isWindows ? ['-d', this.distro, '--exec', 'docker', ...args] : args;
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal, killSignal: 'SIGKILL' });
      let stdout = '';
      let stderr = '';
      let processError: Error | undefined;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      child.stdin.on('error', () => {});
      child.on('error', (error) => { processError = error; });
      child.once('close', (code) => {
        if (signal.aborted) reject(signal.reason);
        else if (processError) reject(processError);
        else resolve({ exitCode: code ?? 1, stdout, stderr });
      });
      child.stdin.end(input);
    });
  }
}
