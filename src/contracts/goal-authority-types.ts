export type OperationRisk='low'|'medium'|'high'|'critical';
export type GoalAuthorizationMode='automatic'|'notify'|'approve'|'deny';
export interface GoalAuthorizationRule{id:string;capability:string;target:string;maxRisk:OperationRisk;mode:GoalAuthorizationMode}
export interface GoalAuthorization{id:string;revision:number;goalId:string;goalRevision:number;validFrom:number;validUntil:number;revokedAt:number|null;rules:readonly GoalAuthorizationRule[]}
export interface TaskAuthorization{id:string;rootId:string;rootRevision:number;goalId:string;goalRevision:number;runId:string;taskId:string;ruleIds:readonly string[];maxRisk:OperationRisk;validUntil:number;revokedAt:number|null}
export interface VerifiedGoalOperation{adapterId:string;capability:string;target:string;argumentDigest:string;risk:OperationRisk;effect:'read'|'write';verified:boolean;systemBoundary:'permitted'|'blocked';reviewPreview?:string}
export type GoalApprovalState='pending'|'approved'|'rejected'|'expired'|'cancelled';
export interface GoalApproval{id:string;taskId:string;operationKey:string;operation:VerifiedGoalOperation;state:GoalApprovalState;expiresAt:number;usedAt:number|null}
export interface GoalOperationRequest{taskAuthorizationId:string;attemptId:string;leaseToken:string;logicalActionKey:string;operation:VerifiedGoalOperation;now:number}
export interface GoalOperationAdmission{admitted:boolean;reason:string;approvalId?:string;actionId?:string;notice?:boolean}
export interface GoalEffectProof{state:'unknown'|'confirmed'|'failed_safe';evidenceRef:string}
