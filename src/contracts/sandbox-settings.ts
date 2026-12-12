import type { SandboxSettings } from './settings-types.js';

export class SandboxConfigError extends Error {}

export function sandboxImage(value: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(value.trim())) {
    throw new SandboxConfigError('Invalid sandbox image name');
  }
  return value.trim();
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
