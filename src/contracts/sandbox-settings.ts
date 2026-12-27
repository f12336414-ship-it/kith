import type { SandboxSettings } from './settings-types.js';

export class SandboxConfigError extends Error {}

export function sandboxImage(value: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(value.trim())) {
    throw new SandboxConfigError('Invalid sandbox image name');
  }
  return value.trim();
}

export const SANDBOX_RUNTIME_PROFILES = ['base', 'node24', 'python3', 'full'] as const;
export type SandboxRuntimeProfile = typeof SANDBOX_RUNTIME_PROFILES[number];

export interface SandboxRuntimeSpec {
  profile: SandboxRuntimeProfile;
  image: string;
  description: string;
  commands: readonly string[];
}

export const SANDBOX_RUNTIME_SPECS: Readonly<Record<SandboxRuntimeProfile, SandboxRuntimeSpec>> = {
  base: { profile: 'base', image: 'local/debian:13', description: 'Minimal Debian 13 shell', commands: ['sh', 'bash', 'perl', 'awk', 'sed'] },
  node24: { profile: 'node24', image: 'local/kith-sandbox:node24', description: 'Debian 13 + Node.js 24 LTS + Python 3', commands: ['node', 'npm', 'npx', 'python3'] },
  python3: { profile: 'python3', image: 'local/kith-sandbox:python3', description: 'Debian 13 + Python 3 + pip/venv', commands: ['python3', 'pip3', 'pip'] },
  full: { profile: 'full', image: 'local/kith-sandbox:full', description: 'Debian 13 + Node.js 24 LTS + Python 3 + pip/venv + git + jq', commands: ['node', 'npm', 'npx', 'python3', 'pip3', 'git', 'jq'] },
};

export function isSandboxRuntimeProfile(value: unknown): value is SandboxRuntimeProfile {
  return typeof value === 'string' && (SANDBOX_RUNTIME_PROFILES as readonly string[]).includes(value);
}

export function parseSandboxRuntimeProfile(raw: unknown): SandboxRuntimeProfile {
  if (!isSandboxRuntimeProfile(raw)) {
    throw new SandboxConfigError(`Unsupported sandbox runtime profile: ${String(raw)}. Allowed: ${SANDBOX_RUNTIME_PROFILES.join(', ')}`);
  }
  return raw;
}

const MISSING_CMD_RE = /(?:^|[:\s])(node|npm|npx|python3?|pip3?|git|jq):\s*(?:not found|command not found)|not found.*\b(node|npm|npx|python3?|pip3?|git|jq)\b/i;

export function suggestSandboxProfileForMissingCommand(
  stderr: string,
  exitCode: number,
): { missingCommand: string; recommendedProfile: SandboxRuntimeProfile } | null {
  if (exitCode !== 127 && !/not found/i.test(stderr)) return null;
  const m = MISSING_CMD_RE.exec(stderr);
  const cmd = (m?.[1] ?? m?.[2] ?? '').toLowerCase();
  if (!cmd) return null;
  const recommendedProfile: SandboxRuntimeProfile =
    cmd === 'node' || cmd === 'npm' || cmd === 'npx' ? 'node24'
      : cmd === 'git' || cmd === 'jq' ? 'full'
        : 'python3';
  return { missingCommand: cmd, recommendedProfile };
}

export function sandboxSettings(options: Partial<SandboxSettings>, env: { KITH_WSL_DISTRO?: string; KITH_SANDBOX_IMAGE?: string } = {}): SandboxSettings {
  const {
    distro = env.KITH_WSL_DISTRO || 'Ubuntu', image = env.KITH_SANDBOX_IMAGE || 'local/debian:13', enabled = true,
    cpus = '2', memory = '1g', pidsLimit = 128, defaultTimeoutMs = 30_000,
  } = options;
  if (typeof enabled !== 'boolean') throw new SandboxConfigError('Invalid sandbox enabled flag');
  if (typeof distro !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(distro.trim())) throw new SandboxConfigError('Invalid WSL distro name');
  if (typeof cpus !== 'string' || !/^\d+(?:\.\d+)?$/.test(cpus.trim()) || !Number.isFinite(+cpus) || +cpus <= 0) {
    throw new SandboxConfigError('Invalid sandbox cpus limit');
  }
  if (typeof memory !== 'string' || !/^\d+(?:\.\d+)?[bkmgBKMG]?$/.test(memory.trim()) || Number.parseFloat(memory) <= 0) {
    throw new SandboxConfigError('Invalid sandbox memory limit');
  }
  if (!Number.isInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 4096) throw new SandboxConfigError('Invalid sandbox pidsLimit');
  if (!Number.isInteger(defaultTimeoutMs) || defaultTimeoutMs < 1 || defaultTimeoutMs > 120_000) {
    throw new SandboxConfigError('Invalid sandbox defaultTimeoutMs');
  }
  return { enabled, distro: distro.trim(), image: sandboxImage(image), cpus: cpus.trim(), memory: memory.trim(), pidsLimit, defaultTimeoutMs };
}
