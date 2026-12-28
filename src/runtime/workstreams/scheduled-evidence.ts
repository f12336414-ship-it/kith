import type { EventInboxRecord, EventResolutionOp } from '../../contracts/monitoring-types.js';
import type { ExternalActionRecord } from '../../contracts/external-action-types.js';
import type { TaskReceipt } from '../../contracts/types.js';
import { isBoundExternalAction, isTrustedVerificationEvidence } from '../../contracts/external-action-types.js';

/** A scheduler occurrence records completion of a task slice, not proof of a
 * particular external business action. Unknown/untrusted external receipts still block it. */
export function scheduledExecutionOp(ev: EventInboxRecord, actions: readonly ExternalActionRecord[], receipt: TaskReceipt): EventResolutionOp {
  const done=receipt.status==='done' && receipt.reportedOutcome?.status==='completed'
    && Boolean(ev.taskId && ev.targetSlug && ev.taskId===receipt.taskId)
    && (!receipt.scopeId || receipt.scopeId==='ws:'+ev.targetSlug)
    && (receipt.platformIssues===undefined || Array.isArray(receipt.platformIssues) && receipt.platformIssues.every(issue=>issue?.status==='done'))
    && actions.every(a=>a.status==='confirmed' && isTrustedVerificationEvidence(a)
      && isBoundExternalAction({id:receipt.taskId,scopeId:'ws:'+ev.targetSlug},a));
  return {eventIds:[ev.id],status:done?'verified':'needs_check',settlementReason:done?'scheduled_execution_completed':'scheduled_execution_unverified',
    ...(done?{}:{error:'本次触发执行尚未取得明确完成结果或可信外部回执'})};
}
