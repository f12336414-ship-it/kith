import type {ApprovalRecord} from '../../contracts/runtime-types.js';

export type PendingApproval = ApprovalRecord & {explanation?: {rule: string}};
export function mailApproval(row: PendingApproval): boolean {
  return row.explanation?.rule === 'mail' || row.toolName.trim().toLowerCase().endsWith('kith_send_email');
}
export function visibleApproval(row: PendingApproval, owner?: string) {
  if (owner || !mailApproval(row)) return row;
  const {id,taskId,toolName,status,createdAt} = row;
  return {id,taskId,toolName,status,createdAt};
}
