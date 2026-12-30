import type { ActionIntent } from '../../contracts/action-intent.js';
import { resolveActionIntent } from './action-intent-resolver.js';
import { workerAuthorityDenial } from './worker-authority.js';
import { isSandboxRuntimeProfile } from '../../contracts/sandbox-settings.js';
import { targetsLocalControl } from '../../kernel/local-control.js';
import { RULES, INTERNAL_TOOLS, type ApprovalNotice, type Rule, type RuleMatch, type PermissionFacts, type InternalToolName } from '../../contracts/permissions.js';
import {
  getInternalToolDenyReason, isDiscoveryReadOnlyBrowser, isTrustedMcpTool,
  MANAGED_BROWSER_SERVERS, matchPermissions, MUTATING_KINDS, parseToolIdentifier,
} from './permission-match.js';
import { operationTarget, platformId, reserveRule, type ActionLookup } from './permission-target.js';
import type { PermissionRequest } from '../../contracts/types.js';
import { isNativeShell, classifyDangerousShellCommand, classifyHostShellBoundary } from './shell-danger-rules.js';
import {
  isExternalAbsoluteOrHomePath, isPathAllowedWithinRoots, managesControlData,
  targetsLocalControlInput, targetsManagedMemory, WATCHDOG_PATH_RE, SENSITIVE_PATH_RE,
} from './permission-paths.js';

export const DEFAULT_CHAT_INTERNAL_TOOLS: ReadonlySet<string> = new Set(
  Object.entries(INTERNAL_TOOLS).filter(([, tool]) => tool.lane !== 'task').map(([name]) => name)
);
const NATIVE_FILE_EDIT_TOOL_RE = /^(?:write|edit|multiedit|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file|patch_file|apply_patch|move_file|delete_file|remove_file)$/i;
const NATIVE_FILE_READ_TOOL_RE = /^(?:read|grep|read_file|view_file|read_files|list_dir|list_directory|search_files|grep_search|find_by_name|glob|file_search|search_code|view_file_outline)$/i;
const HIGH_RISK_TOOL_RE = /^(?:.*[_-])?(?:publish|delete|remove|drop|destroy|purge|wipe|send_email|send_message|post_tweet|submit_payment|checkout|transfer)(?:[_-].*)?$/i;
const PATH_INPUT_KEY_SET = new Set([
  'path', 'file_path', 'filepath', 'target', 'targetfile', 'targetpath',
  'destination', 'absolutepath', 'workdir', 'cwd', 'dir', 'directory', 'searchpath',
  'paths', 'files', 'source', 'src', 'dest', 'old_path', 'new_path', 'oldpath', 'newpath',
]);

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
    if (key === 'Target' && NATIVE_FILE_EDIT_TOOL_RE.test(req.toolName) && (req.kind === 'edit' || !req.kind || req.kind === 'other') &&
        typeof raw.Path === 'string' && raw.Path.trim() && typeof raw.Replacement === 'string') continue;
    if (PATH_INPUT_KEY_SET.has(key.toLowerCase())) {
      if (typeof val === 'string' && val.trim()) out.push(val.trim());
      else if (Array.isArray(val)) out.push(...val.filter((s): s is string => typeof s === 'string' && !!s.trim()).map((s) => s.trim()));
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
  _allowedChatMcpServers: ReadonlySet<string> = new Set(),
  allowedReadRoots?: readonly string[],
  workspaceDir?: string, canonicalizePath?: (target: string) => string, trustedMemoryTools: ReadonlySet<string> = new Set()
): boolean {
  if (isNativeShell(req.toolName) || (req.kind && MUTATING_KINDS.has(req.kind))) return false;
  const tool = internalToolName(req.toolName);
  if (tool) {
    if (tool === 'kith_memory_save' && (req.rawInput as {target?:unknown}|undefined)?.target !== 'project') return false;
    return INTERNAL_TOOLS[tool].lane !== 'task' && allowedChatTools.has(tool);
  }
  if (reservedTool(req.toolName)) return false;
  if (targetsLocalControl(JSON.stringify(req.rawInput ?? ''))) return false;
  if (isTrustedMcpTool(req, trustedMemoryTools)) return !isSensitivePathAccess(req);
  const parsed = parseToolIdentifier(req.toolName);
  if (!parsed?.server && NATIVE_FILE_READ_TOOL_RE.test(req.toolName) && extractCommandText(req) === req.toolName && (req.kind === 'read' || req.kind === 'search' || req.kind === 'other')) {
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
  planWorker?: boolean;
  notices?: readonly ApprovalNotice[];
  trustedBrowserServers?: ReadonlySet<string>;
  trustedMemoryTools?: ReadonlySet<string>;
  allowedWriteRoots?: readonly string[];
  allowedReadRoots?: readonly string[];
  workspaceDir?: string;
  cwd?: string;
  canonicalizePath?: (target: string) => string;
  fullWorkstream?: boolean;
  limited?: boolean;
  readOnly?: boolean;
  previewOnly?: boolean;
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
  intent: ActionIntent;
  facts: PermissionFacts;
  mailReview?: import('../../contracts/mail-mandates.js').MailDecision['review'];
  csdnReview?: import('../../contracts/csdn-mandates.js').CsdnDecision['review'];
  tool?: InternalToolName;
}

export function decideTaskPermission(req: PermissionRequest, ctx: PermissionContext = {}): PermissionVerdict {
  const tool = internalToolName(req.toolName);
  const target = operationTarget(ctx.scopeId ?? 'main', tool, req, ctx.lookup);
  if (tool === 'kith_sandbox_exec' && ctx.monitorProbe && ctx.monitorPlatform && !target.platform) {
    target.platform = platformId(ctx.monitorPlatform);
  }
  function evaluate(items: { rule: Rule; reason: string }[], name?: InternalToolName, flags?: { trustedReadBrowser?: boolean; trustedMemoryMcp?: boolean }): PermissionVerdict {
    const rules = [...new Set(items.map(row => row.rule))];
    const facts = { ...target, rules, full: ctx.fullWorkstream, limited: ctx.limited, readOnly: ctx.readOnly, denyPlatformWrites: ctx.denyPlatformWrites, ephemeralWorker: ctx.ephemeralWorker };
    const match = matchPermissions(facts, ctx.notices);
    const detail = items.find(item => item.rule === match.rule)!.reason;
    const intent = resolveActionIntent({ req, tool: name, rules, scopeId: target.scopeId, platform: target.platform, account: target.account, ...flags });
    const effect = intent.sideEffect !== 'none';
    return { ...match, facts, intent, effect, detail, reason: match.decision === 'allow' ? null : detail, tool: name };
  }
  function decide(rule: Rule, reason: string, name?: InternalToolName, flags?: { trustedReadBrowser?: boolean; trustedMemoryMcp?: boolean }) {
    return evaluate([{ rule, reason }], name, flags);
  }
  if (tool) {
    const entry = INTERNAL_TOOLS[tool];
    const raw = req.rawInput as Record<string, unknown> | undefined;
    let category: Rule = 'category' in entry ? entry.category : entry.access;
    const deniedReason = workerAuthorityDenial(tool, req.rawInput, Boolean(ctx.planWorker)) ?? getInternalToolDenyReason(tool, ctx);
    if (deniedReason) return decide('protected', deniedReason, tool);
    if (tool === 'kith_action_reserve') {
      category = reserveRule(raw?.actionType);
      if (target.platform === 'email') return decide('protected', '邮件占位由受控发信适配器管理', tool);
    }
    if (tool === 'kith_csdn_publish') {
      category = raw?.operation === 'csdn.draft' ? 'draft' : 'publish';
    }
    if (tool === 'kith_action_reconcile') {
      if (ctx.lookup && !target.platform) return decide('protected', '回执不存在或不属于当前工位');
      if (raw?.status === 'failed_safe') category = 'unlock';
    }
    if (entry.access === 'guarded' && 'reason' in entry) {
      if ((tool === 'kith_sandbox_provision' && raw?.profile !== undefined && !isSandboxRuntimeProfile(raw.profile)) || (tool === 'kith_sandbox_exec' && raw?.runtime !== undefined && !isSandboxRuntimeProfile(raw.runtime))) return decide('protected', '非法的沙箱运行时配方', tool);
      if (tool === 'kith_sandbox_exec' && isSensitivePathAccess(req)) return decide('protected', '访问敏感凭据/系统认证文件');
      if (tool === 'kith_sandbox_exec' && ctx.monitorProbe) return evaluate(
        [{ rule: 'sandbox', reason: '巡检脚本需要核对本次执行' }, { rule: 'publicRead', reason: '巡检目标的读取限制' }], tool);
      if (tool === 'kith_sandbox_exec' && ctx.ephemeralWorker && raw?.allowNetwork === true) {
        return decide('protected', '外包临时工禁止启用沙箱网络访问', tool);
      }
      const network = tool === 'kith_sandbox_exec' && raw?.allowNetwork;
      return decide(category, entry.reason + (network ? '（启用网络）' : ''), tool);
    }
    if (req.kind && MUTATING_KINDS.has(req.kind)) return decide('protected', '工具操作类型不匹配');
    return decide(category, category === 'read' || category === 'action' ? '内置工具' : RULES[category].label, tool);
  }
  const parsed = parseToolIdentifier(req.toolName);
  const fileChange = req.kind === 'edit' || req.kind === 'move' || req.kind === 'delete'
    || (!parsed?.server && NATIVE_FILE_EDIT_TOOL_RE.test(req.toolName));
  const native = isNativeShell(req.toolName);
  const command = extractCommandText(req);
  const inline = !!req.toolName && (req.rawInput as Record<string, unknown> | undefined)?.CommandLine === req.toolName;
  const hasCommand = native || inline || req.kind === 'execute' || command !== req.toolName;
  const paths = fileChange ? extractTargetPathList(req) : [];
  const browserTextTool = !hasCommand && !!parsed && (!parsed.server || MANAGED_BROWSER_SERVERS.has(parsed.server));
  const omitTextKey = browserTextTool
    ? (parsed.tool === 'browser_type' || parsed.tool === 'browser_input' ? 'text' : parsed.tool === 'browser_fill' ? 'value' : undefined)
    : undefined;
  if (targetsLocalControlInput(req.rawInput, paths, { pureFileEdit: fileChange && !hasCommand && !parsed?.server, omitTextKey })) {
    return decide('protected', '禁止直接访问本机管理端或浏览器调试端');
  }
  if (reservedTool(req.toolName)) return decide('protected', '未注册的内部工具或错误的工具来源');
  const { workspaceDir, canonicalizePath } = ctx;
  const roots = ctx.allowedWriteRoots ?? (workspaceDir ? [workspaceDir] : []);
  const base = ctx.cwd ?? roots[0];
  const managed = (target: string) => !!workspaceDir && !!base &&
    managesControlData(target, base, workspaceDir, canonicalizePath);
  const projectOnly = () => decide('protected', '工位档案及运行配置由协调层维护，执行任务禁止直接写控制文件');
  if (fileChange && paths.some(managed)) return projectOnly();
  if (ctx.scopeId && workspaceDir && base && !parsed?.server) {
    const privatePath=(p:string,scan=false)=>targetsManagedMemory(p,base,workspaceDir,canonicalizePath,scan);
    const rawPaths=extractTargetPathList(req);
    const readTree=/grep|search|glob|find/i.test(req.toolName) && NATIVE_FILE_READ_TOOL_RE.test(req.toolName);
    const directShellPaths=(hasCommand?command.match(/"[^"]*"|'[^']*'|[^\s"']+/g)??[]:[]).map(p=>p.replace(/^['"]|['"]$/g,''));
    if (rawPaths.some(p=>privatePath(p,readTree)) || (readTree&&!rawPaths.length&&privatePath(base,true)) || directShellPaths.some(p=>privatePath(p))) {
      return decide('protected','任务必须通过受控本目标记忆工具，禁止直接访问宿主记忆目录');
    }
  }
  if (req.toolName === 'desktop_mcp_mount') {
    if (ctx.readOnly || ctx.denyPlatformWrites || ctx.limited || ctx.ephemeralWorker || ctx.scopeId === 'ws:discovery') return decide('protected', '受限任务禁止控制桌面');
    return evaluate([{ rule: 'desktopControl', reason: '桌面控制需要确认' }, { rule: 'externalTool', reason: '外部工具执行限制' }]);
  }
  if (req.toolName === 'site_credential_mount') {
    if (ctx.readOnly || ctx.denyPlatformWrites || ctx.limited || ctx.ephemeralWorker || ctx.scopeId === 'ws:discovery') return decide('protected', '受限任务禁止注入托管站点凭据');
    return evaluate([{ rule: 'siteCredential', reason: '为本次任务按最小权限注入托管站点凭据' }]);
  }
  if (req.toolName === 'task_budget') return decide('budget', '追加工具调用额度');
  const browser = !!parsed?.tool.startsWith('browser_');
  if (parsed?.server || browser) {
    if (isSensitivePathAccess(req)) return decide('protected', '访问敏感凭据/系统认证文件');
    if (parsed?.server && isTrustedMcpTool(req, ctx.trustedMemoryTools ?? new Set())) {
      if (ctx.ephemeralWorker || ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.previewOnly) return decide('protected', '受限任务禁止访问长期记忆代理');
      return decide(parsed.tool === 'memory_record_event' ? 'memory' : 'read', '已签发的记忆访问租约', undefined, { trustedMemoryMcp: true });
    }
    const trustedRead = browser && !!parsed?.server && ctx.trustedBrowserServers?.has(parsed.server)
      && isDiscoveryReadOnlyBrowser(parsed.tool, command, req.rawInput);
    if (trustedRead) return decide('publicRead', '受控浏览器读取', undefined, { trustedReadBrowser: true });
    if (ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.denyPlatformWrites || ctx.ephemeralWorker) {
      return decide('protected', '仅预览或只读/外包任务禁止执行未经验证的外部动作');
    }
    return decide(HIGH_RISK_TOOL_RE.test(req.toolName) ? 'restricted' : 'externalTool', '核对本次外部工具的完整操作参数');
  }
  if (req.kind !== 'delete' && !/\s/.test(req.toolName) &&
      HIGH_RISK_TOOL_RE.test(req.toolName)
      && !NATIVE_FILE_EDIT_TOOL_RE.test(req.toolName)) {
    return decide('restricted', '高风险外部/删除工具');
  }
  if (!hasCommand && NATIVE_FILE_READ_TOOL_RE.test(req.toolName) && ['read','search','other'].includes(req.kind ?? 'other')) {
    if (isSensitivePathAccess(req)) return decide('protected', '访问敏感凭据/系统认证文件');
    if (ctx.ephemeralWorker) {
      const readRoots = ctx.allowedReadRoots ?? roots;
      const readPaths = extractTargetPathList(req);
      const ok = Boolean(base && readRoots.length) && (readPaths.length > 0
        ? readPaths.every((p) => isPathAllowedWithinRoots(p, base, readRoots, workspaceDir, canonicalizePath))
        : isPathAllowedWithinRoots(base!, base!, readRoots, workspaceDir, canonicalizePath));
      if (!ok) return decide('protected', '外包临时工禁止读取授权目录之外的文件');
    }
    return decide('read', '');
  }
  const allowedPath = (target: string) => base
    ? isPathAllowedWithinRoots(target, base, roots, workspaceDir, canonicalizePath)
    : !isExternalAbsoluteOrHomePath(target) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(target);
  if (fileChange) {
    const targets = paths.join(' ') + ' ' + req.title;
    if (WATCHDOG_PATH_RE.test(targets) || SENSITIVE_PATH_RE.test(targets)) return decide('protected', '修改受保护文件');
    if (!paths.length || !paths.every(allowedPath)) return decide('outside', '修改工作区外或受保护目录文件');
    if (req.kind === 'delete' || /^(?:delete|remove)_file$/i.test(req.toolName)) return evaluate([{ rule: 'workspaceWrite', reason: '工作区文件操作' }, { rule: 'deleteFile', reason: '删除文件/资源操作' }]);
  }
  const danger = classifyDangerousShellCommand(command);
  if (danger && (danger.rule === 'protected' || !hasCommand)) return decide(danger.rule, danger.reason);
  if (hasCommand) {
    if (!native && !inline) {
      if (ctx.readOnly || ctx.denyPlatformWrites || ctx.ephemeralWorker || ctx.scopeId === 'ws:discovery') return decide('protected','未经验证的工具不能在受限任务中执行');
      return decide('externalTool', '未知工具的命令形参数不能证明实际执行内容');
    }
    let touchesProject = false;
    const operations = classifyHostShellBoundary(command, target => {
      touchesProject ||= managed(target);
      return allowedPath(target);
    }, ctx.fullWorkstream);
    if (touchesProject) return projectOnly();
    if (fileChange) operations.push({ rule: 'workspaceWrite', reason: '工作区内文件变更' });
    const checks = operations.filter(row => !danger || row.rule !== 'unverifiedShell');
    if (danger) checks.unshift(danger);
    return evaluate(checks);
  }
  if (fileChange && NATIVE_FILE_EDIT_TOOL_RE.test(req.toolName)) return decide('workspaceWrite', '工作区内文件变更');
  if (isSensitivePathAccess(req)) return decide('protected', '访问敏感凭据/系统认证文件');
  if (ctx.readOnly || ctx.denyPlatformWrites || ctx.ephemeralWorker || ctx.scopeId === 'ws:discovery') return decide('protected', '未经验证的工具不能在受限任务中执行');
  return decide('externalTool', '未知工具，不能将模型声明的操作类型当作权限证据');
}
