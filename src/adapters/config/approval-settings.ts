import { z } from 'zod';
import { normalizeScopeId } from '../../contracts/context-types.js';
import { ApprovalConfigError, EDITABLE_RULES, type ApprovalPolicy } from '../../contracts/permissions.js';

const rules = z.strictObject({
  shellRead: z.enum(EDITABLE_RULES.shellRead),
  workspaceWrite: z.enum(EDITABLE_RULES.workspaceWrite),
  unverifiedShell: z.enum(EDITABLE_RULES.unverifiedShell),
});
const schema = z.strictObject({
  defaults: rules,
  scopes: z.record(z.string().refine(id => normalizeScopeId(id) === id), rules.partial()),
});

export function approvalSettings(input: unknown): ApprovalPolicy {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ApprovalConfigError('无效的审批策略。请检查工作范围和各类操作的可选权限。');
  return parsed.data;
}
