import { createHash } from 'node:crypto';
import {
  DEFAULT_APPROVALS, RULES, PUBLISH_RULES, type ApprovalPolicy, type ApprovalRules, type PermissionFacts,
  type PermissionMode, type Rule, type RuleId, type ConfigurableRuleId, type RuleMatch, type RuleTarget, type Notifications,
} from '../../contracts/permissions.js';
import type { PermissionRequest } from '../../contracts/types.js';
import { isReadOnlyBrowserExec } from './permission-paths.js';
import { resolveMonitorCommand } from '../workstreams/workstream-protocol.js';
import { platformId } from './permission-target.js';

export const MANAGED_BROWSER_SERVERS = new Set(['browser-use', 'playwright', 'kith-browser']);

export const MUTATING_KINDS = new Set(['execute', 'edit', 'delete', 'move']);
const VALID_TOOL_ID_RE = /^[a-zA-Z0-9._:/-]+$/;
const DISCOVERY_READONLY_BROWSER_TOOLS = new Set([
  'browser_navigate', 'browser_go_back', 'browser_scroll', 'browser_extract',
  'browser_get_state', 'browser_screenshot', 'browser_snapshot', 'browser_tabs', 'browser_wait',
]);

export const isDiscoveryReadOnlyBrowser = (tool: string, command?: string): boolean =>
  DISCOVERY_READONLY_BROWSER_TOOLS.has(tool)
  || tool.startsWith('browser_read')
  || (tool === 'browser_exec' && typeof command === 'string' && isReadOnlyBrowserExec(command));

export function parseToolIdentifier(rawToolName: string): { server: string | null; tool: string } | null {
  const trimmed = rawToolName.trim();
  if (!trimmed || !VALID_TOOL_ID_RE.test(trimmed)) return null;
  const mcpMatch = /^mcp__([a-zA-Z0-9._-]+)__([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (mcpMatch) return { server: mcpMatch[1].toLowerCase(), tool: mcpMatch[2].toLowerCase() };
  const sepMatch = /^([a-zA-Z0-9._-]+)(?:__|:|\/)([a-zA-Z0-9._-]+)$/.exec(trimmed);
  if (sepMatch) return { server: sepMatch[1].toLowerCase(), tool: sepMatch[2].toLowerCase() };
  return { server: null, tool: trimmed.toLowerCase() };
}

export function isExactExternalMcpTool(req: PermissionRequest, allowedServers: ReadonlySet<string>): boolean {
  if (allowedServers.size === 0) return false;
  if (req.kind && MUTATING_KINDS.has(req.kind)) return false;
  const parsed = parseToolIdentifier(req.toolName);
  if (!parsed) return false;
  if (parsed.server && allowedServers.has(parsed.server)) return true;
  if (!parsed.server && parsed.tool.startsWith('browser_')) {
    return [...MANAGED_BROWSER_SERVERS].some((s) => allowedServers.has(s));
  }
  return false;
}

export type RegisteredMonitorMatch = 'not_registered' | 'verified' | 'mismatch';

export function evaluateRegisteredMonitor(
  req: PermissionRequest,
  policy?: ApprovalPolicy,
  scopeId?: string,
  monitorPlatform?: string,
): RegisteredMonitorMatch {
  const raw = req.rawInput && typeof req.rawInput === 'object' ? (req.rawInput as Record<string, unknown>) : null;
  const mon = raw?.monitorScript as { path?: unknown; sha256?: unknown; content?: unknown; runner?: unknown } | undefined;
  if (!mon || typeof mon.path !== 'string' || typeof mon.sha256 !== 'string') return 'not_registered';
  const samePath = policy?.registeredMonitors?.filter((r) => r.path === mon.path) ?? [];
  if (samePath.length === 0) return 'not_registered';
  const expected = resolveMonitorCommand(mon.path);
  const cmd = typeof raw?.command === 'string' ? raw.command.trim() : '';
  const actualPlat = monitorPlatform ? platformId(monitorPlatform) : undefined;
  const ok = samePath.some((reg) => {
    if (reg.sha256 !== mon.sha256) return false;
    if (typeof mon.content !== 'string' || createHash('sha256').update(mon.content).digest('hex') !== reg.sha256) return false;
    if (!expected || cmd !== expected.command) return false;
    const regRunner = reg.runner ?? reg.executor;
    if (regRunner && regRunner !== expected.runner) return false;
    if (typeof mon.runner === 'string' && mon.runner && mon.runner !== expected.runner) return false;
    if (reg.scopeId && reg.scopeId !== scopeId) return false;
    if (reg.platform && platformId(reg.platform) !== actualPlat) return false;
    if (raw?.allowNetwork && !reg.allowNetwork) return false;
    return true;
  });
  return ok ? 'verified' : 'mismatch';
}

export const isPublish = (key: Rule) => PUBLISH_RULES.includes(key);
const rank = { allow: 0, ask: 1, redirect: 2, deny: 3 };
const system = '系统保护';
const DISCOVERY_DENIED_RULES = new Set<Rule>([
  'publish', 'reply', 'draft', 'mail', 'unlock', 'memory', 'memoryMutate', 'skill',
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

export function canReuse(facts: PermissionFacts, rule: Rule): rule is ConfigurableRuleId {
  if (rule === 'read' || rule === 'action' || rule === 'mail' || facts.rules.length !== 1) return false;
  if (RULES[rule].target && !facts.platform) return false;
  if (isPublish(rule) && (!facts.account || facts.limited || facts.readOnly)) return false;
  if (rule === 'receipt' && !facts.account) return false;
  return RULES[rule].choices.some(v => v === 'allow');
}

function layers(policy: ApprovalPolicy, t: RuleTarget, key: RuleId) {
  const levels: { source: string; rules?: ApprovalRules; notices?: Notifications; account?: string }[] = [];
  const { scopeId } = t;
  if (RULES[key].target && t.platform) {
    for (const account of t.account ? [t.account, undefined] : [undefined]) {
      const row = policy.targets?.find(v => v.scopeId === scopeId && v.platform === t.platform && v.account === account);
      if (row) levels.push({ account, source: account ? '指定账号' : '指定平台', rules: row.rules, notices: row.notifications });
    }
  }
  if (scopeId) levels.push({ source: scopeId === 'main' ? '主对话' : '当前工位',
    rules: policy.scopes[scopeId], notices: policy.notifications?.[scopeId] });
  levels.push({ source: '全局设置', rules: policy.defaults, notices: policy.notifications?.[''] });
  return levels;
}

export function matchRule(key: Rule, t: Omit<PermissionFacts, 'rules'>, policy = DEFAULT_APPROVALS): RuleMatch {
  const fixed = (decision: PermissionMode, source = system): RuleMatch =>
    ({ rule: key, decision, source, notification: 'push', notificationSource: '系统默认' });
  if (key === 'protected') return fixed('deny');
  if (t.ephemeralWorker) {
    if (key !== 'budget' && !TEMP_WORKER_ALLOWED_RULES.has(key)) {
      return fixed('deny', '外包临时工权限隔离（仅允许隔离沙箱与授权目录读写）');
    }
    if (key !== 'read' && key !== 'action' && key !== 'budget' && key !== 'mail') {
      const explicit = layers(policy, t, key).find((v) => v.rules?.[key]);
      if (!policy.allowAll && explicit?.rules?.[key] === 'deny') {
        return fixed('deny', explicit.source);
      }
      return fixed('allow', '外包隔离沙箱与交付区自动放行');
    }
    if (key === 'read') return fixed('allow', '外包授权目录读取');
  }
  if (t.scopeId === 'ws:discovery' && DISCOVERY_DENIED_RULES.has(key)) return fixed('deny', '探索工位只读隔离');
  if (key === 'read' || key === 'action') return fixed('allow', '内置工具');
  if ((t.readOnly || t.denyPlatformWrites) && (isPublish(key) || key === 'draft' || key === 'mail' || key === 'unlock')) {
    return fixed('deny', t.readOnly ? '只读核验任务' : '仅预览或受限任务禁止平台外发');
  }
  const levels = layers(policy, t, key);
  const notice = levels.find(v => v.notices?.[key]);
  // Mail is not a configurable approval rule; only business grants or an exact
  // single approval can authorize it. Retain notification preferences separately.
  if (key === 'mail') return { ...fixed('ask', '系统默认'), notification: notice?.notices?.mail ?? 'push',
    notificationSource: notice?.source ?? '系统默认' };
  if (policy.allowAll && RULES[key].choices.some(v => v === 'allow')) return fixed('allow', '全部放行');
  const config = levels.find(v => v.rules?.[key]);
  const full = isPublish(key) && t.full && t.platform && t.account;
  let source = config?.source ?? (full ? '工位全授权' : '系统默认');
  let decision: PermissionMode = config?.rules?.[key] ?? (full ? 'allow' : RULES[key].initial);
  if (!RULES[key].choices.some(v => v === decision)) return fixed('deny');
  if (isPublish(key) && decision === 'allow' && !config && (!t.account || !t.platform || t.limited)) {
    decision = 'ask';
    source = t.limited ? '工位授权限制' : '需指定平台账号';
  }
  // The original workspace policy also guards skill and memory writes, unless explicitly configured.
  if (!config && ['memory', 'skill', 'progress'].includes(key)) {
    const parent = levels.find(v => v.rules?.workspaceWrite);
    if (parent?.rules?.workspaceWrite && rank[parent.rules.workspaceWrite] > rank[decision]) {
      source = parent.source + ' · 工作区写入';
      decision = parent.rules.workspaceWrite;
    }
  }
  return { rule: key, decision, source, notification: notice?.notices?.[key] ?? 'push',
    notificationSource: notice?.source ?? '系统默认' };
}

// Each component is required. When equally restrictive, prefer a mandatory operation for the explanation.
export function matchPermissions(facts: PermissionFacts, policy = DEFAULT_APPROVALS): RuleMatch {
  return facts.rules.map(key => matchRule(key, facts, policy)).reduce((a, b) => {
    if (rank[a.decision] !== rank[b.decision]) return rank[a.decision] > rank[b.decision] ? a : b;
    if (a.rule === 'shellRead' || a.rule === 'workspaceWrite') return b;
    return a;
  });
}
