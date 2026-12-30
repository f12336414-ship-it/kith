import {goalRuleMatches,type GoalAuthorizationRule,type VerifiedGoalOperation} from './goal-authority-types.js';
import type {GoalBudgetPolicy} from './goal-budget.js';
import type {GoalWorkerRegistration} from './goal-capability-types.js';
import type {EvidenceRequirement,RecoveryMode,VerificationIssue} from './goal-execution-provider.js';
export type GoalKind='once'|'recurring';
export type GoalState='active'|'paused'|'completed'|'archived';
export type GoalRunState='active'|'verifying'|'succeeded'|'failed'|'cancelled';
export type GoalRunMode='running'|'paused'|'cancelling';
export type GoalTaskState='waiting'|'ready'|'running'|'verifying'|'succeeded'|'failed'|'cancelled';
export type AttemptState='running'|'ended'|'interrupted'|'suspended';
export type EffectRisk='read_only'|'possible_write';
export type GoalBlocker='dependencies'|'execution_stopping'|'effect_unverified'|'approval'|'authorization'|'authorization_missing'|'capability'|'provider'|'budget'|'human_review'|null;
export type GoalTriggerTarget=Pick<GoalAuthorizationRule,'capability'|'target'|'targetMatch'>;
export interface GoalTriggerScope{objective:string;acceptance:readonly string[];requiredCapabilities:readonly string[];authorizationTargets?:readonly GoalTriggerTarget[]}
export type GoalTriggerSpec=
  |{id:string;kind:'manual';scope?:GoalTriggerScope;overlap:'queue'|'skip'}
  |{id:string;kind:'interval';startAt:number;intervalMs:number;objective?:string;scope?:GoalTriggerScope;overlap:'queue'|'skip'}
  |{id:string;kind:'daily';startAt:number;scheduleLocalTime:string;scheduleTimeZone:string;objective?:string;scope?:GoalTriggerScope;overlap:'queue'|'skip'}
  |{id:string;kind:'event';eventType:string;sourceId:string;scope?:GoalTriggerScope;overlap:'queue'|'skip'};
export interface GoalDefinition{
  id:string;kind:GoalKind;title:string;objective:string;acceptance:readonly string[];constraints:readonly string[];
  authorizationRef:string|null;authorizationProposal?:readonly GoalAuthorizationRule[];triggerSpec:readonly GoalTriggerSpec[]|null;requiredCapabilities?:readonly string[];
  maxTasksPerRun?:number;budget?:GoalBudgetPolicy;
  /** Runtime-only immutable selected scope; owner Goal definitions may not supply this. */
  executionScope?:GoalTriggerScope;
}
export function scopeGoalForTrigger(goal:GoalDefinition,triggerId:string):GoalDefinition{
  if(goal.executionScope)return goal;
  const scope=goal.triggerSpec?.find(t=>t.id===triggerId)?.scope;
  return scope?{...goal,objective:scope.objective,acceptance:scope.acceptance,requiredCapabilities:scope.requiredCapabilities,executionScope:scope}:goal;
}
/** An explicit scope is a ceiling. Only generic pure computation is always permitted. */
export function capabilityInGoalScope(g:GoalDefinition,capability:string){
  return !g.executionScope||capability==='goal.compute'||g.executionScope.requiredCapabilities.includes(capability);
}
const scopeRule=(t:GoalTriggerTarget):GoalAuthorizationRule=>({...t,id:'trigger-scope',mode:'automatic',maxRisk:'critical'});
const readProbe=(t:GoalTriggerTarget):VerifiedGoalOperation=>({adapterId:'scope',capability:t.capability,target:t.target,argumentDigest:'',risk:'low',effect:'read',verified:true,systemBoundary:'permitted'});
/** This tests intersection only. Concrete actions must independently satisfy operationInGoalScope. */
export function ruleInGoalScope(g:GoalDefinition,rule:GoalAuthorizationRule){
  if(!g.executionScope)return true;
  if(!capabilityInGoalScope(g,rule.capability))return false;
  return !!g.executionScope.authorizationTargets?.some(t=>t.capability===rule.capability&&(
    rule.targetMatch==='origin'&&t.targetMatch==='origin'?rule.target.replace(/\/$/,'')===t.target.replace(/\/$/,''):
    rule.targetMatch==='origin'?goalRuleMatches(rule,readProbe(t)):goalRuleMatches(scopeRule(t),readProbe(rule))));
}
export function operationInGoalScope(g:GoalDefinition,operation:VerifiedGoalOperation){
  return !g.executionScope||capabilityInGoalScope(g,operation.capability)&&!!g.executionScope.authorizationTargets?.some(t=>goalRuleMatches(scopeRule(t),operation));
}
export interface GoalRecord{definition:GoalDefinition;revision:number;state:GoalState}
export interface GoalTaskSpec{
  key:string;objective:string;acceptance:readonly string[];capabilities:readonly string[];
  dependsOn:readonly string[];effectRisk:EffectRisk;maxAttempts:number;
  outputs?:readonly string[];inputs?:readonly {taskKey:string;artifactKey:string}[];
  evidenceRequirements?:readonly EvidenceRequirement[];maxRecoveryRounds?:number;
}
export interface GoalTaskSnapshot extends GoalTaskSpec{
  id:string;runId:string;state:GoalTaskState;blocker:GoalBlocker;acceptedEvidence:string|null;
  attemptCount:number;failedAttempts:number;
  recoveryCount?:number;recoveryMode?:RecoveryMode|null;repairFeedback?:string|null;
  repairCapabilities?:readonly string[]|null;repairIssues?:readonly VerificationIssue[]|null;
  progressFingerprint?:string|null;lastRecoveryKey?:string|null;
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
 |{type:'recovery_requested';mode:'collect_evidence'|'revise_output';count:number;feedback:string;capabilities:readonly string[];issues:readonly VerificationIssue[];progressFingerprint:string|null;requestKey:string;manual?:boolean}
 |{type:'recovery_blocked';reason:string}
 |{type:'reconcile_requested'}
 |{type:'human_review_required'}
 |{type:'human_review_resolved';action:'reverify'|'collect_evidence'|'revise_output'|'retry_step'|'cancel';feedback?:string;capabilities?:readonly string[];requestKey:string}
 |{type:'cancelled';allowUnverifiedEffect?:boolean};
export type GoalTaskReducer=(task:GoalTaskSnapshot,event:GoalTaskEvent)=>GoalTaskSnapshot;
export interface GoalClaim {attempt:GoalAttempt;task:GoalTaskSnapshot;worker:GoalWorkerRegistration}
