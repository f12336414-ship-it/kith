import type { CsdnActionInput, CsdnDispatchPermit, CsdnMandateStore } from '../../contracts/csdn-mandates.js';
import type { PermissionRequest } from '../../contracts/types.js';
import { buildCsdnAction } from './csdn-intent.js';
import type { PermissionVerdict } from './permission-policy.js';

export interface CsdnGateServices {
  csdnMandates?: Pick<CsdnMandateStore, 'inspect'>;
}

export function canonicalCsdnRequest(req: PermissionRequest): PermissionRequest {
  const { input } = buildCsdnAction(req.rawInput as CsdnActionInput);
  return { ...req, rawInput: input as unknown as Record<string, unknown> };
}

/**
 * Match a host-verified CSDN ActionIntent against durable CSDN mandates.
 * Strictly ignores non-verifiable / non-grantable intents (e.g. raw browser.write).
 */
export function applyCsdnMandate(
  v: PermissionVerdict,
  taskId: string,
  req: PermissionRequest,
  store?: CsdnGateServices['csdnMandates'],
  exclude?: string,
): PermissionVerdict {
  if (v.tool !== 'kith_csdn_publish' || v.decision === 'deny') return v;
  if (!v.intent.verifiable || !v.intent.grantable || (v.intent.operation !== 'csdn.draft' && v.intent.operation !== 'csdn.publish')) {
    return { ...v, decision: 'deny', source: 'DENY_SYSTEM', detail: '仅受控 CSDN 适配器生成的 ActionIntent 允许匹配委托', reason: '仅受控 CSDN 适配器生成的 ActionIntent 允许匹配委托' };
  }
  if (!store) {
    return { ...v, decision: 'deny', source: 'DENY_SYSTEM', detail: 'CSDN 委托策略存储不可用', reason: 'CSDN 委托策略存储不可用' };
  }
  try {
    const { intent } = buildCsdnAction(req.rawInput as CsdnActionInput);
    const d = store.inspect(taskId, intent, exclude);
    if (d.mode.startsWith('DENY')) {
      return { ...v, decision: 'deny', source: d.mode, detail: d.reason, reason: d.reason };
    }
    if (d.mode === 'ALLOW' && !v.facts.limited) {
      return { ...v, decision: 'allow', csdnReview: d.review, source: '业务委托', detail: d.reason, reason: null };
    }
    const reason = d.mode !== 'ALLOW' ? d.reason : '当前工位受限，CSDN 操作须逐次确认';
    return { ...v, decision: 'ask', csdnReview: d.review, detail: reason, reason };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '无法验证实际 CSDN 发布内容';
    return { ...v, decision: 'deny', source: 'DENY_SYSTEM', detail: msg, reason: msg };
  }
}

/** Host-owned dispatch permit closure; never accepted from MCP or model payloads. */
export function prepareCsdnPermit(
  taskId: string,
  req: PermissionRequest,
  services: CsdnGateServices,
  recheck: (req: PermissionRequest, exclude?: string) => PermissionVerdict | null,
) {
  if (!services.csdnMandates) return undefined;
  const original = structuredClone(req.rawInput) as CsdnActionInput;
  const initial = buildCsdnAction(original);
  return (approvalId?: string): CsdnDispatchPermit => ({
    taskId,
    digest: initial.intent.digest,
    check(exclude) {
      const actual = buildCsdnAction(original);
      if (actual.intent.digest !== initial.intent.digest) throw new Error('CSDN 发布账号或文章内容已变化');
      const normalized: PermissionRequest = { ...req, rawInput: actual.input as unknown as Record<string, unknown> };
      const v = recheck(normalized, exclude);
      if (!v || (v.decision !== 'allow' && !(v.decision === 'ask' && approvalId))) {
        throw new Error(v?.reason ?? 'CSDN 执行权限已失效');
      }
      return { once: Boolean(approvalId), approvalId };
    },
  });
}
