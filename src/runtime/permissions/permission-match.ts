import {
  RULES, PUBLISH_RULES, type ApprovalNotice, type PermissionFacts,
  type PermissionMode, type Rule, type RuleMatch, type RuleTarget,
} from '../../contracts/permissions.js';
import type { PermissionRequest } from '../../contracts/types.js';
import { isReadOnlyBrowserExec } from './permission-paths.js';

export const MANAGED_BROWSER_SERVERS = new Set(['browser-use', 'playwright', 'kith-browser']);

export const MUTATING_KINDS = new Set(['execute', 'edit', 'delete', 'move']);
const VALID_TOOL_ID_RE = /^[a-zA-Z0-9._:/-]+$/;
const DISCOVERY_READONLY_BROWSER_TOOLS = new Set([
  'browser_navigate', 'browser_go_back', 'browser_scroll', 'browser_extract',
  'browser_get_state', 'browser_snapshot', 'browser_wait',
]);

export const isDiscoveryReadOnlyBrowser = (tool: string, command?: string, rawInput?: unknown): boolean => {
  const raw = rawInput && typeof rawInput === 'object' ? rawInput as Record<string,unknown> : {};
  if (tool === 'browser_tabs') return raw.action === undefined || raw.action === 'list' || raw.action === 'select';
  if (tool === 'browser_screenshot') return raw.path === undefined;
  return DISCOVERY_READONLY_BROWSER_TOOLS.has(tool)
    || (tool === 'browser_exec' && typeof command === 'string' && isReadOnlyBrowserExec(command));
};

export function parseToolIdentifier(rawToolName: string): { server: string | null; tool: string } | null {
  const trimmed = rawToolName.trim();
  if (!trimmed || !VALID_TOOL_ID_RE.test(trimmed)) return null;
  const mcpMatch = /^mcp__([a-zA-Z0-9._-]+?)__([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (mcpMatch) return { server: mcpMatch[1].toLowerCase(), tool: mcpMatch[2].toLowerCase() };
  const sepMatch = /^([a-zA-Z0-9._-]+?)(?:__|:|\/)([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (sepMatch) return { server: sepMatch[1].toLowerCase(), tool: sepMatch[2].toLowerCase() };
  return { server: null, tool: trimmed.toLowerCase() };
}

// Only host-established leases can certify external tools, not a model's name/kind.
export function isTrustedMcpTool(req: PermissionRequest, trusted: ReadonlySet<string>): boolean {
  const id = parseToolIdentifier(req.toolName);
  return !!id?.server && trusted.has(id.server + ':' + id.tool);
}

export const isPublish = (key: Rule) => PUBLISH_RULES.includes(key);
const rank = { allow: 0, ask: 1, redirect: 2, deny: 3 };
const system = '系统保护';
const DISCOVERY_DENIED_RULES = new Set<Rule>([
  'publish', 'reply', 'draft', 'mail', 'unlock', 'receipt', 'memory', 'memoryMutate', 'skill',
  'sandbox', 'install', 'deleteFile', 'outside', 'unverifiedShell', 'restricted', 'siteCredential',
]);
const TEMP_WORKER_ALLOWED_RULES = new Set<Rule>([
  'sandbox', 'publicRead', 'workspaceWrite', 'read',
]);
const TEMP_WORKER_ALLOWED_TOOLS = new Set<string>([
  'kith_sandbox_exec', 'kith_read_public_page', 'kith_discovery_fetch', 'kith_hf_files',
]);
export const MEMORY_PROXY_TOOLS: ReadonlySet<string> = new Set([
  'kith_memory_recall', 'kith_memory_timeline', 'kith_memory_source',
  'kith_memory_reflect', 'kith_memory_correct', 'kith_memory_forget',
]);
const RESTRICTED_ORCHESTRATION_TOOLS = new Set<string>([
  'kith_mission_create', 'kith_mission_cancel', 'kith_summon_temp_worker', 'kith_workstream_create', 'kith_promote_temp_role',
]);
export const isTempWorkerAllowedTool = (tool: string): boolean => TEMP_WORKER_ALLOWED_TOOLS.has(tool);
export const isMemoryProxyToolDenied = (
  tool: string,
  ctx: { scopeId?: string; ephemeralWorker?: boolean; readOnly?: boolean; previewOnly?: boolean },
): boolean => MEMORY_PROXY_TOOLS.has(tool)
  && Boolean(ctx.ephemeralWorker || ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.previewOnly);
export const isRestrictedOrchestrationTool = (
  tool: string,
  ctx: { scopeId?: string; readOnly?: boolean; denyPlatformWrites?: boolean },
): boolean => RESTRICTED_ORCHESTRATION_TOOLS.has(tool)
  && Boolean(ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.denyPlatformWrites);
export function getInternalToolDenyReason(
  tool: string,
  ctx: { scopeId?: string; ephemeralWorker?: boolean; readOnly?: boolean; previewOnly?: boolean; denyPlatformWrites?: boolean },
): string | null {
  if (ctx.ephemeralWorker && !isTempWorkerAllowedTool(tool)) {
    return '外包临时工仅允许调用隔离沙箱与公开读取工具';
  }
  if (isMemoryProxyToolDenied(tool, ctx)) {
    return '受限、探索、只读或仅预览任务禁止访问长期记忆代理工具';
  }
  if (isRestrictedOrchestrationTool(tool, ctx)) {
    return '只读、仅预览或探索任务禁止调用协作编排与外包工具';
  }
  if (tool === 'kith_notify_user' && (ctx.scopeId === 'ws:discovery' || ctx.readOnly || ctx.denyPlatformWrites)) {
    return '只读或探索任务禁止调用通用系统广播通知';
  }
  if ((tool === 'kith_monitor_plan_save' || tool === 'kith_subscription_save') && (ctx.scopeId === 'ws:discovery' || ctx.readOnly)) {
    return '只读或探索任务禁止修改监控计划或事件订阅';
  }
  return null;
}

export function targetKey(t: RuleTarget) {
  return JSON.stringify([t.scopeId, t.platform, t.account]);
}

function noticeFor(rule: Rule, target: RuleTarget, notices: readonly ApprovalNotice[]) {
  const matches = notices.filter(n => n.rule === rule && (!n.scopeId || n.scopeId === target.scopeId)
    && (!n.platform || n.platform === target.platform) && (!n.account || n.account === target.account));
  const specificity = (n: ApprovalNotice) => Number(!!n.scopeId) + Number(!!n.platform) + Number(!!n.account);
  const winner = matches.sort((a,b) => specificity(b) - specificity(a))[0];
  return { notification: winner?.mode ?? 'push' as const,
    notificationSource: winner ? '用户提醒偏好' : '系统默认' };
}

export function matchRule(key: Rule, t: Omit<PermissionFacts, 'rules'>, notices: readonly ApprovalNotice[] = []): RuleMatch {
  const fixed = (decision: PermissionMode, source = system): RuleMatch =>
    ({ rule: key, decision, source, notification: 'push', notificationSource: '系统默认' });
  if (key === 'protected') return fixed('deny');
  if (t.ephemeralWorker) {
    if (key !== 'budget' && !TEMP_WORKER_ALLOWED_RULES.has(key)) {
      return fixed('deny', '外包临时工权限隔离（仅允许隔离沙箱与授权目录读写）');
    }
    if (key === 'read' || key === 'sandbox' || key === 'publicRead' || key === 'workspaceWrite') {
      return { ...fixed('allow', '外包隔离沙箱与交付区'), ...noticeFor(key, t, notices) };
    }
  }
  if (t.scopeId === 'ws:discovery' && DISCOVERY_DENIED_RULES.has(key)) return fixed('deny', '探索工位只读隔离');
  if (key === 'read' || key === 'action') return fixed('allow', '受控内置操作');
  if ((t.readOnly || t.denyPlatformWrites) && (isPublish(key) || ['draft','mail','unlock','externalTool','restricted'].includes(key))) {
    return fixed('deny', t.readOnly ? '只读核验任务' : '仅预览或受限任务禁止平台外发');
  }
  return { ...fixed(RULES[key].initial, '系统默认'), ...noticeFor(key, t, notices) };
}

// Combining approvals cannot silently increase delivery beyond a user's quieter preference.
export function privateNotice(a: Pick<RuleMatch,'notification'|'notificationSource'>, b: Pick<RuleMatch,'notification'|'notificationSource'>) {
  const privacy = { push:0, digest:1, inbox:2 };
  const selected = privacy[a.notification] >= privacy[b.notification] ? a : b;
  return { notification:selected.notification, notificationSource:selected.notificationSource };
}

// Each component is independently required; no model-selected category can override a stricter result.
export function matchPermissions(facts: PermissionFacts, notices: readonly ApprovalNotice[] = []): RuleMatch {
  return facts.rules.map(key => matchRule(key, facts, notices)).reduce((a, b) => {
    if (rank[a.decision] !== rank[b.decision]) return rank[a.decision] > rank[b.decision] ? a : b;
    const selected = a.rule === 'shellRead' || a.rule === 'workspaceWrite' ? b : a;
    return selected.decision === 'ask' ? { ...selected, ...privateNotice(a,b) } : selected;
  });
}
