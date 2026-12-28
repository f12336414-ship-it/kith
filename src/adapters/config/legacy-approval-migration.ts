import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeScopeId } from '../../contracts/context-types.js';
import type { LocalExecutionConstraintInput, LocalExecutionConstraintRepo, ExactConstraintSelector } from '../../contracts/memory-constraints.js';
import { ApprovalConfigError, type ApprovalNotice, type RuleId, type NotificationMode } from '../../contracts/permissions.js';
import type { KithSettings } from '../../contracts/settings-types.js';
import { approvalNotices } from './approval-notices.js';

// Frozen on-disk v28 and pre-v28 approval format. Never used by the runtime to authorize an operation.
const oldKeys = [
  'shellRead', 'publicRead', 'helper', 'unverifiedShell', 'desktopControl', 'externalTool', 'workspaceWrite', 'progress',
  'memory', 'memoryMutate', 'skill', 'deleteFile', 'receipt', 'unlock', 'publish', 'draft', 'reply', 'mail', 'budget',
  'sandbox', 'install', 'outside', 'restricted', 'siteCredential',
] as const;
const targetKeys = new Set<string>(['publicRead', 'receipt', 'unlock', 'publish', 'draft', 'reply', 'mail']);
const scope = z.string().min(1).refine(id => normalizeScopeId(id) === id);
const name = z.string().regex(/^[\p{L}\p{N}@+_.-]{1,96}$/u).refine(v => v === v.toLowerCase());
const choices = (key: string, notifications: boolean) => notifications ? ['push','inbox','digest'] as const
  : key === 'unverifiedShell' ? ['redirect','allow','ask','deny'] as const
  : key === 'siteCredential' ? ['ask','deny'] as const : ['allow','ask','deny'] as const;
const fields = (target: boolean, notifications: boolean) => z.strictObject(Object.fromEntries(
  oldKeys.filter(k => !target || targetKeys.has(k)).map(k => [k, z.enum(choices(k, notifications)).optional()]),
));
const target = z.strictObject({ scopeId: scope, platform: name, account: name.optional(),
  rules: fields(true, false), notifications: fields(true, true).optional() });
const schema = z.strictObject({
  allowAll: z.boolean().optional(), defaults: fields(false, false), scopes: z.record(scope, fields(false, false)),
  notifications: z.record(z.union([scope, z.literal('')]), fields(false, true)).optional(),
  targets: z.array(target).max(500).optional(),
  registeredMonitors: z.array(z.strictObject({
    path: z.string().min(1).max(200), sha256: z.string().regex(/^[0-9a-f]{64}$/i),
    allowNetwork: z.boolean().optional(), executor: z.enum(['node','python3','sh']).optional(),
    runner: z.enum(['node','python3','sh']).optional(), platform: name.optional(), scopeId: scope.optional(),
    registeredAt: z.string().max(64).optional(),
  })).max(200).optional(),
}).superRefine((v, ctx) => {
  const seen = new Set<string>();
  for (const t of v.targets ?? []) {
    const id = selectorKey(t);
    if (seen.has(id)) ctx.addIssue({ code: 'custom', message: '重复的目标' });
    seen.add(id);
    for (const key of Object.keys({ ...t.rules, ...t.notifications })) {
      const valid = key === 'mail' ? t.platform === 'email'
        : key === 'publicRead' ? !t.account && ['cnblogs','csdn','juejin','huggingface','github','hackernews','rss','x'].includes(t.platform)
        : t.platform !== 'email' || !['publish','reply','draft'].includes(key);
      if (!valid) ctx.addIssue({ code: 'custom', message: '规则不适用于该目标' });
    }
  }
});

type OldMode = 'allow' | 'ask' | 'deny' | 'redirect';
type RuleRow = { selector: ExactConstraintSelector; rule: RuleId; mode: OldMode };
type Legacy = {
  allowAll?: boolean; defaults: Record<string,OldMode>; scopes: Record<string,Record<string,OldMode>>;
  notifications?: Record<string,Record<string,NotificationMode>>;
  targets?: Array<ExactConstraintSelector & { rules: Record<string,OldMode>; notifications?: Record<string,NotificationMode> }>;
};
function selectorKey(t: ExactConstraintSelector) { return JSON.stringify([t.scopeId,t.platform,t.account]); }
function contains(parent: ExactConstraintSelector, child: ExactConstraintSelector) {
  return (!parent.scopeId || parent.scopeId === child.scopeId) && (!parent.platform || parent.platform === child.platform)
    && (!parent.account || parent.account === child.account);
}
function exclusions(rows: ExactConstraintSelector[]) {
  const unique = [...new Map(rows.map(row => [selectorKey(row),row])).values()];
  // Nested excluded targets are redundant, and sorting stabilizes IDs across retries.
  return unique.filter(row => !unique.some(other => selectorKey(other) !== selectorKey(row) && contains(other,row)))
    .sort((a,b) => selectorKey(a).localeCompare(selectorKey(b)));
}
function toRows(legacy: Legacy) {
  const rules: RuleRow[] = [], notices: ApprovalNotice[] = [];
  const add = (selector: ExactConstraintSelector, values: Record<string,OldMode>) => {
    for (const [rule, mode] of Object.entries(values)) rules.push({ selector, rule: rule as RuleId, mode });
  };
  const addNotices = (selector: ExactConstraintSelector, values: Record<string,NotificationMode>) => {
    for (const [rule, mode] of Object.entries(values)) notices.push({ ...selector, rule: rule as RuleId, mode });
  };
  add({}, legacy.defaults);
  for (const [scopeId, values] of Object.entries(legacy.scopes)) add({scopeId}, values);
  for (const [scopeId, values] of Object.entries(legacy.notifications ?? {})) addNotices(scopeId ? {scopeId} : {}, values);
  for (const {scopeId,platform,account,rules:values,notifications} of legacy.targets ?? []) {
    const selector = {scopeId,platform,...(account ? {account} : {})};
    add(selector,values);
    if (notifications) addNotices(selector,notifications);
  }
  return { rules, notices };
}
function restriction(row: RuleRow, excluded: ExactConstraintSelector[], inherited = false): LocalExecutionConstraintInput {
  const {scopeId,platform,account} = row.selector;
  const scopeKey = scopeId ?? 'global', effect = row.mode === 'deny' ? 'forbid' : 'ask';
  // Preserve exact pre-v28 mail migration IDs so a stale config never resurrects a revoked row.
  if (row.rule === 'mail') {
    const id = 'legacy-mail:' + createHash('sha256').update(JSON.stringify([scopeKey,account,effect])).digest('hex');
    const sourceText = '旧邮件权限迁移：' + scopeKey + (account ? ' / 发件账号 ' + account : '') + (effect === 'forbid' ? ' / 禁止发送' : ' / 逐封确认');
    return {id,scopeKey,actionKey:'mail',effect,mailTarget: account ? {account} : {},sourceText,sourceMessageId:id};
  }
  const exactTarget = {rule:row.rule,...(platform ? {platform} : {}),...(account ? {account} : {}),...(excluded.length ? {excluded} : {})};
  const id = 'legacy-approval:' + createHash('sha256').update(JSON.stringify([scopeKey,exactTarget,effect])).digest('hex');
  const sourceText = '旧权限迁移：' + [scopeKey,platform,account,row.rule].filter(Boolean).join(' / ')
    + (inherited ? '（原工作区限制继承）' : '') + (effect === 'forbid' ? ' / 禁止执行' : ' / 逐次确认')
    + (excluded.length ? '（保留原更具体规则的例外）' : '');
  return {id,scopeKey,actionKey:row.rule,effect,exactTarget,sourceText,sourceMessageId:id};
}
function restrictiveRows(rows: RuleRow[]) {
  const out = new Map<string,LocalExecutionConstraintInput>();
  const append = (row: RuleRow, except: ExactConstraintSelector[], inherited = false) => {
    const entry = restriction(row,exclusions(except),inherited);
    out.set(entry.id!,entry);
  };
  for (const row of rows) {
    if (row.mode !== 'deny' && row.mode !== 'ask') continue;
    // Legacy mail ceilings were conjunctive, not ordinary nearest-scope permissions.
    if (row.rule === 'mail') { append(row,[]); continue; }
    const narrower = rows.filter(other => other.rule === row.rule && selectorKey(other.selector) !== selectorKey(row.selector)
      && contains(row.selector,other.selector)).map(other => other.selector);
    append(row,narrower);
    if (row.rule !== 'workspaceWrite') continue;
    for (const rule of ['memory','progress','skill'] as const) {
      if (rule === 'skill' && row.mode === 'ask') continue; // skill's old default already asked.
      const direct = rows.filter(other => other.rule === rule).map(other => other.selector);
      if (direct.some(selector => contains(selector,row.selector))) continue;
      const except = [...narrower,...direct.filter(selector => contains(row.selector,selector))];
      append({...row,rule},except,true);
    }
  }
  return [...out.values()];
}

/** Old allowAll is ignored while extracting latent explicit restrictions. Positive allows
 * survive ONLY as exceptions to old broad limits, never as grants or default authority.
 * Registered monitor bypasses are intentionally retired. */
export function extractLegacyApprovalRules(parsed: Partial<KithSettings> & { approvals?: unknown }) {
  const patch = structuredClone(parsed);
  if (!Object.hasOwn(patch,'approvals')) return {patch, changed:false, restrictions:[] as LocalExecutionConstraintInput[]};
  const decoded = schema.safeParse(patch.approvals);
  if (!decoded.success) throw new ApprovalConfigError('旧审批权限配置无效；请修复 settings.json 后重启。');
  const {rules,notices} = toRows(decoded.data as Legacy);
  const currentNotices = approvalNotices(patch.approvalNotices);
  const byKey = new Map(currentNotices.map(n => [JSON.stringify([selectorKey(n),n.rule]),n]));
  for (const notice of notices) {
    const key = JSON.stringify([selectorKey(notice),notice.rule]), existing = byKey.get(key);
    if (existing && existing.mode !== notice.mode) throw new ApprovalConfigError('旧审批提醒与新提醒设置冲突。');
    byKey.set(key,notice);
  }
  patch.approvalNotices = approvalNotices([...byKey.values()]);
  delete patch.approvals;
  return {patch,changed:true,restrictions:restrictiveRows(rules)};
}
/** First publish durable fail-closed restrictions, then atomically replace settings.
 * Retried migration source IDs cannot revive a revoked row. */
export function persistMigratedApprovalRules(next: KithSettings, migration: ReturnType<typeof extractLegacyApprovalRules>,
  repo: Pick<LocalExecutionConstraintRepo, 'upsert'> | undefined, persist: (settings: KithSettings) => void) {
  if (!migration.changed) return;
  if (migration.restrictions.length && !repo) throw new ApprovalConfigError('无法迁移旧审批限制：本地执行策略存储不可用。');
  for (const row of migration.restrictions) repo!.upsert(row);
  persist(next);
}
