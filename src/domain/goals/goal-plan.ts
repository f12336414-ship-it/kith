import type {GoalDefinition,GoalTaskSpec} from '../../contracts/goal-runtime-types.js';
import {riskLevel} from './goal-authority.js';
import {validGoalBudget} from '../../contracts/goal-budget.js';
const id=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const cap=/^[a-z][a-z0-9_.-]{0,127}$/;
const text=(s:unknown,max=6000):s is string=>typeof s==='string'&&!!s.trim()&&s.length<=max;
const list=(v:readonly string[],max:number,predicate:(s:string)=>boolean)=>Array.isArray(v)&&v.length<=max&&new Set(v).size===v.length&&v.every(predicate);
export function validateGoal(g:GoalDefinition){
  if(!g||g.executionScope!==undefined||!id.test(g.id)||!['once','recurring'].includes(g.kind)||!text(g.title,200)||!text(g.objective)||
    !list(g.acceptance,16,x=>text(x,1000))||!g.acceptance.length||!list(g.constraints,32,x=>text(x,1000))||
    g.authorizationRef!==null&&!text(g.authorizationRef,256)||g.requiredCapabilities&&!list(g.requiredCapabilities,32,x=>cap.test(x))||
    g.budget!==undefined&&!validGoalBudget(g.budget)||g.maxTasksPerRun!==undefined&&(!Number.isSafeInteger(g.maxTasksPerRun)||g.maxTasksPerRun<1||g.maxTasksPerRun>64))throw Error('Invalid Goal definition');
  if(g.authorizationProposal!==undefined&&(!Array.isArray(g.authorizationProposal)||g.authorizationProposal.length>32||new Set(g.authorizationProposal.map(r=>r.id)).size!==g.authorizationProposal.length||g.authorizationProposal.some(r=>!id.test(r.id)||!cap.test(r.capability)||!text(r.target,2048)||riskLevel(r.maxRisk)<0||r.targetMatch!==undefined&&!['exact','origin'].includes(r.targetMatch)||!['automatic','notify','approve','deny'].includes(r.mode))))throw Error('Invalid suggested Goal authorization scope');
  if(g.kind==='once'&&g.triggerSpec!==null||g.kind==='recurring'&&(!g.triggerSpec?.length||g.triggerSpec.length>16))throw Error('Invalid trigger lifecycle');
  const keys=new Set<string>();
  for(const t of g.triggerSpec??[]){
    if(!id.test(t.id)||keys.has(t.id)||!['queue','skip'].includes(t.overlap))throw Error('Invalid trigger identity');
    keys.add(t.id);
    if(t.scope&&(!text(t.scope.objective)||!list(t.scope.acceptance,16,x=>text(x,1000))||!t.scope.acceptance.length||!list(t.scope.requiredCapabilities,32,x=>cap.test(x))||!t.scope.requiredCapabilities.length||t.scope.requiredCapabilities.some(c=>!g.requiredCapabilities?.includes(c))||'objective' in t&&t.objective!==undefined&&t.scope.objective!==t.objective))throw Error('Invalid trigger goal scope');
    const targets=t.scope?.authorizationTargets;
    if(targets!==undefined&&(!Array.isArray(targets)||targets.length>32||new Set(targets.map(r=>JSON.stringify([r.capability,r.target,r.targetMatch??'exact']))).size!==targets.length||
      targets.some(r=>!r||!cap.test(r.capability)||!t.scope?.requiredCapabilities.includes(r.capability)||!text(r.target,2048)||r.targetMatch!==undefined&&!['exact','origin'].includes(r.targetMatch))))throw Error('Invalid trigger authorization targets');
    if(t.kind==='manual')continue;
    if(t.kind==='event'){if(!text(t.eventType,128)||!text(t.sourceId,256))throw Error('Invalid event source');continue;}
    if(t.objective!==undefined&&!text(t.objective))throw Error('Invalid trigger objective');
    if(!Number.isSafeInteger(t.startAt)||t.startAt<0)throw Error('Invalid schedule start');
    if(t.kind==='interval'&&(!Number.isSafeInteger(t.intervalMs)||t.intervalMs<60000))throw Error('Invalid interval');
    if(t.kind==='daily'){
      if(!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(t.scheduleLocalTime))throw Error('Invalid daily time');
      new Intl.DateTimeFormat('en-US',{timeZone:t.scheduleTimeZone});
    }
    if(t.kind!=='interval'&&t.kind!=='daily')throw Error('Unknown trigger kind');
  }
}
export function validateGoalPlan(tasks:readonly GoalTaskSpec[],max=32){
  const evidenceKinds=['structured_data','screenshot','link_list','text_report','action_receipt','read_receipt','custom'];
  const freshnessValues=['any','same_business_day','current_attempt'];
  if(!Array.isArray(tasks)||!tasks.length||tasks.length>max)throw Error('Invalid task count');
  const byKey=new Map<string,GoalTaskSpec>();
  for(const t of tasks){
    if(!id.test(t.key)||byKey.has(t.key)||!text(t.objective)||!list(t.acceptance,16,x=>text(x,1000))||!t.acceptance.length||
      !list(t.capabilities,16,x=>cap.test(x))||!t.capabilities.length||!list(t.dependsOn,32,x=>id.test(x))||
      !['read_only','possible_write'].includes(t.effectRisk)||!Number.isSafeInteger(t.maxAttempts)||t.maxAttempts<1||t.maxAttempts>3||
      t.outputs&&!list(t.outputs,8,x=>id.test(x))||t.inputs&&(!Array.isArray(t.inputs)||t.inputs.length>16||new Set(t.inputs.map((i:{taskKey:string;artifactKey:string})=>i.taskKey+'\0'+i.artifactKey)).size!==t.inputs.length)||
      t.maxRecoveryRounds!==undefined&&(!Number.isSafeInteger(t.maxRecoveryRounds)||t.maxRecoveryRounds<0||t.maxRecoveryRounds>2))throw Error('Invalid task spec');
    if(t.evidenceRequirements!==undefined){
      const reqs=t.evidenceRequirements;
      if(!Array.isArray(reqs)||reqs.length>16||new Set(reqs.map(r=>r?.id)).size!==reqs.length)throw Error('Invalid evidence requirements');
      for(const r of reqs){
        if(!r||!id.test(r.id)||!evidenceKinds.includes(r.kind)||!text(r.label,200)||typeof r.required!=='boolean'||
          r.capability!==undefined&&!cap.test(r.capability)||r.freshness!==undefined&&!freshnessValues.includes(r.freshness)||
          r.minItems!==undefined&&(!Number.isSafeInteger(r.minItems)||r.minItems<1||r.minItems>1000)||
          r.hint!==undefined&&!text(r.hint,500))throw Error('Invalid evidence requirement');
      }
    }
    byKey.set(t.key,t);
  }
  const done=new Set<string>(),visiting=new Set<string>();
  const visit=(key:string)=>{
    if(done.has(key))return;
    if(visiting.has(key))throw Error('Cyclic task dependency');
    const task=byKey.get(key);
    if(!task)throw Error('Unknown dependency');
    visiting.add(key);
    for(const dep of task.dependsOn)visit(dep);
    for(const input of task.inputs??[])if(!task.dependsOn.includes(input.taskKey)||!byKey.get(input.taskKey)?.outputs?.includes(input.artifactKey))throw Error('Undeclared artifact dependency');
    visiting.delete(key);
    done.add(key);
  };
  for(const t of tasks)visit(t.key);
}
