import { z } from 'zod';
import { normalizeScopeId } from '../../contracts/context-types.js';
import { ApprovalConfigError, RULES, NOTIFICATIONS, appliesToTarget, type RuleId, type ApprovalPolicy } from '../../contracts/permissions.js';

const scope = z.string().min(1).refine(id => normalizeScopeId(id) === id);
const name = z.string().regex(/^[\p{L}\p{N}@+_.-]{1,96}$/u).refine(v => v === v.toLowerCase());
const selection = z.strictObject({
  scopeId: z.union([scope, z.literal('')]), platform: name.optional(), account: name.optional(),
}).refine(v => (!v.account || !!v.platform) && (!v.platform || !!v.scopeId));

function fields(target: boolean, notifications: boolean) {
  return z.strictObject(Object.fromEntries(Object.entries(RULES)
    .filter(([key, r]) => (!target || r.target) && (r.choices.length > 1 || (notifications && key === 'mail')))
    .map(([key, r]) => [key, z.enum(notifications ? NOTIFICATIONS : r.choices).optional()])));
}
const rules = fields(false, false);
const notices = fields(false, true);
const target = z.strictObject({
  scopeId: scope, platform: name, account: name.optional(),
  rules: fields(true, false), notifications: fields(true, true).optional(),
});
const schema = z.strictObject({
  allowAll: z.boolean().optional(),
  defaults: rules, scopes: z.record(scope, rules),
  notifications: z.record(z.union([scope, z.literal('')]), notices).optional(),
  targets: z.array(target).max(500).optional(),
  registeredMonitors: z.array(z.strictObject({
    path: z.string().min(1).max(200),
    sha256: z.string().regex(/^[0-9a-f]{64}$/i),
    allowNetwork: z.boolean().optional(),
    executor: z.enum(['node', 'python3', 'sh']).optional(),
    runner: z.enum(['node', 'python3', 'sh']).optional(),
    platform: name.optional(),
    scopeId: scope.optional(),
    registeredAt: z.string().max(64).optional(),
  })).max(200).optional(),
}).superRefine((v, ctx) => {
  const seen = new Set<string>();
  for (const t of v.targets ?? []) {
    const id = JSON.stringify([t.scopeId, t.platform, t.account]);
    if (seen.has(id)) ctx.addIssue({ code: 'custom', message: '重复的目标' });
    seen.add(id);
    for (const key of Object.keys({ ...t.rules, ...t.notifications })) {
      if (!appliesToTarget(key as RuleId, t)) ctx.addIssue({ code: 'custom', message: '规则不适用于该目标' });
    }
  }
});

export function approvalSettings(input: unknown): ApprovalPolicy {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ApprovalConfigError('无效的审批策略。请检查工作范围、平台账号和各类操作的可选权限。');
  const data = parsed.data as ApprovalPolicy;
  if (!data.allowAll) delete data.allowAll;
  return data;
}

export function validateApprovalDraft(policy: unknown, target: unknown) {
  const result = selection.safeParse(target);
  if (!result.success) throw new ApprovalConfigError('请选择有效的工位与平台账号。');
  return { policy: approvalSettings(policy), selection: result.data };
}
