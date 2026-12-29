import type {GoalAuthorizationRule} from './goal-authority-types.js';
import type {GoalBudgetPolicy} from './goal-budget.js';
import type {GoalWorkerRegistration} from './goal-capability-types.js';
export type GoalKind='once'|'recurring';
export type GoalState='active'|'paused'|'completed'|'archived';
export type GoalRunState='active'|'verifying'|'succeeded'|'failed'|'cancelled';
export type GoalRunMode='running'|'paused'|'cancelling';
export type GoalTaskState='waiting'|'ready'|'running'|'verifying'|'succeeded'|'failed'|'cancelled';
export type AttemptState='running'|'ended'|'interrupted'|'suspended';
export type EffectRisk='read_only'|'possible_write';
export type GoalBlocker='dependencies'|'execution_stopping'|'effect_unverified'|'approval'|'authorization'|'authorization_missing'|'capability'|'provider'|'budget'|null;
export interface GoalTriggerScope{objective:string;acceptance:readonly string[];requiredCapabilities:readonly string[]}
export type GoalTriggerSpec=
  |{id:string;kind:'manual';scope?:GoalTriggerScope;overlap:'queue'|'skip'}
  |{id:string;kind:'interval';startAt:number;intervalMs:number;objective?:string;scope?:GoalTriggerScope;overlap:'queue'|'skip'}
  |{id:string;kind:'daily';startAt:number;scheduleLocalTime:string;scheduleTimeZone:string;objective?:string;scope?:GoalTriggerScope;overlap:'queue'|'skip'}
  |{id:string;kind:'event';eventType:string;sourceId:string;scope?:GoalTriggerScope;overlap:'queue'|'skip'};
export interface GoalDefinition{
  id:string;kind:GoalKind;title:string;objective:string;acceptance:readonly string[];constraints:readonly string[];
  authorizationRef:string|null;authorizationProposal?:readonly GoalAuthorizationRule[];triggerSpec:readonly GoalTriggerSpec[]|null;requiredCapabilities?:readonly string[];
  maxTasksPerRun?:number;budget?:GoalBudgetPolicy;
}
export function scopeGoalForTrigger(goal:GoalDefinition,triggerId:string):GoalDefinition{
  const scope=goal.triggerSpec?.find(t=>t.id===triggerId)?.scope;
  return scope?{...goal,objective:scope.objective,acceptance:scope.acceptance,requiredCapabilities:scope.requiredCapabilities}:goal;
}
export interface GoalRecord{definition:GoalDefinition;revision:number;state:GoalState}
export interface GoalTaskSpec{
  key:string;objective:string;acceptance:readonly string[];capabilities:readonly string[];
  dependsOn:readonly string[];effectRisk:EffectRisk;maxAttempts:number;
  outputs?:readonly string[];inputs?:readonly {taskKey:string;artifactKey:string}[];
}
export interface GoalTaskSnapshot extends GoalTaskSpec{
  id:string;runId:string;state:GoalTaskState;blocker:GoalBlocker;acceptedEvidence:string|null;
  attemptCount:number;failedAttempts:number;
}
export interface GoalRunSnapshot{
  id:string;goalId:string;goalRevision:number;triggerKey:string;definition:GoalDefinition;
  state:GoalRunState;mode:GoalRunMode;controlRevision:number;acceptedEvidence:string|null;
}
export interface GoalAttempt{
  id:string;taskId:string;workerId:string;workerRevision:string;number:number;leaseToken:string;leaseUntil:number;
  state:AttemptState;stopEvidence:string|null;observation:string|null;effectResolution:'none'|'confirmed'|null;
  plannedStop:boolean;checkpointId:string|null;
}
export interface GoalOccurrence {goalId:string;goalRevision:number;key:string;at:number;triggerId:string;state:'queued'|'planning'|'blocked'|'dispatched'|'skipped';reason:string|null}
export interface GoalRuntimeEvent{seq:number;at:number;runId:string|null;subjectId:string;type:string;detail:unknown}
export type GoalTaskEvent=
 |{type:'dependencies_ready'}
 |{type:'dependency_failed'}
 |{type:'provider_blocked'}
 |{type:'provider_restored'}
 |{type:'capability_blocked'}
 |{type:'capability_restored'}
 |{type:'authorization_missing'}
 |{type:'budget_blocked'}
 |{type:'budget_extended'}
 |{type:'claimed'}
 |{type:'observed'}
 |{type:'interrupted'}
 |{type:'stopped';effect:'none'|'unknown'|'confirmed';planned:boolean;cancel:boolean}
 |{type:'collaboration_suspended'}
 |{type:'scope_suspended'}
 |{type:'suspended'}
 |{type:'approval_resolved';approved:boolean}
 |{type:'authorization_restored'}
 |{type:'effect_resolved';effect:'none'|'confirmed';cancel:boolean}
 |{type:'accepted';evidence:string}
 |{type:'rejected';evidence:string}
 |{type:'cancelled'};
export type GoalTaskReducer=(task:GoalTaskSnapshot,event:GoalTaskEvent)=>GoalTaskSnapshot;
export interface GoalClaim {attempt:GoalAttempt;task:GoalTaskSnapshot;worker:GoalWorkerRegistration}
