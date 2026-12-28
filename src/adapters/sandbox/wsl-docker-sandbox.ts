import {
  parseSandboxRuntimeProfile, SANDBOX_RUNTIME_SPECS, sandboxImage, sandboxSettings,
  suggestSandboxProfileForMissingCommand, type SandboxRuntimeProfile,
} from '../../contracts/sandbox-settings.js';
import type { SandboxSettings } from '../../contracts/settings-types.js';
import { provisionSandboxRuntime, SANDBOX_CONTAINER_ENV_ARGS } from './sandbox-provisioner.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxExecRequest, SandboxExecResult, SandboxPort, SandboxProvisionResult } from '../../contracts/ports.js';

const SAFE_CONTAINER_DIR_RE = /^\/[a-zA-Z0-9._/-]+$/;
const SAFE_HOST_PATH_RE = /^[\p{L}\p{N}._:+\\/ -]+$/u;
const FORBIDDEN_MOUNT_SEGMENTS = new Set([
  'config', 'memory', 'auth-profiles', 'browser-profile', 'browser-profiles', 'web-admin',
  '.git', 'archive', 'channels', 'secrets.env', 'kith.db', 'kith.db-wal', 'kith.db-shm',
]);
const SENSITIVE_MOUNT_RE =
  /(?:^|[\\/])(?:\.ssh|\.aws|\.kube|\.docker|\.env(?:\.[a-z0-9_-]+)?|secrets\.env|auth-profiles|browser-?profiles?|web-admin|kith\.db(?:-(?:wal|shm))?|src[\\/]watchdog|memory[\\/]projects)(?:[\\/]|$)/i;

export function shouldPassHostUser(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'linux';
}

export function resolveDockerCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = fs.existsSync
): string {
  if (platform === 'win32') return 'wsl';
  if (platform === 'darwin') {
    for (const rawDir of (env.PATH || '').split(':')) {
      const dir = rawDir.trim();
      if (dir && exists(path.posix.join(dir, 'docker'))) return 'docker';
    }
    const homeDir = env.HOME?.trim() || os.homedir();
    const fallbacks = [
      path.posix.join(homeDir, '.orbstack/bin/docker'),
      '/usr/local/bin/docker',
      '/opt/homebrew/bin/docker',
      '/Applications/OrbStack.app/Contents/MacOS/xbin/docker',
      '/Applications/Docker.app/Contents/Resources/bin/docker',
    ];
    return fallbacks.find((p) => exists(p)) ?? 'docker';
  }
  return 'docker';
}

function assertNotSensitiveMount(realPath: string, realRoot?: string): void {
  if (SENSITIVE_MOUNT_RE.test(realPath)) {
    throw new Error('Sandbox mount cannot access sensitive or protected directories.');
  }
  if (!realRoot) return;
  const rel = path.relative(realRoot, realPath);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error('Sandbox mount must resolve within its workspace root.');
  }
  const topSeg = rel.split(/[\\/]/)[0]?.toLowerCase() ?? '';
  if (topSeg && FORBIDDEN_MOUNT_SEGMENTS.has(topSeg)) {
    throw new Error(`Sandbox mount cannot access protected workspace folder '${topSeg}'.`);
  }
}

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
    const resolved = fs.realpathSync(target);
    assertNotSensitiveMount(resolved);
    return resolved;
  }
  const root = fs.realpathSync(workspaceRoot);
  const check = (candidate: string) => {
    const resolved = fs.realpathSync(candidate);
    assertNotSensitiveMount(resolved, root);
    return resolved;
  };
  let parent = target;
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  check(parent);
  fs.mkdirSync(target, { recursive: true });
  return check(target);
}
export class WslDockerSandbox implements SandboxPort {
  readonly name = 'wsl-docker';
  private readonly options: () => SandboxSettings;
  private readonly onImageActivated?: (image: string) => void;

  constructor(options: Partial<SandboxSettings> | (() => SandboxSettings) = {}, provisionOpts: { onImageActivated?: (image: string) => void } = {}) {
    if (typeof options === 'function') this.options = () => sandboxSettings(options());
    else {
      const fixed = sandboxSettings(options, process.env);
      this.options = () => fixed;
    }
    this.onImageActivated = provisionOpts.onImageActivated;
  }

  async provision(profile: SandboxRuntimeProfile, opts?: { signal?: AbortSignal; setAsDefault?: boolean }): Promise<SandboxProvisionResult> {
    const config = this.options();
    if (!config.enabled) throw new Error('Sandbox disabled.');
    return provisionSandboxRuntime(profile, config, {
      runDocker: (d, a, s, i) => this.docker(d, a, s, i),
      onImageActivated: this.onImageActivated,
    }, opts);
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const config = this.options();
    if (!config.enabled) throw new Error('Sandbox disabled.');
    const isWindows = process.platform === 'win32';
    req.signal?.throwIfAborted();
    const containerName = `kith-sbx-${randomUUID()}`;
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(120_000, Math.trunc(req.timeoutMs ?? config.defaultTimeoutMs))));
    const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
    const image = req.runtime !== undefined
      ? SANDBOX_RUNTIME_SPECS[parseSandboxRuntimeProfile(req.runtime)].image
      : sandboxImage(req.image?.trim() || config.image);

    const createArgs = [
      'create', '-i', '--name', containerName, '--read-only', '--cap-drop=ALL',
      '--security-opt', 'no-new-privileges', '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m',
      '--cpus', config.cpus, '--memory', config.memory, '--pids-limit', String(config.pidsLimit),
      ...SANDBOX_CONTAINER_ENV_ARGS,
    ];
    if (!req.allowNetwork) createArgs.push('--network=none');
    if (req.env) {
      for (const [k, v] of Object.entries(req.env)) {
        if (/^KITH_MONITOR_[A-Z0-9_]+$/.test(k) && typeof v === 'string') {
          createArgs.push('-e', `${k}=${v}`);
        }
      }
    }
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
      // With all capabilities dropped, container root cannot access a private host directory.
      const uid = process.getuid?.();
      const gid = process.getgid?.();
      if (shouldPassHostUser() && uid && gid !== undefined) createArgs.push('--user', uid + ':' + gid);
      createArgs.push('-v', `${isWindows ? toWslPath(host) : host}:/work`);
    }
    const monScript = req.monitorScript;
    if (monScript) {
      const runner = monScript.runner === 'python3' ? 'python3' : monScript.runner === 'sh' ? 'sh' : 'node';
      const ext = runner === 'python3' ? 'py' : runner === 'sh' ? 'sh'
        : monScript.path.endsWith('.mjs') ? 'mjs' : monScript.path.endsWith('.cjs') ? 'cjs' : 'js';
      const tmpFile = `/tmp/kith-mon.${ext}`;
      createArgs.push('-w', '/work', image, 'sh', '-c', `cat > ${tmpFile} && exec ${runner} ${tmpFile}`);
    } else {
      createArgs.push('-w', '/work', image, 'sh', '-s');
    }

    let created = false;
    try {
      const create = await this.docker(config.distro, createArgs, signal);
      if (create.exitCode !== 0) return { ...create, timedOut: false };
      created = true;
      signal.throwIfAborted();
      const stdinPayload = monScript ? `${monScript.content}\n` : `${req.command}\n`;
      const result = await this.docker(config.distro, ['start', '--attach', '--interactive', containerName], signal, stdinPayload);
      const missing = suggestSandboxProfileForMissingCommand(result.stderr, result.exitCode);
      const missingRuntimeHint = missing
        ? `沙箱缺少 "${missing.missingCommand}" 运行时。可先调用 kith_sandbox_provision(profile="${missing.recommendedProfile}") 构建并激活白名单沙箱镜像，再重试当前命令。`
        : undefined;
      return { ...result, timedOut: false, ...(missingRuntimeHint ? { missingRuntimeHint } : {}) };
    } catch (err) {
      req.signal?.throwIfAborted();
      if (timeout.aborted) return { exitCode: 124, stdout: '', stderr: 'Sandbox execution timed out.', timedOut: true };
      throw err;
    } finally {
      // A timed-out create may have registered an inert container just before its client was stopped.
      if (created || signal.aborted) {
        const result = await this.docker(config.distro, ['rm', '-f', containerName], AbortSignal.timeout(10_000));
        if (result.exitCode !== 0 && !/No such container/i.test(result.stderr)) {
          throw new Error(`Unable to confirm sandbox teardown (exit code ${result.exitCode}).`);
        }
      }
    }
  }

  private docker(distro: string, args: string[], signal: AbortSignal, input = ''): Promise<Omit<SandboxExecResult, 'timedOut'>> {
    signal.throwIfAborted();
    const isWindows = process.platform === 'win32';
    const cmd = resolveDockerCommand();
    const argv = isWindows ? ['-d', distro, '--exec', 'docker', ...args] : args;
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
