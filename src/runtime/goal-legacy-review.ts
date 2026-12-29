import type {GoalDefinition,GoalRecord,GoalTriggerSpec} from '../contracts/goal-runtime-types.js';
import type {GoalAuthorizationRule} from '../contracts/goal-authority-types.js';
import type {GoalProviderSession} from '../contracts/goal-execution-provider.js';
interface Options{
  goal(id:string):GoalRecord|null;legacy(id:string):{metadata:unknown;history:unknown;sourceTable?:string;originalState?:string}|null;
  open():GoalProviderSession;capabilities():readonly string[];
  resources():readonly {capability:string;target:string;label:string}[];
  revise(goal:GoalDefinition,revision:number):number|null;sanitize(text:string):string;now:()=>number;
}
/** Reconcile a paused imported goal in-place. Review cannot dispatch, mutate an account or grant authority. */
export class GoalLegacyReview{
  constructor(private readonly d:Options){}
  async prepare(id:string,revision:number){
    const g=this.d.goal(id),legacy=this.d.legacy(id);
    if(!g||!legacy||g.revision!==revision||g.state!=='paused'||legacy.sourceTable==='missions'&&['done','completed','archived','cancelled'].includes(legacy.originalState??''))return false;
    const caps=this.d.capabilities(),resources=this.d.resources(),provider=this.d.open(),signal=AbortSignal.timeout(45000);
    let output:unknown;
    try{
      const prompt='Review this imported paused legacy Kith Goal in-place. Do not execute or authorize anything. Preserve the original objective, type, exact verified scheduled objectives, and constraints. Never claim old history is a new result. Return strict JSON {acceptance:["observable criterion"],capabilities:["exact verified capability or capability.unresolved"],authorizationTargets:[{capability,target,maxRisk:"low"|"medium"|"high"|"critical",mode:"automatic"|"notify"|"approve",targetMatch:"exact"|"origin"}]}. Every capability necessary for the actual owner goal must be represented. If a required capability or action is not available, include capability.unresolved. Propose only exact known resource targets.\n'+this.d.sanitize(JSON.stringify({definition:g.definition,legacyMetadata:legacy.metadata,capabilities:caps,resources}));
      const r=await provider.prompt(prompt,[],{steps:2,outputTokens:2048,toolCalls:0},signal);
      if(!['stop','end_turn'].includes(r.stopReason)||r.toolCalls!==0)return false;
      output=JSON.parse(r.text);
    }finally{if(!(await provider.stop()).confirmed)throw Error('Legacy review provider stop unverified');}
    const v=output as {acceptance?:unknown[];capabilities?:unknown[];authorizationTargets?:GoalAuthorizationRule[]};
    if(!Array.isArray(v?.acceptance)||!v.acceptance.length||v.acceptance.length>16||v.acceptance.some(x=>typeof x!=='string'||!x.trim()||x.length>1000)||!Array.isArray(v.capabilities)||!v.capabilities.length||v.capabilities.length>32)return false;
    const required=[...new Set(v.capabilities.map(x=>typeof x==='string'&&caps.includes(x)?x:'capability.unresolved'))];
    const proposals:GoalAuthorizationRule[]=Array.isArray(v.authorizationTargets)?v.authorizationTargets.filter(r=>r&&required.includes(r.capability)&&resources.some(t=>t.capability===r.capability&&t.target===r.target)&&['low','medium','high','critical'].includes(r.maxRisk)&&['automatic','notify','approve'].includes(r.mode)).slice(0,32).map((r,i)=>({id:'legacy-rule-'+i,capability:r.capability,target:r.target,targetMatch:r.targetMatch==='origin'&&['browser.read','browser.screenshot'].includes(r.capability)?'origin':'exact',mode:r.maxRisk==='critical'?'approve':r.mode,maxRisk:r.maxRisk})):[];
    const external=required.filter(c=>c!=='goal.compute'&&!c.startsWith('goal.compute.'));
    const nonScheduled=(legacy.metadata as {plans?:{kind?:string;status?:string}[]}|null)?.plans?.some(p=>p.status==='active'&&p.kind!=='scheduled_task');
    if(external.some(c=>!proposals.some(r=>r.capability===c))||nonScheduled)if(!required.includes('capability.unresolved')){if(required.length>=32)required.pop();required.push('capability.unresolved');}
    const now=this.d.now();
    const triggers=g.definition.triggerSpec?.map(t=>{
      if(t.kind==='interval')return {...t,startAt:Math.max(t.startAt,now+t.intervalMs)};
      if(t.kind==='daily')return {...t,startAt:Math.max(t.startAt,now)};
      return t;
    }) as readonly GoalTriggerSpec[]|undefined;
    return this.d.revise({...g.definition,constraints:g.definition.constraints.map(c=>c==='迁移后默认暂停；不得自动重放或沿用旧授权。'?'不得重放旧执行；新运行必须遵守重新核实的授权。':c),acceptance:v.acceptance.map(x=>this.d.sanitize(String(x))),requiredCapabilities:required,authorizationProposal:proposals,authorizationRef:required.some(c=>c!=='goal.compute'&&!c.startsWith('goal.compute.'))?g.definition.authorizationRef??'authorization:'+id:null,triggerSpec:triggers??null},revision)!==null;
  }
}
