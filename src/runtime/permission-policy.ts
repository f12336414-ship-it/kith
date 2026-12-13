import path from 'node:path';
import type { PermissionRequest } from '../contracts/types.js';
import { isNativeShell, SENSITIVE_PATH_RE, classifyDangerousShellCommand, classifyHostShellBoundary } from './shell-danger-rules.js';
export const DEFAULT_CHAT_INTERNAL_TOOLS: ReadonlySet<string> = new Set([
  'kith_memory_search', 'kith_memory_save', 'kith_dispatch_task', 'kith_inspect_task', 'kith_cancel_task',
  'kith_read_skill', 'kith_save_skill', 'kith_schedule_wakeup', 'kith_request_login',
  'kith_email_accounts', 'kith_email_list', 'kith_email_read', 'kith_context_search', 'kith_context_expand',
  'kith_action_list',
]);
export const DEFAULT_TASK_AUTO_APPROVE_TOOLS: ReadonlySet<string> = new Set([
  ...DEFAULT_CHAT_INTERNAL_TOOLS, 'kith_task_environment', 'kith_hf_files', 'kith_drive_connect',
  'kith_action_reserve', 'kith_action_finish', 'kith_platform_step', 'kith_read_public_page',
]);
const MUTATING_KINDS = new Set(['execute', 'edit', 'delete', 'move']);
const FORBIDDEN_WORKSPACE_ROOTS = new Set([
  'config',
  'auth-profiles',
  '.git',
  'archive',
  'channels',
  'secrets.env',
  'kith.db',
  'kith.db-wal',
  'kith.db-shm',
]);
const WATCHDOG_PATH_RE = /(?:^|[\\/])src[\\/]watchdog(?:[\\/]|$)/i;
const VALID_TOOL_ID_RE = /^[a-zA-Z0-9._:/-]+$/;
const SAFE_PATH_CHARS_RE = /^[\p{L}\p{N}._:\\/ -]+$/u;
const PATH_INPUT_KEY_SET = new Set([
  'path', 'file_path', 'filepath', 'target', 'targetfile', 'targetpath',
  'destination', 'absolutepath', 'workdir', 'cwd', 'dir', 'directory', 'searchpath',
  'paths', 'files', 'source', 'src', 'dest', 'old_path', 'new_path', 'oldpath', 'newpath',
]);

export function parseToolIdentifier(rawToolName: string): { server: string | null; tool: string } | null {
  const trimmed = rawToolName.trim();
  if (!trimmed || !VALID_TOOL_ID_RE.test(trimmed)) return null;
  const mcpMatch = /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (mcpMatch) return { server: mcpMatch[1].toLowerCase(), tool: mcpMatch[2].toLowerCase() };
  const sepMatch = /^([a-zA-Z0-9._-]+)(?:__|:|\/)([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (sepMatch) return { server: sepMatch[1].toLowerCase(), tool: sepMatch[2].toLowerCase() };
  return { server: null, tool: trimmed.toLowerCase() };
}

function isExactInternalTool(req: PermissionRequest, allowedTools: ReadonlySet<string>): boolean {
  if (req.kind && MUTATING_KINDS.has(req.kind)) return false;
  const parsed = parseToolIdentifier(req.toolName);
  if (!parsed) return false;
  if (parsed.server !== null && parsed.server !== 'kith-core') return false;
  return allowedTools.has(parsed.tool);
}

function isExactExternalMcpTool(req: PermissionRequest, allowedServers: ReadonlySet<string>): boolean {
  if (allowedServers.size === 0) return false;
  if (req.kind && MUTATING_KINDS.has(req.kind)) return false;
  const parsed = parseToolIdentifier(req.toolName);
  if (!parsed) return false;
  if (parsed.server && allowedServers.has(parsed.server)) return true;
  if (!parsed.server && parsed.tool.startsWith('browser_')) {
    return allowedServers.has('browser-use') || allowedServers.has('playwright');
  }
  return false;
}

export function extractCommandText(req: PermissionRequest): string {
  if (typeof req.rawInput === 'string') return req.rawInput;
  if (req.rawInput && typeof req.rawInput === 'object' && !Array.isArray(req.rawInput)) {
    const raw = req.rawInput as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) parts.push(raw[key].trim());
    }
    if (Array.isArray(raw.args)) {
      const argStr = raw.args.filter((a): a is string => typeof a === 'string').join(' ').trim();
      if (argStr) parts.push(argStr);
    }
    if (parts.length > 0) return parts.join(' ');
  }
  return req.toolName || req.title;
}

function extractTargetPathList(req: PermissionRequest): string[] {
  if (!req.rawInput || typeof req.rawInput !== 'object' || Array.isArray(req.rawInput)) return [];
  const raw = req.rawInput as Record<string, unknown>;
  const out: string[] = [];
  for (const [key, val] of Object.entries(raw)) {
    // ACP edit_file uses Target for the old text, not a second destination.
    if (key === 'Target' && req.toolName === 'edit_file' && req.kind === 'edit' &&
        typeof raw.Path === 'string' && raw.Path.trim() && typeof raw.Replacement === 'string') continue;
    if (PATH_INPUT_KEY_SET.has(key.toLowerCase()) && typeof val === 'string' && val.trim()) {
      out.push(val.trim());
    }
  }
  return out;
}

export function extractTargetPaths(req: PermissionRequest): string {
  return extractTargetPathList(req).join(' ');
}

function isExternalAbsoluteOrHomePath(raw: string): boolean {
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

function isPathAllowedWithinRoots(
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
    const forbidTop = Boolean(absWs && absRoot === absWs);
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

function isSensitivePathAccess(req: PermissionRequest): boolean {
  const scope = `${extractTargetPaths(req)} ${extractCommandText(req)} ${req.title}`;
  return SENSITIVE_PATH_RE.test(scope);
}

export function isL0ChatPermissionAllowed(
  req: PermissionRequest,
  allowedChatTools: ReadonlySet<string> = DEFAULT_CHAT_INTERNAL_TOOLS,
  allowedChatMcpServers: ReadonlySet<string> = new Set(),
  allowedReadRoots?: readonly string[],
  workspaceDir?: string, canonicalizePath?: (target: string) => string
): boolean {
  if (isNativeShell(req.toolName) || (req.kind && MUTATING_KINDS.has(req.kind))) return false;
  if (isExactInternalTool(req, allowedChatTools)) return true;
  if (isExactExternalMcpTool(req, allowedChatMcpServers)) return true;
  if (req.kind === 'read' || req.kind === 'search') {
    if (isSensitivePathAccess(req)) return false;
    const paths = extractTargetPathList(req);
    if (allowedReadRoots && allowedReadRoots.length > 0 && paths.length > 0) {
      const baseDir = allowedReadRoots[0];
      return paths.every((p) => isPathAllowedWithinRoots(p, baseDir, allowedReadRoots, workspaceDir, canonicalizePath));
    }
    return true;
  }
  return false;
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
  if (!topSeg || FORBIDDEN_WORKSPACE_ROOTS.has(topSeg) || SENSITIVE_PATH_RE.test(rel)) {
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
    if (isInsideRoot(target, allowed, allowed === root) && isInsideRoot(actual, actualRoot, allowed === root)) return actual;
  }
  throw new Error(`Worker cwd must stay inside workspace or allowed worktree: ${raw}`);
}

export function getManagedTaskTool(toolName: string): string | undefined {
  const parsed = parseToolIdentifier(toolName);
  if (!parsed || (parsed.server && parsed.server !== 'kith-core')) return undefined;
  return ['kith_sandbox_exec', 'kith_send_email', 'kith_register_l2_tool'].includes(parsed.tool) ? parsed.tool : undefined;
}

const READ_ONLY_INTERNAL_TOOLS = new Set([
  'kith_task_environment', 'kith_hf_files', 'kith_memory_search', 'kith_context_search', 'kith_context_expand', 'kith_inspect_task',
  'kith_read_skill', 'kith_email_accounts', 'kith_email_list', 'kith_email_read', 'kith_platform_step', 'kith_read_public_page',
]);

export function permissionMayHaveSideEffects(req: PermissionRequest): boolean {
  if (req.kind === 'read' || req.kind === 'search') return false;
  return !isExactInternalTool(req, READ_ONLY_INTERNAL_TOOLS);
}

export function classifyDangerousPermission(
  req: PermissionRequest,
  allowedInternalTools: ReadonlySet<string> = DEFAULT_TASK_AUTO_APPROVE_TOOLS,
  allowedWriteRoots?: readonly string[],
  workspaceDir?: string,
  cwd?: string,
  canonicalizePath?: (target: string) => string,
  fullWorkstream = false
): string | null {
  const tool = getManagedTaskTool(req.toolName);
  if (tool === 'kith_sandbox_exec') {
    if (isSensitivePathAccess(req)) return '访问敏感凭据/系统认证文件';
    const raw = req.rawInput as Record<string, unknown> | undefined;
    return raw?.allowNetwork ? '沙箱命令执行（启用网络）' : '沙箱命令执行';
  }
  if (tool === 'kith_send_email') return '向外部发送邮件';
  if (tool === 'kith_register_l2_tool') return '沙箱验证并安装工具';
  if (isExactInternalTool(req, allowedInternalTools)) return null;

  const targetPaths = extractTargetPathList(req);
  const targetScope = targetPaths.join(' ') + ' ' + req.title;
  const nativeShell = isNativeShell(req.toolName);
  if (!nativeShell && (req.kind === 'read' || req.kind === 'search')) {
    return isSensitivePathAccess(req) ? '访问敏感凭据/系统认证文件' : null;
  }

  const roots = allowedWriteRoots ?? (workspaceDir ? [workspaceDir] : []);
  const base = cwd ?? roots[0];
  const allowedPath = (target: string) => base
    ? isPathAllowedWithinRoots(target, base, roots, workspaceDir, canonicalizePath)
    : !isExternalAbsoluteOrHomePath(target) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(target);
  if (req.kind === 'edit' || req.kind === 'move' || req.kind === 'delete') {
    if (/(?:^|[\\/])src[\\/]watchdog(?:[\\/]|$)/i.test(targetScope) || SENSITIVE_PATH_RE.test(targetScope)) {
      return '修改受保护文件';
    }
    if (targetPaths.length === 0 || !targetPaths.every(allowedPath)) return '修改工作区外或受保护目录文件';
    if (req.kind === 'delete') return '删除文件/资源操作';
  }

  const command = extractCommandText(req);
  const dangerous = classifyDangerousShellCommand(command);
  if (dangerous) return dangerous;
  if (!/\s/.test(req.toolName) &&
      /^(?:.*[_-])?(?:publish|delete|remove|drop|destroy|purge|wipe|send_email|send_message|post_tweet|submit_payment|checkout|transfer)(?:[_-].*)?$/i.test(req.toolName)) {
    return '高风险外部/删除工具';
  }
  if (nativeShell || req.kind === 'execute' || command !== req.toolName) {
    return classifyHostShellBoundary(command, allowedPath, fullWorkstream);
  }
  return null;
}
