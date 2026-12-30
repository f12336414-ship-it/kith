import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxProvisionResult } from '../../contracts/ports.js';
import {
  parseSandboxRuntimeProfile,
  SANDBOX_RUNTIME_SPECS,
  type SandboxRuntimeProfile,
} from '../../contracts/sandbox-settings.js';
import type { SandboxSettings } from '../../contracts/settings-types.js';

export const SANDBOX_CONTAINER_ENV_ARGS = [
  '-e', 'HOME=/tmp',
  '-e', 'XDG_CACHE_HOME=/tmp/.cache',
  '-e', 'NPM_CONFIG_CACHE=/tmp/.npm',
  '-e', 'PIP_CACHE_DIR=/tmp/.pip',
] as const;

const NODE24_MIRROR_BASES = [
  'https://cdn.npmmirror.com/binaries/node/latest-v24.x',
  'https://nodejs.org/dist/latest-v24.x',
] as const;

export type ProvisionDockerFn = (
  distro: string,
  args: string[],
  signal: AbortSignal,
  input?: string
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface SandboxProvisionDeps {
  runDocker: ProvisionDockerFn;
  fetchText?: (url: string, signal: AbortSignal) => Promise<string>;
  downloadToFile?: (url: string, destPath: string, signal: AbortSignal) => Promise<void>;
  onImageActivated?: (image: string) => void;
}

export function parseNodeTarballEntry(shasumsText: string, arch: 'arm64' | 'x64'): { filename: string; sha256: string } {
  const re = new RegExp(`^([0-9a-f]{64})\\s+(node-v24\\.\\d+\\.\\d+-linux-${arch}\\.tar\\.xz)$`, 'm');
  const match = re.exec(shasumsText);
  if (!match) throw new Error(`Unable to find Node.js 24 linux-${arch} tarball in SHASUMS256.txt`);
  return { sha256: match[1], filename: match[2] };
}

export function buildProfileDockerfile(profile: SandboxRuntimeProfile, nodeTarball?: string): string {
  const lines = ['FROM local/debian:13'];
  if (profile === 'python3') {
    lines.push('RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python3-venv ca-certificates && rm -rf /var/lib/apt/lists/*');
    return lines.join('\n') + '\n';
  }
  if (profile === 'node24') {
    if (!nodeTarball || !/^node-v24\.\d+\.\d+-linux-(?:arm64|x64)\.tar\.xz$/.test(nodeTarball)) {
      throw new Error(`Invalid node24 tarball filename: ${String(nodeTarball)}`);
    }
    lines.push(
      'RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates libstdc++6 libatomic1 xz-utils && rm -rf /var/lib/apt/lists/*',
      `COPY ${nodeTarball} /tmp/node.tar.xz`,
      'RUN tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && rm -f /tmp/node.tar.xz && node -v && python3 --version',
    );
    return lines.join('\n') + '\n';
  }
  if (profile === 'full') {
    if (!nodeTarball || !/^node-v24\.\d+\.\d+-linux-(?:arm64|x64)\.tar\.xz$/.test(nodeTarball)) {
      throw new Error(`Invalid full profile node tarball filename: ${String(nodeTarball)}`);
    }
    lines.push(
      'RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip python3-venv git jq ca-certificates libstdc++6 libatomic1 xz-utils && rm -rf /var/lib/apt/lists/*',
      `COPY ${nodeTarball} /tmp/node.tar.xz`,
      'RUN tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && rm -f /tmp/node.tar.xz && node -v && python3 --version && git --version && jq --version',
    );
    return lines.join('\n') + '\n';
  }
  return lines.join('\n') + '\n';
}

export function smokeCheckCommand(profile: SandboxRuntimeProfile): string {
  switch (profile) {
    case 'base': return 'echo sh=ok';
    case 'python3': return 'echo "python3=$(python3 --version)" && echo "pip3=$(pip3 --version)"';
    case 'node24': return 'echo "node=$(node -v)" && echo "npm=$(npm -v)" && echo "python3=$(python3 --version)"';
    case 'full': return 'echo "node=$(node -v)" && echo "npm=$(npm -v)" && echo "python3=$(python3 --version)" && echo "pip3=$(pip3 --version)" && echo "git=$(git --version)" && echo "jq=$(jq --version)"';
  }
}

function parseVerifiedVersions(stdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

async function defaultFetchText(url: string, signal: AbortSignal): Promise<string> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.text();
}

async function defaultDownloadToFile(url: string, destPath: string, signal: AbortSignal): Promise<void> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
}

async function runHardenedSmoke(
  deps: SandboxProvisionDeps,
  distro: string,
  image: string,
  profile: SandboxRuntimeProfile,
  signal: AbortSignal,
): Promise<{ ok: boolean; versions: Record<string, string>; stderr: string }> {
  const res = await deps.runDocker(distro, [
    'run', '--rm', '--read-only', '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m', '--network=none',
    ...SANDBOX_CONTAINER_ENV_ARGS, image, 'sh', '-c', smokeCheckCommand(profile),
  ], signal);
  return { ok: res.exitCode === 0, versions: parseVerifiedVersions(res.stdout), stderr: res.stderr };
}

async function ensureBaseImage(deps: SandboxProvisionDeps, distro: string, signal: AbortSignal): Promise<void> {
  const check = await deps.runDocker(distro, ['image', 'inspect', 'local/debian:13'], signal);
  if (check.exitCode === 0) return;
  const slim = await deps.runDocker(distro, ['image', 'inspect', 'debian:13-slim'], signal);
  if (slim.exitCode === 0) {
    const tag = await deps.runDocker(distro, ['tag', 'debian:13-slim', 'local/debian:13'], signal);
    if (tag.exitCode === 0) return;
  }
  const pull = await deps.runDocker(distro, ['pull', 'debian:13-slim'], signal);
  if (pull.exitCode !== 0) throw new Error(`Base image local/debian:13 missing and pulling debian:13-slim failed: ${pull.stderr.trim().slice(0, 200)}`);
  const tag = await deps.runDocker(distro, ['tag', 'debian:13-slim', 'local/debian:13'], signal);
  if (tag.exitCode !== 0) throw new Error(`Failed tagging local/debian:13: ${tag.stderr.trim().slice(0, 200)}`);
}

async function downloadVerifiedNodeTarball(
  deps: SandboxProvisionDeps,
  distro: string,
  tmpDir: string,
  signal: AbortSignal,
): Promise<string> {
  const info = await deps.runDocker(distro, ['info', '--format', '{{.Architecture}}'], signal);
  const arch: 'arm64' | 'x64' = /aarch64|arm64/i.test(info.stdout) ? 'arm64' : 'x64';
  const fetchText = deps.fetchText ?? defaultFetchText;
  const downloadToFile = deps.downloadToFile ?? defaultDownloadToFile;
  let lastErr: unknown;
  for (const base of NODE24_MIRROR_BASES) {
    try {
      const shasums = await fetchText(`${base}/SHASUMS256.txt`, signal);
      const entry = parseNodeTarballEntry(shasums, arch);
      const dest = path.join(tmpDir, entry.filename);
      await downloadToFile(`${base}/${entry.filename}`, dest, signal);
      const actual = createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
      if (actual !== entry.sha256) {
        throw new Error(`SHA-256 mismatch for ${entry.filename}: expected ${entry.sha256}, got ${actual}`);
      }
      return entry.filename;
    } catch (err) {
      if (err instanceof Error && /SHA-256 mismatch/.test(err.message)) throw err;
      lastErr = err;
    }
  }
  throw new Error(`Failed to fetch verified Node.js 24 (${arch}) tarball: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

export async function provisionSandboxRuntime(
  rawProfile: SandboxRuntimeProfile,
  config: Pick<SandboxSettings, 'distro'>,
  deps: SandboxProvisionDeps,
  opts?: { signal?: AbortSignal; setAsDefault?: boolean },
): Promise<SandboxProvisionResult> {
  const profile = parseSandboxRuntimeProfile(rawProfile);
  const spec = SANDBOX_RUNTIME_SPECS[profile];
  const timeout = AbortSignal.timeout(300_000);
  const signal = opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  const activate = opts?.setAsDefault !== false;

  const inspect = await deps.runDocker(config.distro, ['image', 'inspect', spec.image], signal);
  if (inspect.exitCode === 0) {
    const smoke = await runHardenedSmoke(deps, config.distro, spec.image, profile, signal);
    if (smoke.ok) {
      if (activate) deps.onImageActivated?.(spec.image);
      return {
        ok: true, profile, image: spec.image, alreadyPresent: true,
        verifiedVersions: smoke.versions, activatedAsDefault: activate && Boolean(deps.onImageActivated),
        detail: `已存在并通过只读离线自检：${spec.image}`,
      };
    }
  }

  await ensureBaseImage(deps, config.distro, signal);
  if (profile !== 'base') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-sbx-prov-'));
    try {
      const nodeTarball = (profile === 'node24' || profile === 'full')
        ? await downloadVerifiedNodeTarball(deps, config.distro, tmpDir, signal)
        : undefined;
      fs.writeFileSync(path.join(tmpDir, 'Dockerfile'), buildProfileDockerfile(profile, nodeTarball), 'utf8');
      const build = await deps.runDocker(config.distro, ['build', '-t', spec.image, tmpDir], signal);
      if (build.exitCode !== 0) {
        throw new Error(`Docker build failed for ${spec.image}: ${build.stderr.trim().slice(0, 400)}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const verified = await runHardenedSmoke(deps, config.distro, spec.image, profile, signal);
  if (!verified.ok) {
    throw new Error(`Hardened offline smoke check failed for ${spec.image}: ${verified.stderr.trim().slice(0, 300)}`);
  }
  if (activate) deps.onImageActivated?.(spec.image);
  return {
    ok: true, profile, image: spec.image, alreadyPresent: false,
    verifiedVersions: verified.versions, activatedAsDefault: activate && Boolean(deps.onImageActivated),
    detail: `已按白名单配方构建并校验通过：${spec.image}`,
  };
}
