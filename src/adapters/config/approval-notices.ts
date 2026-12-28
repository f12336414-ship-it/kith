import { z } from 'zod';
import { normalizeScopeId } from '../../contracts/context-types.js';
import { ApprovalConfigError, RULES, NOTIFICATIONS, type ApprovalNotice } from '../../contracts/permissions.js';

const scope = z.string().min(1).refine(id => normalizeScopeId(id) === id);
const name = z.string().regex(/^[\p{L}\p{N}@+_.-]{1,96}$/u).refine(v => v === v.toLowerCase());
const notice = z.strictObject({
  scopeId: scope.optional(), platform: name.optional(), account: name.optional(),
  rule: z.string().refine(rule => Object.hasOwn(RULES, rule) && rule !== 'protected'),
  mode: z.enum(NOTIFICATIONS),
}).refine(v => (!v.account || !!v.platform) && (!v.platform || !!v.scopeId));

/** Notification routing is independent of execution authority. */
export function approvalNotices(input: unknown): ApprovalNotice[] {
  if (input === undefined) return [];
  const parsed = z.array(notice).safeParse(input);
  if (!parsed.success) throw new ApprovalConfigError('审批提醒设置无效。');
  const seen = new Set<string>();
  for (const row of parsed.data) {
    const key = JSON.stringify([row.scopeId, row.platform, row.account, row.rule]);
    if (seen.has(key)) throw new ApprovalConfigError('重复的审批提醒。');
    seen.add(key);
  }
  return parsed.data as ApprovalNotice[];
}
