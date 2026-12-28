import type { PermissionAuditReport, PermissionAuditRiskItem } from '../../contracts/memory-health-types.js';
import {
  DEFAULT_APPROVALS,
  RULES,
  type ApprovalPolicy,
  type ConfigurableRuleId,
} from '../../contracts/permissions.js';
import { matchRule } from './permission-match.js';

export const HIGH_RISK_RULES: readonly ConfigurableRuleId[] = [
  'publish',
  'outside',
  'sandbox',
  'unverifiedShell',
  'deleteFile',
  'restricted',
  'install',
  'externalTool',
];

function uniqueScopes(policy: ApprovalPolicy, activeWorkstreamSlugs: readonly string[]): string[] {
  const scopes = new Set<string>(['main']);
  for (const slug of activeWorkstreamSlugs) {
    const clean = slug.trim();
    if (clean) scopes.add(clean.startsWith('ws:') ? clean : `ws:${clean}`);
  }
  for (const key of Object.keys(policy.scopes ?? {})) {
    if (key.trim()) scopes.add(key.trim());
  }
  return [...scopes];
}

export function auditApprovalPolicy(
  policy: ApprovalPolicy | undefined,
  activeWorkstreamSlugs: readonly string[],
): PermissionAuditReport {
  const effectivePolicy: ApprovalPolicy = policy ?? DEFAULT_APPROVALS;
  const allowAll = effectivePolicy.allowAll === true;
  const policyWithoutAllowAll: ApprovalPolicy = { ...effectivePolicy, allowAll: false };
  const scopes = uniqueScopes(effectivePolicy, activeWorkstreamSlugs);

  const persistentAllowRules: PermissionAuditRiskItem[] = [];
  const activeScopeWarnings: PermissionAuditRiskItem[] = [];
  const seenKey = new Set<string>();

  for (const scopeId of scopes) {
    for (const rule of HIGH_RISK_RULES) {
      const withoutAllowAll = matchRule(rule, { scopeId }, policyWithoutAllowAll);
      if (withoutAllowAll.decision === 'allow') {
        const key = `${scopeId}|${rule}|base`;
        if (!seenKey.has(key)) {
          seenKey.add(key);
          const item: PermissionAuditRiskItem = {
            scope: scopeId,
            rule,
            label: RULES[rule].label,
            decision: withoutAllowAll.decision,
            source: withoutAllowAll.source,
            persistsWithoutAllowAll: true,
            reason: `即使关闭 allowAll，${scopeId} 的「${RULES[rule].label}」仍因「${withoutAllowAll.source}」保持 allow`,
          };
          persistentAllowRules.push(item);
          activeScopeWarnings.push(item);
        }
      } else if (allowAll) {
        const withAllowAll = matchRule(rule, { scopeId }, effectivePolicy);
        if (withAllowAll.decision === 'allow') {
          activeScopeWarnings.push({
            scope: scopeId,
            rule,
            label: RULES[rule].label,
            decision: withAllowAll.decision,
            source: withAllowAll.source,
            persistsWithoutAllowAll: false,
            reason: `${scopeId} 的「${RULES[rule].label}」当前因 allowAll=true 自动放行`,
          });
        }
      }
    }
  }

  for (const target of effectivePolicy.targets ?? []) {
    for (const rule of HIGH_RISK_RULES) {
      if (target.rules?.[rule] === 'allow') {
        const scopeLabel = `${target.scopeId}:${target.platform}${target.account ? `:${target.account}` : ''}`;
        const key = `${scopeLabel}|${rule}|target`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        const item: PermissionAuditRiskItem = {
          scope: scopeLabel,
          rule,
          label: RULES[rule].label,
          decision: 'allow',
          source: target.account ? '指定账号' : '指定平台',
          persistsWithoutAllowAll: true,
          reason: `即使关闭 allowAll，目标 ${scopeLabel} 的「${RULES[rule].label}」仍显式设置为 allow`,
        };
        persistentAllowRules.push(item);
        activeScopeWarnings.push(item);
      }
    }
  }

  const warnings: string[] = [];
  if (allowAll) {
    warnings.push('已开启 allowAll=true：除系统保护（protected）与本地执行策略外，未迁移的可放行高风险规则当前均自动允许；受控邮件不受此开关授权。');
  }
  const persistentGlobals = persistentAllowRules.filter((i) => i.scope === 'main');
  if (persistentGlobals.length > 0) {
    warnings.push(
      `全局默认存在 ${persistentGlobals.length} 条高风险 allow 规则（关闭 allowAll 后仍生效）：${persistentGlobals.map((i) => i.rule).join(', ')}`,
    );
  }
  const persistentScoped = persistentAllowRules.filter((i) => i.scope !== 'main');
  if (persistentScoped.length > 0) {
    warnings.push(
      `工位/目标级存在 ${persistentScoped.length} 条高风险 allow 规则（关闭 allowAll 后仍生效）：${persistentScoped.map((i) => `${i.scope}:${i.rule}`).join(', ')}`,
    );
  }

  const summary = warnings.length === 0
    ? `权限审计通过：allowAll=false，${HIGH_RISK_RULES.length} 项高风险规则在 ${scopes.length} 个作用域均无持久 allow。`
    : `权限审计发现 ${warnings.length} 条风险提示（allowAll=${allowAll}，持久高风险 allow=${persistentAllowRules.length} 条）。`;

  return {
    allowAll,
    protectedAndMemoryHardLimitsApply: true,
    highRiskRulesChecked: [...HIGH_RISK_RULES],
    persistentAllowRules,
    activeScopeWarnings,
    warnings,
    summary,
  };
}
