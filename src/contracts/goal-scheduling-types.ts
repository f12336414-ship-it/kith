import type {GoalSourceEvent} from './goal-event-trigger.js';
import type {EvidenceKind,EvidenceRequirement,RecoveryMode,VerificationDecision,VerificationIssue,VerificationIssueCode,VerificationVerdict} from './goal-execution-provider.js';
import type {GoalDefinition,GoalOccurrence,GoalRunSnapshot,GoalTaskSpec,GoalAttempt,GoalTaskSnapshot} from './goal-runtime-types.js';
export type {EvidenceKind,EvidenceRequirement,RecoveryMode,VerificationDecision,VerificationIssue,VerificationIssueCode,VerificationVerdict};
export interface RecoveryRequest{
  taskId:string;expectedAttemptId:string;mode:RecoveryMode;requestKey:string;
  issues:readonly VerificationIssue[];reason:string;
  allowedCapabilities?:readonly string[];feedback?:string;source?:'auto'|'manual';
}
export interface RecoveryRecord{
  id:string;taskId:string;fromAttemptId:string;toAttemptId:string|null;mode:RecoveryMode;
  source:'auto'|'manual';requestKey:string;issues:readonly VerificationIssue[];reason:string;
  progressFingerprint:string|null;state:'pending'|'dispatched'|'stopped_no_progress'|'rejected';createdAt:number;
}
export interface VerificationHistoryEntry{
  id:string;subject:'task'|'run';subjectId:string;runId:string;attemptId:string|null;
  verdict:VerificationVerdict;decision:VerificationDecision;reason:string;at:number;
}
export interface GoalPlanClaim {occurrence:GoalOccurrence;token:string;tasks:readonly GoalTaskSpec[]|null}
export interface GoalVerificationClaim {subject:'task'|'run';id:string;runId:string;attemptId:string|null;token:string}
export interface GoalVerificationInput {claim:GoalVerificationClaim;run:GoalRunSnapshot;task?:GoalTaskSnapshot;attempt?:GoalAttempt;signal:AbortSignal}
export interface GoalSchedulingPort{
  cursor(goalId:string,revision:number,triggerId:string):number|null;
  advanceCursor(goalId:string,revision:number,triggerId:string,previous:number|null,next:number):boolean;
  claimPlan(now:number,leaseMs:number):GoalPlanClaim|null;
  settlePlan(claim:GoalPlanClaim,tasks:readonly GoalTaskSpec[]|null,reason:string,now:number):boolean;
  blockedPlans(limit:number):readonly GoalOccurrence[];wakePlan(goalId:string,key:string):boolean;
  /** Requeue only the exact transient pre-prompt provider blockers after host health recovery. */
  wakeProviderWaits(now:number):number;
  runnableTasks(limit:number):readonly {taskId:string;runId:string}[];
  claimVerification(subject:'task'|'run',now:number,leaseMs:number):GoalVerificationClaim|null;
  settleVerification(claim:GoalVerificationClaim,accepted:boolean,reason:string,now:number):boolean;
  recordVerificationDecision?(claim:GoalVerificationClaim,decision:VerificationDecision,now:number):boolean;
  verificationHistory?(runId:string):readonly VerificationHistoryEntry[];
  verificationStatus?(runId:string):readonly {subject:'task'|'run';id:string;state:string;reason:string|null}[];
  wakeVerification(subject:'task'|'run',id:string,now:number):boolean;
}
export interface GoalOccurrencePlanInput{occurrence:GoalOccurrence;definition:GoalDefinition;event?:GoalSourceEvent|null;signal:AbortSignal}
