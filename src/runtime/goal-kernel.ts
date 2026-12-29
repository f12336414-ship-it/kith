import type {GoalRuntimePort} from '../contracts/goal-runtime-port.js';
import {capabilityInGoalScope,scopeGoalForTrigger,type GoalDefinition,type GoalTaskSpec} from '../contracts/goal-runtime-types.js';
import type {CapabilityCatalogSnapshot,GoalWorkerRegistrationInput} from '../contracts/goal-capability-types.js';
import {validateGoal,validateGoalPlan} from '../domain/goals/goal-plan.js';
import {materializeWorkerCapabilities,validateWorker} from '../domain/goals/worker-capabilities.js';
export class GoalKernel{
  constructor(readonly port:GoalRuntimePort){}
  createGoal(g:GoalDefinition){validateGoal(g);this.port.createGoal(g);}
  reviseGoal(g:GoalDefinition,revision:number){validateGoal(g);return this.port.reviseGoal(g,revision);}
  requestSchedule(g:GoalDefinition,revision:number,now:number){validateGoal(g);return this.port.requestSchedule?.(g,revision,now)??false;}
  trigger(id:string,key:string,tasks:readonly GoalTaskSpec[],now:number){
    const goal=this.port.getGoal(id);
    if(!goal)throw Error('Goal unavailable');
    const occurrence=this.port.listOccurrences(200).find(o=>o.goalId===id&&o.key===key),definition=scopeGoalForTrigger(goal.definition,occurrence?.triggerId??goal.definition.triggerSpec?.find(t=>t.kind==='manual')?.id??goal.definition.triggerSpec?.[0]?.id??'manual');
    validateGoalPlan(tasks,definition.maxTasksPerRun);
    if(tasks.some(t=>t.capabilities.some(c=>!capabilityInGoalScope(definition,c))))throw Error('Plan exceeds trigger capability scope');
    if(definition.requiredCapabilities?.some(c=>!tasks.some(t=>t.capabilities.includes(c))))throw Error('Plan lacks required capability');
    return this.port.startRun(id,key,tasks,now);
  }
  registerWorker(input:GoalWorkerRegistrationInput,catalog:CapabilityCatalogSnapshot,now:number,expectedRevision:string|null=null){
    const {bindings,...profile}=input;
    const worker={...profile,capabilities:materializeWorkerCapabilities(bindings,catalog.skills,catalog.mcp)};
    validateWorker(worker);
    return this.port.registerWorker(worker,now,expectedRevision);
  }
}
