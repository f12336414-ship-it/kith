import type { ApprovalRecord } from '../../contracts/runtime-types.js';

export type PendingApproval = ApprovalRecord & {explanation?: {rule: string}};
export function visibleApproval(row: PendingApproval, owner?: string) {
  if (owner) return row;
  const {id,taskId,toolName,status,createdAt} = row;
  return {id,taskId,toolName,status,createdAt};
}
