import type {GoalSourceEvent} from './goal-event-trigger.js';
import type {GoalDefinition,GoalOccurrence,GoalRunSnapshot,GoalTaskSpec,GoalAttempt,GoalTaskSnapshot} from './goal-runtime-types.js';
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
  verificationStatus?(runId:string):readonly {subject:'task'|'run';id:string;state:string;reason:string|null}[];
  wakeVerification(subject:'task'|'run',id:string,now:number):boolean;
}
export interface GoalOccurrencePlanInput{occurrence:GoalOccurrence;definition:GoalDefinition;event?:GoalSourceEvent|null;signal:AbortSignal}
