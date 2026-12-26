/**
 * Generic harness-agnostic ACP Managed Home & Nesting Depth Isolation.
 *
 * Security boundary note:
 * - This module provides **Managed Mode** isolation: config/log/credential
 *   non-inheritance and privilege attenuation by launching ACP engines inside
 *   an isolated managed HOME/XDG directory that symlinks ONLY the preset's
 *   declared auth files (never `~/.codex/config.toml`, `~/.codex/AGENTS.md`,
 *   `~/.gemini/config/mcp_config.json`, or other global user customizations).
 * - **Strong Isolation** against hostile absolute-path filesystem reads
 *   requires an OS sandbox, container, or separate OS user.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCliProvider } from '../../../contracts/cli-providers.js';
import type { AcpPreset } from '../../../contracts/model-types.js';

export interface ProvisionManagedAcpHomeOptions {
  workspaceDir: string;
  preset: AcpPreset;
  connectionId?: string;
  sourceHomeDir?: string;
  authCheckFiles?: readonly (readonly string[])[];
}

export interface ManagedAcpHomeResult {
  homeDir: string;
  xdgConfigHome: string;
  xdgDataHome: string;
  xdgStateHome: string;
  xdgCacheHome: string;
  linkedAuthFiles: string[];
  env: Record<string, string>;
}

export function computeNextPersonalMemoryDepth(env: NodeJS.ProcessEnv = process.env): string {
  const parsed = Number.parseInt(env.PERSONAL_MEMORY_DEPTH ?? '0', 10);
  const current = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  return String(current + 1);
}

export function sanitizeManagedHomeKey(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 64);
  return clean || 'default';
}

export function buildXdgHomeEnv(homeDir: string): Record<string, string> {
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_STATE_HOME: path.join(homeDir, '.local', 'state'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
  };
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dirPath, 0o700); } catch {}
  }
}

function isSafeRelativeParts(parts: readonly string[]): boolean {
  if (parts.length === 0) return false;
  return parts.every((seg) =>
    typeof seg === 'string' &&
    seg.length > 0 &&
    seg !== '.' &&
    seg !== '..' &&
    !seg.includes('/') &&
    !seg.includes('\\') &&
    !seg.includes('\0')
  );
}

function isContainedPath(rootDir: string, candidate: string): boolean {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(candidate);
  return resolved.startsWith(root + path.sep);
}

function syncAuthFileSymlink(src: string, dest: string): boolean {
  const srcExists = fs.existsSync(src);
  let destStat: fs.Stats | undefined;
  try { destStat = fs.lstatSync(dest); } catch {}

  if (!srcExists) {
    if (destStat?.isSymbolicLink()) {
      try { fs.unlinkSync(dest); } catch {}
    }
    return false;
  }

  ensurePrivateDir(path.dirname(dest));
  if (destStat) {
    if (destStat.isSymbolicLink()) {
      try {
        const currentTarget = fs.readlinkSync(dest);
        if (path.resolve(path.dirname(dest), currentTarget) === path.resolve(src)) {
          return true;
        }
      } catch {}
      try { fs.unlinkSync(dest); } catch { return false; }
    } else {
      // Preserve an existing local non-symlink file inside the managed home.
      return false;
    }
  }

  try {
    fs.symlinkSync(src, dest, process.platform === 'win32' ? 'file' : undefined);
    return true;
  } catch {
    return false;
  }
}

export function provisionManagedAcpHome(opts: ProvisionManagedAcpHomeOptions): ManagedAcpHomeResult {
  const baseRoot = path.join(path.resolve(opts.workspaceDir), 'runtime', 'acp-homes');
  const key = sanitizeManagedHomeKey(opts.connectionId?.trim() || opts.preset);
  const homeDir = path.join(baseRoot, key);
  if (!isContainedPath(baseRoot, homeDir)) {
    throw new Error(`Invalid managed ACP home key: ${key}`);
  }

  ensurePrivateDir(baseRoot);
  ensurePrivateDir(homeDir);
  const env = buildXdgHomeEnv(homeDir);
  ensurePrivateDir(env.XDG_CONFIG_HOME);
  ensurePrivateDir(env.XDG_DATA_HOME);
  ensurePrivateDir(env.XDG_STATE_HOME);
  ensurePrivateDir(env.XDG_CACHE_HOME);

  const sourceHome = path.resolve(opts.sourceHomeDir ?? os.homedir());
  const authSpecs = opts.authCheckFiles ?? getCliProvider(opts.preset)?.authCheckFiles ?? [];
  const linkedAuthFiles: string[] = [];

  for (const parts of authSpecs) {
    if (!isSafeRelativeParts(parts)) continue;
    const src = path.join(sourceHome, ...parts);
    const dest = path.join(homeDir, ...parts);
    if (!isContainedPath(sourceHome, src) || !isContainedPath(homeDir, dest)) continue;
    if (path.resolve(src) === path.resolve(dest)) continue;
    if (syncAuthFileSymlink(src, dest)) {
      linkedAuthFiles.push(parts.join('/'));
    }
  }

  return {
    homeDir,
    xdgConfigHome: env.XDG_CONFIG_HOME,
    xdgDataHome: env.XDG_DATA_HOME,
    xdgStateHome: env.XDG_STATE_HOME,
    xdgCacheHome: env.XDG_CACHE_HOME,
    linkedAuthFiles,
    env,
  };
}
