import type {SqliteGoalSkills} from '../adapters/storage/sqlite-goal-skills.js';
import {stagedSkillReviewFingerprint,type GoalSkillPool} from '../adapters/capabilities/goal-skill-pool.js';
import type {GoalMcpPoolEntry} from '../adapters/capabilities/goal-mcp-pool.js';
import type {GoalDiscoveryTicket} from '../contracts/goal-capability-discovery.js';
import type {GoalProviderSession} from '../contracts/goal-execution-provider.js';
import {GoalSkillEvaluator} from '../runtime/goal-skill-evaluator.js';
import {fingerprint,skillProfileKey,type GoalWorkerCatalogOptions} from './goal-worker-catalog.js';
export interface SkillReviewGuard{signal:AbortSignal;stillCurrent:()=>boolean}
interface Options{
  skills:SqliteGoalSkills;pool:GoalSkillPool;mcpPool():readonly GoalMcpPoolEntry[];
  model():ReturnType<GoalWorkerCatalogOptions['model']>;harnessVersion:string;
  open():GoalProviderSession;refresh():unknown;canRun():boolean;now():number;
}
export function createGoalSkillEvaluationDriver(d:Options){
  const abort=new AbortController();
  let active:Promise<boolean>|undefined,nextPeriodic=0;
  async function evaluate(ticket?:GoalDiscoveryTicket,guard?:SkillReviewGuard){
    const config=d.model(),profile=skillProfileKey(config.pin,config.executionKind,config.executionImageId,config.sandboxProfile),mcp=d.mcpPool();
    if(ticket&&(ticket.proposal.profileKey!==profile||guard?.signal.aborted||guard&&!guard.stillCurrent()))return false;
    for(const e of d.pool.scan().filter(e=>e.fixtures.length>=5)){
      if(ticket&&!ticket.proposal.evidence.some(s=>s.kind==='skill'&&s.id===e.manifest.id&&s.version===e.manifest.version&&s.fixtureDigest===fingerprint(e.fixtures)))continue;
      const deps=e.manifest.requiresMcp.map(dep=>mcp.find(m=>m.manifest.id===dep.serviceId&&m.manifest.health==='available'&&m.manifest.tools.some(t=>t.name===dep.tool))?.manifest);
      if(deps.some(x=>!x))continue;
      const key=e.staged?stagedSkillReviewFingerprint(e,profile,d.harnessVersion,mcp.map(m=>m.manifest)):fingerprint([profile,e.fixtures,d.harnessVersion,deps]);
      if(!key||ticket&&ticket.proposal.evidence.some(s=>s.kind==='skill'&&s.id===e.manifest.id&&s.reviewFingerprint&&s.reviewFingerprint!==key))continue;
      const review=d.skills.profile(e.manifest.id,e.manifest.version,profile);
      if(!d.skills.profileReviewReasons(e.manifest.id,e.manifest.version,profile,key,d.now()).length){if(ticket)return false;continue;}
      let applied=false;
      try{
        const evaluation=await new GoalSkillEvaluator(d.open,d.now).evaluate({id:e.manifest.id,version:e.manifest.version,content:e.content,fixtures:e.fixtures},key,AbortSignal.any([abort.signal,AbortSignal.timeout(120000),...(guard?[guard.signal]:[])]));
        if(guard&&!guard.stillCurrent())return false;
        applied=d.skills.applyProfileEvaluation(e.manifest.id,e.manifest.version,profile,review?.revision??0,evaluation,e.staged===true);
      }catch{if(!abort.signal.aborted&&(!guard||!guard.signal.aborted&&guard.stillCurrent()))d.skills.deferProfile(e.manifest.id,e.manifest.version,profile,review?.revision??0,key,d.now());}
      d.refresh();return applied;
    }
    return false;
  }
  const canRun=()=>!active&&!abort.signal.aborted&&d.canRun();
  const launch=(ticket?:GoalDiscoveryTicket,guard?:SkillReviewGuard)=>{
    if(!canRun())return Promise.resolve(false);
    active=evaluate(ticket,guard).catch(()=>false).finally(()=>{active=undefined;});
    return active;
  };
  return {canRun,async evaluateExact(ticket:GoalDiscoveryTicket,guard?:SkillReviewGuard){return launch(ticket,guard);},
    kick(){if(canRun()&&d.now()>=nextPeriodic){nextPeriodic=d.now()+300000;void launch();}},
    async close(){abort.abort();await active;}};
}
