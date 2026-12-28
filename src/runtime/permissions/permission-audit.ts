import type { PermissionAuditReport } from '../../contracts/memory-health-types.js';
import type { LocalExecutionConstraint } from '../../contracts/memory-constraints.js';
import type { PermissionJournal } from '../../contracts/permissions.js';

export function auditGoalPolicy(restrictions: readonly LocalExecutionConstraint[], journal?: Pick<PermissionJournal,'recent'>): PermissionAuditReport {
  const active = restrictions.filter(r=>!r.revokedAt).length;
  return {
    mode:'goal', oneOffOnly:true, activeRestrictions:active, goalCapabilities:['mail.send'],
    observedDecisions:journal?.recent(500).length ?? 0, warnings:[],
    summary:`目标委托模式：仅受控邮件支持持续业务授权；其余高风险操作每次独立确认。现有 ${active} 条执行限制。`,
  };
}
