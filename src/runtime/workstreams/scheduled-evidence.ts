import type { EventInboxRecord, EventResolutionOp } from '../../contracts/monitoring-types.js';
import type { ExternalActionRecord } from '../../contracts/external-action-types.js';
import type { TaskReceipt } from '../../contracts/types.js';
import { isTrustedActionEvidence } from '../tasks/external-action-guard.js';

/** A scheduler occurrence records completion of a task slice, not proof of a
 * particular external business action. Unknown/untrusted external receipts still block it. */
export function scheduledExecutionOp(ev: EventInboxRecord, actions: readonly ExternalActionRecord[], receipt: TaskReceipt): EventResolutionOp {
  const done=receipt.status==='done' && receipt.reportedOutcome?.status==='completed'
    && actions.every(a=>a.status==='confirmed'&&isTrustedActionEvidence(a));
  return {eventIds:[ev.id],status:done?'verified':'needs_check',settlementReason:done?'scheduled_execution_completed':'scheduled_execution_unverified',
    ...(done?{}:{error:'本次触发执行尚未取得明确完成结果或可信外部回执'})};
}
