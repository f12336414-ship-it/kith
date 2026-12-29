import type {GoalModelResult} from './goal-execution-provider.js';
export interface GoalBudgetPolicy{maxModelSteps:number;maxGeneratedTokens:number;maxWallMs:number}
export interface GoalBudgetScope{goalId:string;revision:number;key:string;policy?:GoalBudgetPolicy}
export interface GoalBudgetUsage{policy:GoalBudgetPolicy;version:number;startedAt:number;chargedSteps:number;chargedGeneratedTokens:number;knownInputTokens:number;unknownUsage:number}
export const DEFAULT_GOAL_BUDGET:GoalBudgetPolicy={maxModelSteps:256,maxGeneratedTokens:1048576,maxWallMs:86400000};
export const WORKER_MODEL_LIMITS={steps:8,outputTokens:4096,toolCalls:24};
export const COORDINATOR_MODEL_LIMITS={steps:1,outputTokens:8192,toolCalls:0};
export class GoalBudgetExceededError extends Error{constructor(){super('Goal budget exhausted');this.name='GoalBudgetExceededError';}}
export function validGoalBudget(p:GoalBudgetPolicy){
  return !!p&&Number.isSafeInteger(p.maxModelSteps)&&p.maxModelSteps>0&&p.maxModelSteps<=4096&&Number.isSafeInteger(p.maxGeneratedTokens)&&p.maxGeneratedTokens>0&&p.maxGeneratedTokens<=16777216&&Number.isSafeInteger(p.maxWallMs)&&p.maxWallMs>=1000&&p.maxWallMs<=2592000000;
}
export interface GoalBudgetLedger{
  reserve(scope:GoalBudgetScope,id:string,kind:'worker'|'planner'|'verifier',steps:number,generated:number,now:number):boolean;
  settle(id:string,result:GoalModelResult):boolean;
}
