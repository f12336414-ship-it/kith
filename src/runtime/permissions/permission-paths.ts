import path from 'node:path';
import { targetsLocalControl } from '../../kernel/local-control.js';

export const SENSITIVE_PATH_RE =
  /(?:^|[\s"'/:\\])(?:(?:web-admin|browser-?profiles?|KithBrowserProfiles?|wsl_proxy_bridge\.py|wsl-cdp-bridge(?:@[\w-]+)?\.service)\b|\.ssh[\\/](?:id_[^\\/\s]+|authorized_keys|config)\b|secrets\.env\b|\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'/:\\])|auth-profiles(?:[\\/]|$)|antigravity-oauth-token\b|oauth_creds\.json\b|application_default_credentials\.json\b|rclone\.conf\b|colab-cli[\\/]sessions\.json\b|huggingface[\\/](?:stored_tokens|token)\b|\.credentials\.json\b|\.aws[\\/](?:credentials|config)\b|\.git-credentials\b|\.netrc\b|\.npmrc\b|\.pypirc\b|\.docker[\\/]config\.json\b|gh[\\/]hosts\.yml\b|\.kube[\\/]config\b|kith\.db(?:-(?:wal|shm))?\b|\/etc\/(?:shadow|sudoers)\b)/i;

const FORBIDDEN_WORKSPACE_ROOTS = new Set([
  'config',
  'auth-profiles', 'browser-profile', 'browser-profiles', 'web-admin',
  '.git',
  'archive',
  'channels',
  'secrets.env',
  'kith.db',
  'kith.db-wal',
  'kith.db-shm',
  'kith.db.permissions', 'kith.db.permissions-wal', 'kith.db.permissions-shm',
]);
export const WATCHDOG_PATH_RE = /(?:^|[\\/])src[\\/]watchdog(?:[\\/]|$)/i;
const SAFE_PATH_CHARS_RE = /^[\p{L}\p{N}._:+\\/ -]+$/u;

export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return platform === 'win32' || platform === 'darwin' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

export function isExternalAbsoluteOrHomePath(raw: string): boolean {
  return raw.startsWith('~') || raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(raw);
}

function isInsideRoot(target: string, root: string, forbidSensitiveTop: boolean): boolean {
  const absRoot = path.resolve(root);
  const rel = path.relative(absRoot, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (!rel) return true;
  if (forbidSensitiveTop) {
    const topSeg = rel.split(/[\\/]/)[0]?.toLowerCase() ?? '';
    if (FORBIDDEN_WORKSPACE_ROOTS.has(topSeg)) return false;
  }
  return true;
}

export function isPathAllowedWithinRoots(
  rawPath: string,
  baseDir: string,
  allowedRoots: readonly string[],
  workspaceDir?: string,
  canonicalizePath?: (target: string) => string
): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith('~')) return false;
  if (process.platform !== 'win32' && /^(?:[A-Za-z]:|\\\\)/.test(trimmed)) return false;
  if (SENSITIVE_PATH_RE.test(trimmed)) return false;
  if (process.platform === 'win32' && trimmed.startsWith('/') && !/^[a-zA-Z]:/.test(trimmed)) {
    return false;
  }
  const resolved = isExternalAbsoluteOrHomePath(trimmed) ? path.resolve(trimmed) : path.resolve(baseDir, trimmed);
  const absWs = workspaceDir ? path.resolve(workspaceDir) : undefined;
  return allowedRoots.some((root) => {
    const absRoot = path.resolve(root);
    const forbidTop = Boolean(absWs && samePath(absRoot, absWs));
    if (!isInsideRoot(resolved, absRoot, forbidTop)) return false;
    try {
      const actual = canonicalizePath?.(resolved) ?? resolved;
      const actualRoot = canonicalizePath?.(absRoot) ?? absRoot;
      return !SENSITIVE_PATH_RE.test(actual) && !WATCHDOG_PATH_RE.test(actual) && isInsideRoot(actual, actualRoot, forbidTop);
    } catch {
      return false;
    }
  });
}

// Runners may read permitted files, but only host control services write control data.
export function managesControlData(
  target: string, base: string, workspace: string, canonicalize?: (file: string) => string
): boolean {
  const protectedRoots = [path.resolve(workspace, 'memory', 'projects'), path.resolve(workspace, 'config')];
  const resolved = path.resolve(base, target);
  const overlaps = (file: string, root: string) => isInsideRoot(file, root, false) || isInsideRoot(root, file, false);
  if (protectedRoots.some(root => overlaps(resolved, root))) return true;
  if (!canonicalize) return false;
  try { return protectedRoots.some(root => overlaps(canonicalize(resolved), canonicalize(root))); }
  catch { return false; } // isPathAllowedWithinRoots rejects unresolved paths.
}

/** Check direct (including canonical alias) access to host-managed memory, not
 * source directories with similar names. A scoped recursive read may not scan an
 * ancestor of the private tree. Arbitrary approved programs are not a filesystem sandbox. */
export function targetsManagedMemory(target:string,base:string,workspace:string,canonicalize?: (file:string)=>string,scanAncestor=false):boolean {
  const root=path.resolve(workspace,'memory'), resolved=path.resolve(base,target);
  const hit=(file:string,dir:string)=>isInsideRoot(file,dir,false)||(scanAncestor&&isInsideRoot(dir,file,false));
  if(hit(resolved,root))return true;
  if(!canonicalize)return false;
  try{return hit(canonicalize(resolved),canonicalize(root));}catch{return false;}
}

function hasDisallowedPathChars(raw: string): boolean {
  const body = /^[a-zA-Z]:[\\/]/.test(raw) ? raw.slice(2) : raw;
  return raw.startsWith('-') || body.includes(':') || !SAFE_PATH_CHARS_RE.test(raw);
}

export function resolveSafeSandboxWorkDir(
  workspaceDir: string,
  requestedDir: string | undefined,
  fallbackSubdir = 'sandbox/default'
): string {
  const root = path.resolve(workspaceDir);
  const raw = requestedDir?.trim();
  if (raw && hasDisallowedPathChars(raw)) {
    throw new Error(`Sandbox workDir contains disallowed characters: ${raw}`);
  }
  const target = raw
    ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw))
    : path.resolve(root, fallbackSubdir);
  if (hasDisallowedPathChars(target)) {
    throw new Error(`Resolved sandbox workDir contains disallowed characters: ${target}`);
  }
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Sandbox workDir must stay inside a subdirectory of workspace: ${raw ?? fallbackSubdir}`);
  }
  const topSeg = rel.split(/[\\/]/)[0]?.toLowerCase() ?? '';
  if (!topSeg || topSeg === 'memory' || FORBIDDEN_WORKSPACE_ROOTS.has(topSeg) || SENSITIVE_PATH_RE.test(rel)) {
    throw new Error(`Sandbox workDir cannot mount sensitive workspace folder '${topSeg || '/'}'.`);
  }
  return target;
}

export function resolveSafeWorkerCwd(
  workspaceDir: string,
  requestedCwd: string | undefined,
  extraAllowedRoots: readonly string[] = [],
  canonicalizePath?: (target: string) => string
): string {
  const root = path.resolve(workspaceDir);
  const raw = requestedCwd?.trim();
  if (!raw) return root;
  if (raw.startsWith('~') || hasDisallowedPathChars(raw)) {
    throw new Error(`Worker cwd contains disallowed characters: ${raw}`);
  }
  if (process.platform === 'win32' && raw.startsWith('/') && !/^[a-zA-Z]:/.test(raw)) {
    throw new Error(`Worker cwd must stay inside workspace: ${raw}`);
  }
  const target = isExternalAbsoluteOrHomePath(raw) ? path.resolve(raw) : path.resolve(root, raw);
  const actual = canonicalizePath?.(target) ?? target;
  for (const allowed of [root, ...extraAllowedRoots]) {
    const actualRoot = canonicalizePath?.(allowed) ?? allowed;
    const isWs = samePath(allowed, root);
    if (isInsideRoot(target, allowed, isWs) && isInsideRoot(actual, actualRoot, isWs)) return actual;
  }
  throw new Error(`Worker cwd must stay inside workspace or allowed worktree: ${raw}`);
}

export function isReadOnlyBrowserExec(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 1000 || /[\r\n;|&$`<>]/.test(trimmed)) return false;
  const sp = trimmed.search(/\s/);
  const verb = (sp === -1 ? trimmed : trimmed.slice(0, sp)).toLowerCase();
  const rest = sp === -1 ? '' : trimmed.slice(sp + 1).trim();
  if (verb === 'open') {
    const clean = (rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))
      ? rest.slice(1, -1).trim() : rest;
    if (!clean || /\s/.test(clean) || targetsLocalControl(clean)) return false;
    try { const u = new URL(clean); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
  }
  if (verb === 'state' || verb === 'tabs' || verb === 'back') return !rest || /^--[a-z-]+$/.test(rest);
  if (verb === 'scroll') return /^(?:up|down)(?:\s+\d{1,5})?$/i.test(rest);
  if (verb === 'wait') return /^\d{1,4}$/.test(rest);
  if (verb === 'switch') return /^\d{1,3}$/.test(rest);
  if (verb === 'get') return /^(?:title|url|html|text)(?:\s+\d{1,4})?$/i.test(rest);
  if (verb === 'screenshot') return !rest;
  return false;
}

const NETWORK_INPUT_KEY_RE = /^(?:url|uri|href|endpoint)$/i;

export function targetsLocalControlInput(
  rawInput: unknown,
  targetPaths: readonly string[],
  opts: { pureFileEdit?: boolean; omitTextKey?: 'text' | 'value' } = {}
): boolean {
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const raw = rawInput as Record<string, unknown>;
    if (opts.pureFileEdit && targetPaths.length > 0 && !Object.keys(raw).some((k) => NETWORK_INPUT_KEY_RE.test(k))) {
      return targetsLocalControl(targetPaths.join(' '));
    }
    if (opts.omitTextKey && Object.hasOwn(raw, opts.omitTextKey)) {
      const rest = Object.fromEntries(Object.entries(raw).filter(([k]) => k !== opts.omitTextKey));
      return targetsLocalControl(JSON.stringify(rest));
    }
  }
  return targetsLocalControl(JSON.stringify(rawInput ?? ''));
}
