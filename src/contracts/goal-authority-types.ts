export const GOAL_AUTHORIZATION_UNTIL_REVOKED=253402300799999;
export type OperationRisk='low'|'medium'|'high'|'critical';
export type GoalAuthorizationMode='automatic'|'notify'|'approve'|'deny';
export interface GoalAuthorizationRule{id:string;capability:string;target:string;targetMatch?:'exact'|'origin';maxRisk:OperationRisk;mode:GoalAuthorizationMode}
export interface GoalAuthorization{id:string;revision:number;goalId:string;goalRevision:number;validFrom:number;validUntil:number;revokedAt:number|null;rules:readonly GoalAuthorizationRule[]}
export interface TaskAuthorization{id:string;rootId:string;rootRevision:number;goalId:string;goalRevision:number;runId:string;taskId:string;ruleIds:readonly string[];maxRisk:OperationRisk;validUntil:number;revokedAt:number|null}
export interface VerifiedGoalOperation{adapterId:string;capability:string;target:string;argumentDigest:string;risk:OperationRisk;effect:'read'|'write';verified:boolean;systemBoundary:'permitted'|'blocked';reviewPreview?:string}
export type GoalApprovalState='pending'|'approved'|'rejected'|'expired'|'cancelled';
export interface GoalApproval{id:string;taskId:string;operationKey:string;operation:VerifiedGoalOperation;state:GoalApprovalState;expiresAt:number;usedAt:number|null}
export interface GoalOperationRequest{taskAuthorizationId:string;attemptId:string;leaseToken:string;logicalActionKey:string;operation:VerifiedGoalOperation;now:number}
export interface GoalScopeRequest{id:string;taskId:string;attemptId:string;rootId:string;rootRevision:number;operation:VerifiedGoalOperation;state:'pending'|'approved'|'rejected'|'cancelled';createdAt:number}
export interface GoalOperationAdmission{admitted:boolean;reason:string;approvalId?:string;scopeRequestId?:string;actionId?:string;notice?:boolean}
export interface GoalEffectProof{state:'unknown'|'confirmed'|'failed_safe';evidenceRef:string}

/** Origin grants cover reads only; exact is the default for every existing rule. */
export function goalRuleMatches(rule:GoalAuthorizationRule,operation:VerifiedGoalOperation){
  if(rule.capability!==operation.capability)return false;
  if(rule.targetMatch!=='origin'){
    if(rule.target===operation.target)return true;
    try{const a=new URL(rule.target),b=new URL(operation.target);return ['http:','https:'].includes(a.protocol)&&!a.username&&!a.password&&!b.username&&!b.password&&a.href===b.href;}catch{return false;}
  }
  if(operation.effect!=='read'&&rule.mode!=='deny')return false;
  try{const scope=new URL(rule.target),target=new URL(operation.target);return !scope.username&&!scope.password&&!target.username&&!target.password&&['http:','https:'].includes(scope.protocol)&&scope.origin===rule.target.replace(/\/$/,'')&&scope.origin===target.origin;}catch{return false;}
}
