import type {GoalSandboxModelSelection} from './goal-sandbox-session-wiring.js';
import {validateGoalSandboxSelection} from './goal-sandbox-session-wiring.js';
import type {GoalSandboxRequirement} from '../domain/goals/goal-sandbox-policy.js';
import {GoalSandboxPreflightUnavailableError} from '../contracts/goal-provider-health.js';
export type GoalConfiguredModel=GoalSandboxModelSelection&{catalogRevision:number;capacity:number};
/** Persisted minimum comes from the owner-selected execution plane, never model-generated Task text. */
export function createGoalSandboxModelSelection(o:{model():GoalConfiguredModel;mainModel?():GoalConfiguredModel},policy:{accept(lane:'chat'|'task',requirement:GoalSandboxRequirement):boolean;get(lane:'chat'|'task'):{requirement:string}|null}){
  const checked=(c:GoalConfiguredModel,lane:'chat'|'task')=>{
    validateGoalSandboxSelection(c);
    if(!policy.accept(lane,c.sandboxRequirement??'controlled_api'))throw new GoalSandboxPreflightUnavailableError('sandbox_minimum_incompatible');
    return c;
  };
  const modelConfig=()=>checked(o.model(),'task');
  const auxiliaryConfig=(main=false)=>checked(main?o.mainModel?.()??o.model():o.model(),main?'chat':'task');
  const policyBlocked=(lane:'chat'|'task')=>{
    try{if(lane==='chat')auxiliaryConfig(true);else modelConfig();return null;}
    catch(e){return e instanceof GoalSandboxPreflightUnavailableError?{reason:e.reason,required:policy.get(lane)?.requirement??null}:null;}
  };
  return {modelConfig,auxiliaryConfig,policyBlocked};
}
