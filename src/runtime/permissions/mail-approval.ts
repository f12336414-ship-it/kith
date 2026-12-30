import { buildMailAction } from './mail-intent.js';
import type { EmailSendInput } from '../../contracts/email-types.js';
import type { MailMandateStore, MailSendPermit } from '../../contracts/mail-mandates.js';
import type { PermissionRequest } from '../../contracts/types.js';
import type { PermissionVerdict } from './permission-policy.js';

export function canonicalMailRequest(req: PermissionRequest, sender: {id: string; email: string}): PermissionRequest {
  const { input, intent } = buildMailAction(req.rawInput as EmailSendInput, sender);
  return { ...req, rawInput: { ...input, account: intent.sender, accountId: intent.accountId } };
}
type Identity = (selector?: string) => { id: string; email: string };
export interface MailGateServices {
  senderIdentity?: Identity;
  mailMandates?: Pick<MailMandateStore, 'inspect'>;
}

// This receives the shared runtime hard-floor result, not a configurable mail approval rule.
export function applyMailMandate(v: PermissionVerdict, taskId: string, req: PermissionRequest, store?: MailGateServices['mailMandates'], exclude?: string): PermissionVerdict {
  if (v.tool !== 'kith_send_email' || v.decision === 'deny') return v;
  if (!store) return { ...v, decision: 'deny', source: 'DENY_SYSTEM', detail: '邮件委托策略存储不可用', reason: '邮件委托策略存储不可用' };
  const raw = req.rawInput as EmailSendInput & { account: string; accountId: string };
  try {
    const { intent } = buildMailAction(raw, { id: raw.accountId, email: raw.account });
    const d = store.inspect(taskId, intent, exclude);
    if (d.mode.startsWith('DENY')) return { ...v, decision: 'deny', source: d.mode, detail: d.reason, reason: d.reason };
    if (d.mode === 'ALLOW' && !v.facts.limited) {
      return { ...v, decision: 'allow', mailReview: d.review, source: '业务委托', detail: d.reason, reason: null };
    }
    const reason = d.mode !== 'ALLOW' ? d.reason : '当前工位受限，发信须逐次确认';
    return { ...v, decision: 'ask', mailReview: d.review, detail: reason, reason };
  } catch {
    return { ...v, decision: 'deny', source: 'DENY_SYSTEM', detail: '无法验证实际邮件信封', reason: '无法验证实际邮件信封' };
  }
}

// The permit is a closure inside the host, never a field accepted from MCP, the caller or the model.
export function prepareMailPermit(taskId: string, req: PermissionRequest, services: MailGateServices,
  recheck: (req: PermissionRequest, exclude?: string) => PermissionVerdict | null) {
  if (!services.senderIdentity || !services.mailMandates) return undefined;
  const identity = services.senderIdentity;
  const original = structuredClone(req.rawInput) as EmailSendInput;
  const initial = buildMailAction(original, identity(original.account));
  return (approvalId?: string): MailSendPermit => ({
    taskId, digest: initial.intent.digest,
    check(exclude) {
      const actual = buildMailAction(original, identity(original.account));
      if (actual.intent.digest !== initial.intent.digest) throw new Error('发件账号或邮件内容已变化');
      const normalized = { ...req, rawInput: { ...actual.input, account: actual.intent.sender, accountId: actual.intent.accountId } };
      const v = recheck(normalized, exclude);
      if (!v || (v.decision !== 'allow' && !(v.decision === 'ask' && approvalId))) throw new Error(v?.reason ?? '邮件执行权限失效');
      return { once: Boolean(approvalId), approvalId };
    },
  });
}
