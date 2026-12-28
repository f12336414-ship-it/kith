import { randomUUID } from 'node:crypto';
import type { MessageRepo } from '../../contracts/ports.js';
import type { ApprovalRecord } from '../../contracts/runtime-types.js';
import { internalToolName } from './permission-policy.js';
import { redactSecrets } from '../../kernel/dlp.js';

export interface ImApprovalHandlerDeps {
  listPending: () => ApprovalRecord[];
  resolveApproval: (id: string, decision: 'approved' | 'denied', reason?: string) => Promise<ApprovalRecord | null>;
  recordChatNotice?: (scopeId: string, content: string) => void;
}

const APPROVE_WITH_ID = /^(?:确认|同意|批准|放行|通过|同意执行|approve|yes|ok)\s+(appr_[a-z0-9_-]+)[。！!.\s]*$/i;
const DENY_WITH_ID = /^(?:拒绝|不同意|驳回|否决|取消|deny|reject|no)\s+(appr_[a-z0-9_-]+)[。！!.\s]*$/i;
const APPROVE_BARE = /^(?:确认|同意|批准|放行|通过|同意执行|approve|yes|ok|y)[。！!.\s]*$/i;
const DENY_BARE = /^(?:拒绝|不同意|驳回|否决|deny|reject|no|n)[。！!.\s]*$/i;

export function createChatNoticeRecorder(
  messageRepo: Pick<MessageRepo, 'append'>,
  invalidateScope?: (scopeId: string) => void,
): (scopeId: string, content: string) => void {
  return (scopeId: string, content: string) => {
    try {
      messageRepo.append({
        id: randomUUID(), sessionId: scopeId, scopeId, role: 'system',
        content: redactSecrets(content), createdAt: new Date().toISOString(),
      });
      invalidateScope?.(scopeId);
    } catch (err) {
      console.warn('[kith] Could not record chat notice:', redactSecrets(String(err)));
    }
  };
}

export function parseImApprovalReply(text: string): { decision: 'approved' | 'denied'; approvalId?: string } | null {
  const clean = text.trim();
  if (!clean) return null;
  const appIdMatch = APPROVE_WITH_ID.exec(clean);
  if (appIdMatch) return { decision: 'approved', approvalId: appIdMatch[1] };
  const denyIdMatch = DENY_WITH_ID.exec(clean);
  if (denyIdMatch) return { decision: 'denied', approvalId: denyIdMatch[1] };
  if (APPROVE_BARE.test(clean)) return { decision: 'approved' };
  if (DENY_BARE.test(clean)) return { decision: 'denied' };
  return null;
}

function summarizePending(pending: readonly ApprovalRecord[]): string {
  return pending.map((a, i) => `${i + 1}. ${a.id} · ${a.title.slice(0, 72)}`).join('\n');
}

export function createImApprovalHandler(deps: ImApprovalHandlerDeps): (text: string) => Promise<string | null> {
  return async (text: string): Promise<string | null> => {
    const parsed = parseImApprovalReply(text);
    if (!parsed) return null;
    const pending = deps.listPending();
    if (pending.length === 0) {
      return parsed.approvalId ? `审批 ${parsed.approvalId} 不存在或已处理。` : null;
    }
    let target: ApprovalRecord | undefined;
    if (parsed.approvalId) {
      target = pending.find((a) => a.id.toLowerCase() === parsed.approvalId!.toLowerCase());
      if (!target) {
        return `未找到待处理审批 ${parsed.approvalId}。当前待审：\n${summarizePending(pending)}\n请回复「确认 编号」或「拒绝 编号」。`;
      }
    } else if (pending.length > 1) {
      return `当前有 ${pending.length} 条待审批请求：\n${summarizePending(pending)}\n请回复「确认 编号」或「拒绝 编号」指定处理。`;
    } else {
      target = pending[0];
    }

    if (parsed.decision === 'approved' && internalToolName(target.toolName) === 'kith_send_email') {
      return '邮件摘要不能作为同意。请到已配对的 Kith 网页核对完整收件人、回复地址和正文后确认；在这里仍可回复「拒绝」。';
    }
    const updated = await deps.resolveApproval(target.id, parsed.decision, 'IM 回复处理');
    const shortTitle = target.title.replace(/\s+/g, ' ').slice(0, 80);
    if (!updated) return `审批 ${target.id} 不存在或已处理。`;
    const reply = parsed.decision === 'approved'
      ? `✅ 已同意审批 ${target.id}（${shortTitle}），后台任务已继续执行。`
      : `⛔ 已拒绝审批 ${target.id}（${shortTitle}）。`;
    deps.recordChatNotice?.('main', `[IM 审批已处理] ${reply}`);
    return reply;
  };
}
