import { targetsLocalControl } from '../kernel/local-control.js';
import { RULES, INTERNAL_TOOLS, type ApprovalPolicy, type Rule, type RuleMatch, type PermissionFacts, type InternalToolName } from '../contracts/permissions.js';
import { evaluateRegisteredMonitor, isTempWorkerDeniedTool, matchPermissions } from './permission-match.js';
import { operationTarget, platformId, reserveRule, type ActionLookup } from './permission-target.js';
import type { PermissionRequest } from '../contracts/types.js';
import { projectSlug } from '../kernel/project-slug.js';
import { isNativeShell, classifyDangerousShellCommand, classifyHostShellBoundary } from './shell-danger-rules.js';
import {
  isExternalAbsoluteOrHomePath, isPathAllowedWithinRoots, isReadOnlyBrowserExec, managesWorkstreams, WATCHDOG_PATH_RE, SENSITIVE_PATH_RE,
} from './permission-paths.js';

export const DEFAULT_CHAT_INTERNAL_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(INTERNAL_TOOLS).filter(([, tool]) => tool.lane === 'both').map(([name]) => name)
);
const MUTATING_KINDS = new Set(['execute', 'edit', 'delete', 'move']);
const VALID_TOOL_ID_RE = /^[a-zA-Z0-9._:/-]+$/;
const DISCOVERY_READONLY_BROWSER_TOOLS = new Set([
  'browser_navigate', 'browser_go_back', 'browser_scroll', 'browser_extract',
  'browser_get_state', 'browser_screenshot', 'browser_snapshot', 'browser_tabs', 'browser_wait',
]);
const isDiscoveryReadOnlyBrowser = (tool: string, command?: string) =>
  DISCOVERY_READONLY_BROWSER_TOOLS.has(tool)
  || tool.startsWith('browser_read')
  || (tool === 'browser_exec' && typeof command === 'string' && isReadOnlyBrowserExec(command));
const PATH_INPUT_KEY_SET = new Set([
  'path', 'file_path', 'filepath', 'target', 'targetfile', 'targetpath',
  'destination', 'absolutepath', 'workdir', 'cwd', 'dir', 'directory', 'searchpath',
  'paths', 'files', 'source', 'src', 'dest', 'old_path', 'new_path', 'oldpath', 'newpath',
]);

function parseToolIdentifier(rawToolName: string): { server: string | null; tool: string } | null {
  const trimmed = rawToolName.trim();
  if (!trimmed || !VALID_TOOL_ID_RE.test(trimmed)) return null;
  const mcpMatch = /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (mcpMatch) return { server: mcpMatch[1].toLowerCase(), tool: mcpMatch[2].toLowerCase() };
  const sepMatch = /^([a-zA-Z0-9._-]+)(?:__|:|\/)([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (sepMatch) return { server: sepMatch[1].toLowerCase(), tool: sepMatch[2].toLowerCase() };
  return { server: null, tool: trimmed.toLowerCase() };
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
  const tool = internalToolName(req.toolName);
  if (tool) return INTERNAL_TOOLS[tool].lane === 'both' && allowedChatTools.has(tool);
  if (reservedTool(req.toolName)) return false;
  if (targetsLocalControl(JSON.stringify(req.rawInput ?? ''))) return false;
  if (isExactExternalMcpTool(req, allowedChatMcpServers)) return !isSensitivePathAccess(req);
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

export function internalToolName(raw: string): InternalToolName | undefined {
  const id = parseToolIdentifier(raw);
  if (!id || (id.server && id.server !== 'kith-core') || !Object.hasOwn(INTERNAL_TOOLS, id.tool)) return;
  return id.tool as InternalToolName;
}

function reservedTool(name: string): boolean {
  const id = parseToolIdentifier(name);
  return id?.server === 'kith-core' || !!id?.tool.startsWith('kith_');
}

export interface PermissionContext {
  scopeId?: string;
  policy?: ApprovalPolicy;
  allowedWriteRoots?: readonly string[];
  workspaceDir?: string;
  cwd?: string;
  canonicalizePath?: (target: string) => string;
  fullWorkstream?: boolean;
  limited?: boolean;
  readOnly?: boolean;
  denyPlatformWrites?: boolean;
  ephemeralWorker?: boolean;
  monitorProbe?: boolean;
  monitorPlatform?: string;
  lookup?: ActionLookup;
}

export interface PermissionVerdict extends RuleMatch {
  reason: string | null;
  detail: string;
  effect: boolean;
  facts: PermissionFacts;
  tool?: InternalToolName;
}

export function decideTaskPermission(req: PermissionRequest, ctx: PermissionContext = {}): PermissionVerdict {
  const tool = internalToolName(req.toolName);
  const target = operationTarget(ctx.scopeId ?? 'main', tool, req, ctx.lookup);
  if (tool === 'kith_sandbox_exec' && ctx.monitorProbe && ctx.monitorPlatform && !target.platform) {
    target.platform = platformId(ctx.monitorPlatform);
  }
  function evaluate(items: { rule: Rule; reason: string }[], effect: boolean, name?: InternalToolName): PermissionVerdict {
    const facts = { ...target, rules: [...new Set(items.map(row => row.rule))],
      full: ctx.fullWorkstream, limited: ctx.limited, readOnly: ctx.readOnly, denyPlatformWrites: ctx.denyPlatformWrites, ephemeralWorker: ctx.ephemeralWorker };
    const match = matchPermissions(facts, ctx.policy);
    const detail = items.find(item => item.rule === match.rule)!.reason;
    return { ...match, facts, effect, detail, reason: match.decision === 'allow' ? null : detail, tool: name };
  }
  function decide(rule: Rule, reason: string, name?: InternalToolName) {
    const effect = name ? INTERNAL_TOOLS[name].access !== 'read' : !['read', 'shellRead', 'budget'].includes(rule);
    return evaluate([{ rule, reason }], effect, name);
  }
  if (tool) {
    const entry = INTERNAL_TOOLS[tool];
    const raw = req.rawInput as Record<string, unknown> | undefined;
    let category: Rule = 'category' in entry ? entry.category : entry.access;
    if (ctx.ephemeralWorker && isTempWorkerDeniedTool(tool)) {
      return decide('protected', '外包临时工禁止调用账号/通知/监控/记忆/转包工具', tool);
    }
    if (tool === 'kith_notify_user' && (ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.denyPlatformWrites)) {
      return decide('protected', '只读或探索任务禁止调用通用系统广播通知', tool);
    }
    if ((tool === 'kith_monitor_plan_save' || tool === 'kith_subscription_save') && (ctx.scopeId === 'ws:discovery' || ctx.readOnly)) {
      return decide('protected', '只读或探索任务禁止修改监控计划或事件订阅', tool);
    }
    if (tool === 'kith_action_reserve') {
      category = reserveRule(raw?.actionType);
      if (target.platform === 'email') category = 'mail';
    }
    if (tool === 'kith_action_reconcile') {
      if (ctx.lookup && !target.platform) return decide('protected', '回执不存在或不属于当前工位');
      if (raw?.status === 'failed_safe') category = 'unlock';
    }
    if (tool === 'kith_memory_save') {
      if (raw?.target === 'project') {
        const rawName = typeof raw.projectName === 'string' && raw.projectName.trim()
          ? raw.projectName
          : (ctx.scopeId?.startsWith('ws:') ? ctx.scopeId.slice(3) : '');
        let slug: string;
        try { slug = projectSlug(rawName); }
        catch { return decide('protected', '缺少有效的目标工位'); }
        category = 'progress';
        if (ctx.scopeId !== 'ws:' + slug) return decide('protected', '只能更新当前工位进展');
      }
    }
    if (entry.access === 'guarded' && 'reason' in entry) {
      if (tool === 'kith_sandbox_exec' && isSensitivePathAccess(req)) return decide('protected', '访问敏感凭据/系统认证文件');
      if (tool === 'kith_sandbox_exec' && ctx.monitorProbe) {
        const regMatch = evaluateRegisteredMonitor(req, ctx.policy, ctx.scopeId, ctx.monitorPlatform);
        if (regMatch === 'verified') {
          const sbxCheck = evaluate([{ rule: 'sandbox', reason: '沙箱策略已禁止执行' }], true, tool);
          if (sbxCheck.decision === 'deny') return sbxCheck;
          return evaluate([{ rule: 'publicRead', reason: '已登记只读巡检脚本' }], false, tool);
        }
        if (regMatch === 'mismatch') {
          const sbxCheck = evaluate([{ rule: 'sandbox', reason: '已登记巡检脚本内容或运行维度不匹配，需重新确认' }], true, tool);
          if (sbxCheck.decision === 'deny') return sbxCheck;
          return { ...sbxCheck, decision: 'ask', source: '已登记脚本校验不匹配', reason: '已登记巡检脚本内容或运行维度不匹配，需重新确认' };
        }
      }
      const network = tool === 'kith_sandbox_exec' && raw?.allowNetwork;
      return decide(category, entry.reason + (network ? '（启用网络）' : ''), tool);
    }
    if (req.kind && MUTATING_KINDS.has(req.kind)) return decide('protected', '工具操作类型不匹配');
    return decide(category, category === 'read' || category === 'action' ? '内置工具' : RULES[category].label, tool);
  }
  if (targetsLocalControl(JSON.stringify(req.rawInput ?? ''))) return decide('protected', '禁止直接访问本机管理端或浏览器调试端');
  if (reservedTool(req.toolName)) return decide('protected', '未注册的内部工具或错误的工具来源');
  const { workspaceDir, canonicalizePath } = ctx;
  const roots = ctx.allowedWriteRoots ?? (workspaceDir ? [workspaceDir] : []);
  const base = ctx.cwd ?? roots[0];
  const managed = (target: string) => !!workspaceDir && !!base &&
    managesWorkstreams(target, base, workspaceDir, canonicalizePath);
  const fileChange = req.kind === 'edit' || req.kind === 'move' || req.kind === 'delete';
  const projectOnly = () => decide('protected', '工位档案禁止直接写文件，请改用 kith_memory_save(target="project") 更新正文');
  if (fileChange && extractTargetPathList(req).some(managed)) return projectOnly();
  if (req.toolName === 'task_budget') return decide('budget', '追加工具调用额度');
  if (req.kind !== 'delete' && !/\s/.test(req.toolName) &&
      /^(?:.*[_-])?(?:publish|delete|remove|drop|destroy|purge|wipe|send_email|send_message|post_tweet|submit_payment|checkout|transfer)(?:[_-].*)?$/i.test(req.toolName)) {
    return decide('restricted', '高风险外部/删除工具');
  }
  const native = isNativeShell(req.toolName);
  const command = extractCommandText(req);
  const inline = !!req.toolName && (req.rawInput as Record<string, unknown> | undefined)?.CommandLine === req.toolName;
  const hasCommand = native || inline || req.kind === 'execute' || command !== req.toolName;
  if (!hasCommand && (req.kind === 'read' || req.kind === 'search')) {
    return isSensitivePathAccess(req) ? decide('protected', '访问敏感凭据/系统认证文件') : decide('read', '');
  }
  const allowedPath = (target: string) => base
    ? isPathAllowedWithinRoots(target, base, roots, workspaceDir, canonicalizePath)
    : !isExternalAbsoluteOrHomePath(target) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(target);
  if (fileChange) {
    const paths = extractTargetPathList(req);
    const targets = paths.join(' ') + ' ' + req.title;
    if (WATCHDOG_PATH_RE.test(targets) || SENSITIVE_PATH_RE.test(targets)) return decide('protected', '修改受保护文件');
    if (!paths.length || !paths.every(allowedPath)) return decide('outside', '修改工作区外或受保护目录文件');
    if (req.kind === 'delete') return decide('deleteFile', '删除文件/资源操作');
  }
  const danger = classifyDangerousShellCommand(command);
  if (danger && (danger.rule === 'protected' || !hasCommand)) return decide(danger.rule, danger.reason);
  if (hasCommand) {
    // A command-shaped argument does not make a third-party MCP a host shell.
    const parsed = parseToolIdentifier(req.toolName);
    if (parsed?.server) {
      const managedBrowser = (parsed.server === 'browser-use' || parsed.server === 'playwright') && parsed.tool.startsWith('browser_');
      if (managedBrowser) {
        if (isSensitivePathAccess(req)) return decide('protected', '访问敏感凭据/系统认证文件');
        if ((ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.denyPlatformWrites) && !isDiscoveryReadOnlyBrowser(parsed.tool, command)) {
          return decide('protected', '仅预览或只读任务禁止页面写入操作');
        }
        if (danger) return decide(danger.rule, danger.reason);
        return decide('action', '');
      }
      return decide('externalTool', '外部工具要求执行命令');
    }
    const shellRequest = inline || command !== req.toolName && (native || req.kind === 'execute');
    let touchesProject = false;
    const operations = classifyHostShellBoundary(command, target => {
      touchesProject ||= managed(target);
      return allowedPath(target);
    }, ctx.fullWorkstream);
    if (touchesProject) return projectOnly();
    if (fileChange) operations.push({ rule: 'workspaceWrite', reason: '工作区内文件变更' });
    const checks = operations.filter(row => !danger || row.rule !== 'unverifiedShell')
      .map(({ rule, reason }): { rule: Rule; reason: string } =>
        rule === 'unverifiedShell' && !shellRequest
          ? { rule: 'externalTool', reason: '未验证的执行请求' } : { rule, reason });
    if (danger) checks.unshift(danger);
    return evaluate(checks, checks.some(check => check.rule !== 'shellRead'));
  }
  const tailParsed = parseToolIdentifier(req.toolName);
  if ((ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.denyPlatformWrites) && tailParsed?.tool.startsWith('browser_') && !isDiscoveryReadOnlyBrowser(tailParsed.tool, command)) {
    return decide('protected', '仅预览或只读任务禁止页面写入操作');
  }
  return fileChange ? decide('workspaceWrite', '工作区内文件变更') : decide('action', '');
}
