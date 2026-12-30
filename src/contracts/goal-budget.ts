import type {GoalModelResult,RecoveryMode} from './goal-execution-provider.js';
export interface GoalBudgetPolicy{maxModelSteps:number;maxGeneratedTokens:number;maxWallMs:number}
export interface GoalBudgetScope{goalId:string;revision:number;key:string;policy?:GoalBudgetPolicy}
export interface GoalBudgetUsage{policy:GoalBudgetPolicy;version:number;startedAt:number;chargedSteps:number;chargedGeneratedTokens:number;knownInputTokens:number;unknownUsage:number}
export const DEFAULT_GOAL_BUDGET:GoalBudgetPolicy={maxModelSteps:256,maxGeneratedTokens:1048576,maxWallMs:86400000};
export const WORKER_MODEL_LIMITS={steps:8,outputTokens:4096,toolCalls:24};
export const REQUIRED_EVIDENCE_TOOL_RESERVE=4;
export const COLLECT_EVIDENCE_TOOL_LIMIT=8;
export const REVISE_OUTPUT_TOOL_LIMIT=0;
export const MAX_AUTO_RECOVERY_ROUNDS=2;
export const NO_PROGRESS_REPEAT_READ_LIMIT=2;
export const COORDINATOR_MODEL_LIMITS={steps:1,outputTokens:8192,toolCalls:0};
export function workerLimitsForRecovery(mode?:RecoveryMode|null):{steps:number;outputTokens:number;toolCalls:number;reservedToolCalls:number}{
  if(mode==='collect_evidence')return {steps:6,outputTokens:4096,toolCalls:COLLECT_EVIDENCE_TOOL_LIMIT,reservedToolCalls:2};
  if(mode==='revise_output')return {steps:4,outputTokens:4096,toolCalls:REVISE_OUTPUT_TOOL_LIMIT,reservedToolCalls:0};
  return {...WORKER_MODEL_LIMITS,reservedToolCalls:REQUIRED_EVIDENCE_TOOL_RESERVE};
}
export class GoalBudgetExceededError extends Error{constructor(){super('Goal budget exhausted');this.name='GoalBudgetExceededError';}}
export function validGoalBudget(p:GoalBudgetPolicy){
  return !!p&&Number.isSafeInteger(p.maxModelSteps)&&p.maxModelSteps>0&&p.maxModelSteps<=4096&&Number.isSafeInteger(p.maxGeneratedTokens)&&p.maxGeneratedTokens>0&&p.maxGeneratedTokens<=16777216&&Number.isSafeInteger(p.maxWallMs)&&p.maxWallMs>=1000&&p.maxWallMs<=2592000000;
}
export interface GoalBudgetLedger{
  reserve(scope:GoalBudgetScope,id:string,kind:'worker'|'planner'|'verifier',steps:number,generated:number,now:number):boolean;
  settle(id:string,result:GoalModelResult):boolean;
}
