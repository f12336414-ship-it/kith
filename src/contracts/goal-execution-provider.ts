import type {ModelPin} from './model-types.js';
import type {GoalAuthorizationRule,GoalEffectProof,VerifiedGoalOperation} from './goal-authority-types.js';
export interface GoalModelTool {name:string;description:string;inputSchema:Record<string,unknown>;invoke(args:Readonly<Record<string,unknown>>,signal:AbortSignal):Promise<unknown>}
export interface GoalModelResult{text:string;stopReason:string;modelSteps:number;toolCalls:number;inputTokens:number|null;outputTokens:number|null;durationMs:number}
export type GoalBrowserReadStatus='CONTENT_READY'|'PARTIAL_CONTENT'|'LOGIN_REQUIRED'|'EMPTY_CONFIRMED'|'TAB_NOT_FOUND'|'LOAD_TIMEOUT';
export type VerificationIssueCode='missing_evidence'|'stale_evidence'|'incomplete_output'|'quality_insufficient'|'effect_unknown'|'access_required'|'provider_unavailable'|'goal_conflict'|'budget_exhausted';
export type EvidenceKind='structured_data'|'screenshot'|'link_list'|'text_report'|'action_receipt'|'read_receipt'|'custom';
export interface EvidenceRequirement{
  id:string;kind:EvidenceKind;label:string;required:boolean;
  capability?:string;freshness?:'any'|'same_business_day'|'current_attempt';minItems?:number;hint?:string;
}
export interface VerificationIssue{
  criterionId:string;code:VerificationIssueCode;description:string;
  evidenceRefs:readonly string[];missingEvidence:readonly EvidenceRequirement[];
}
export type VerificationVerdict='accepted'|'rejected'|'inconclusive';
export interface VerificationDecision{
  verdict:VerificationVerdict;issues:readonly VerificationIssue[];summary:string;
  criteria?:readonly {index:number;passed:boolean;refs:readonly string[];reason:string}[];
}
export type RecoveryMode='reverify'|'collect_evidence'|'revise_output'|'reconcile_effect'|'wait_environment'|'human_review';
export interface GoalPromptLimits{steps:number;outputTokens:number;toolCalls:number;reservedToolCalls?:number;outputFormat?:'json-object'}
export interface GoalProviderSession{
  pin:ModelPin;
  prompt(text:string,tools:readonly GoalModelTool[],limits:GoalPromptLimits,signal:AbortSignal):Promise<GoalModelResult>;
  stop():Promise<{confirmed:boolean;evidence:string}>;
}
export interface GoalManagedAdapterTool{
  name:string;description:string;inputSchema:Record<string,unknown>;binding:{id:string;version:string};
  /** Host-trusted static target admission for dispatch; execution still requires the operation boundary. */
  acceptsTarget?(rule:Pick<GoalAuthorizationRule,'capability'|'target'|'targetMatch'>):boolean;
  classify(args:Readonly<Record<string,unknown>>):{operation:VerifiedGoalOperation;logicalActionKey:string}|null;
  call(args:Readonly<Record<string,unknown>>,signal:AbortSignal,confirm:()=>boolean,context?:{attemptId:string;taskId:string;leaseToken:string;canReadTarget?:(target:string)=>boolean;isTargetDenied?:(target:string)=>boolean;actionId?:string}):Promise<unknown>;
  matchesEffect?(operation:VerifiedGoalOperation):boolean;
  reconcileEffect?(operation:VerifiedGoalOperation,actionId:string,signal:AbortSignal,confirm:()=>boolean):Promise<GoalEffectProof>;
  verifyEffect?(args:Readonly<Record<string,unknown>>,result:unknown,signal:AbortSignal):Promise<GoalEffectProof>;
}
export interface GoalReadReceipt{
  attemptId:string;capability:string;bindingId:string;bindingVersion:string;target:string;result:string;
  argumentDigest?:string;risk?:VerifiedGoalOperation['risk'];at?:number;
  observedAt?:number;browserStatus?:GoalBrowserReadStatus;contentDigest?:string;truncated?:boolean;requirementIds?:readonly string[];
}
export interface GoalEvidenceFact{
  ref:string;kind:'observation'|'artifact'|'read_receipt'|'action_receipt'|'task_acceptance'|'execution_attestation';
  text:string;capability?:string;target?:string;actionPreview?:string;effectState?:'confirmed';
  observedAt?:number;observedAtIso?:string;browserStatus?:GoalBrowserReadStatus;contentDigest?:string;truncated?:boolean;requirementIds?:readonly string[];
}
export interface GoalEvidence{
  criteria:readonly string[];facts:readonly GoalEvidenceFact[];requiredCapabilities:readonly string[];requiresWrite:boolean;
  evidenceRequirements?:readonly EvidenceRequirement[];timeZone?:string;businessDate?:string;
}
