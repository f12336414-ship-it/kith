import type {GoalDiscoveryAction,GoalDiscoveryCatalog,GoalDiscoveryKey,GoalDiscoverySkill,GoalDiscoveryTicket} from '../contracts/goal-capability-discovery.js';
import type {GoalRuntimePort} from '../contracts/goal-runtime-port.js';
import type {SqliteGoalSkills} from '../adapters/storage/sqlite-goal-skills.js';
import type {GoalReviewedSkillSource} from '../adapters/capabilities/goal-reviewed-skill-source.js';
import {stagedSkillReviewAccepted,stagedSkillReviewFingerprint,type GoalSkillPool,type GoalSkillPoolEntry} from '../adapters/capabilities/goal-skill-pool.js';
import {SqliteGoalCapabilityDiscovery} from '../adapters/storage/sqlite-goal-capability-discovery.js';
import {materializeWorkerCapabilities} from '../domain/goals/worker-capabilities.js';
import {GoalCapabilityDiscovery,planGoalCapabilityDiscovery,uniqueGoalDiscoveryCatalog} from '../runtime/goal-capability-discovery.js';
import {fingerprint,sameSandboxProfile,skillProfileKey,type GoalWorkerCatalogOptions,type createGoalWorkerCatalog} from './goal-worker-catalog.js';

interface Options{
  db:ConstructorParameters<typeof SqliteGoalCapabilityDiscovery>[0];port:Pick<GoalRuntimePort,'workers'|'getGoal'>;catalog:Pick<ReturnType<typeof createGoalWorkerCatalog>,'current'|'resolveWorker'>;
  skills:Pick<SqliteGoalSkills,'get'|'profile'|'usable'>;pool:Pick<GoalSkillPool,'scan'>;model:GoalWorkerCatalogOptions['model'];
  mcpPool?:GoalWorkerCatalogOptions['mcpPool'];harnessVersion:string;stopped():boolean;now():number;
  refreshBindings():unknown;probeGateway?():unknown;evaluateExact(t:GoalDiscoveryTicket,guard?:{signal:AbortSignal;stillCurrent:()=>boolean}):Promise<boolean>;
  reviewedSource?:Pick<GoalReviewedSkillSource,'snapshot'|'stage'>;
  canEvaluate?():boolean;canProbe?():boolean;canRefresh?():boolean;onError?(code:string):void;
}
function snapshot(d:Options){
  const config=d.model(),profile=skillProfileKey(config.pin,config.executionKind,config.executionImageId,config.sandboxProfile),blueprints=d.catalog.current();
  const gateway=(d.mcpPool?.()??[]).map(e=>e.manifest),entries=d.pool.scan();
  // The real gateway snapshot supersedes old positive blueprints, including a service now removed/offline.
  const managed=new Set([...gateway.map(m=>m.id),...blueprints.filter(b=>b.id.startsWith('mcp:')).map(b=>b.id.slice(4))]);
  const reviewFingerprint=(e:GoalSkillPoolEntry)=>stagedSkillReviewFingerprint(e,profile,d.harnessVersion,gateway);
  const usable=(e:GoalSkillPoolEntry)=>d.skills.usable(e.manifest.id,e.manifest.version,profile)&&(!e.staged||stagedSkillReviewAccepted(reviewFingerprint(e),d.skills.profile(e.manifest.id,e.manifest.version,profile)));
  const liveSkills=new Map(entries.filter(usable).map(e=>[e.manifest.id,e.manifest.version]));
  const skillIds=new Set(blueprints.filter(b=>b.id.startsWith('skill:')).map(b=>b.id.slice(6)));
  const refs=blueprints.flatMap(b=>b.catalog.skills).filter(s=>!skillIds.has(s.id)||liveSkills.get(s.id)===s.version);
  const verified=uniqueGoalDiscoveryCatalog({skills:refs,mcp:[...blueprints.flatMap(b=>b.catalog.mcp).filter(m=>!managed.has(m.id)),...gateway]});
  const registered=new Set<string>();
  for(const {registration:w,state} of d.port.workers()){
    if(state!=='eligible'||w.lifecycle!=='permanent'||w.modelPin?.connectionId!==config.pin.connectionId||w.modelPin.version!==config.pin.version||w.modelPin.model!==config.pin.model||w.executionKind!==config.executionKind||w.executionImageId!==config.executionImageId||!sameSandboxProfile(w.sandboxProfile,config.sandboxProfile)||w.sandboxRequirement!==config.sandboxRequirement||!d.catalog.resolveWorker(w))continue;
    const actual=materializeWorkerCapabilities(w.capabilities.bindings,verified.skills,verified.mcp);
    if(!actual.unavailable.length)for(const c of actual.available)if(w.capabilities.available.includes(c))registered.add(c);
  }
  const skills:GoalDiscoverySkill[]=entries.map(e=>{
    const m=e.manifest,version=d.skills.get(m.id,m.version),p=d.skills.profile(m.id,m.version,profile);
    const expected=reviewFingerprint(e),current=!e.staged||!!expected&&p?.fingerprint===expected;
    const blocked=version?.state==='retired'||version?.state==='quarantined'||current&&p?.decision==='retire'||p?.decision==='quarantine';
    return {manifest:m,review:blocked?'excluded':usable(e)?'usable':'candidate',
      fixedFixtureIds:e.fixtures.map(f=>f.id),fixtureDigest:fingerprint(e.fixtures),...(expected?{reviewFingerprint:expected}:{})};
  });
  const view:GoalDiscoveryCatalog={registered:[...registered],verified,skills,profileKey:profile,approvedSources:d.reviewedSource?.snapshot()};
  return {view,entries,gateway,profile};
}
const empty:GoalDiscoveryCatalog={registered:[],verified:{skills:[],mcp:[]},skills:[]};
export function createGoalCapabilityDiscoveryDriver(d:Options){
  const journal=new SqliteGoalCapabilityDiscovery(d.db),service=new GoalCapabilityDiscovery(journal);
  let cursor:GoalDiscoveryKey|null=null,flight:Promise<void>|undefined,closed=false,executing=false;
  const shutdown=new AbortController();
  const live=(k:GoalDiscoveryKey)=>{
    const g=d.port.getGoal(k.goalId);
    return !closed&&!d.stopped()&&g?.state==='active'&&g.revision===k.goalRevision&&journal.wanted(k);
  };
  const allowed=(a:GoalDiscoveryAction|null)=>a==='evaluate_fixed_fixtures'?(d.canEvaluate?.()??true):
    a==='stage_local_skill'?!!d.reviewedSource:a==='probe_gateway_metadata'?!!d.probeGateway&&(d.canProbe?.()??true):a==='refresh_bindings'?(d.canRefresh?.()??true):false;
  function proof(t:GoalDiscoveryTicket,s:ReturnType<typeof snapshot>){
    const skill=t.proposal.evidence.find(e=>e.kind==='skill');
    const e=s.entries.find(e=>skill?.id===e.manifest.id&&skill.version===e.manifest.version&&skill.fixtureDigest===fingerprint(e.fixtures));
    if(!e||t.proposal.profileKey!==s.profile)return null;
    const deps=e.manifest.requiresMcp.map(dep=>s.gateway.find(m=>m.id===dep.serviceId&&m.health==='available'&&m.tools.some(t=>t.name===dep.tool)));
    if(deps.some(x=>!x))return null;
    const expected=e.staged?stagedSkillReviewFingerprint(e,s.profile,d.harnessVersion,s.gateway):fingerprint([s.profile,e.fixtures,d.harnessVersion,deps]),r=d.skills.profile(e.manifest.id,e.manifest.version,s.profile);
    if(!expected||skill?.reviewFingerprint&&skill.reviewFingerprint!==expected)return null;
    return r&&r.fingerprint===expected&&['promote','retain','retire','quarantine','insufficient'].includes(r.reason)?'trial:'+expected:null;
  }
  async function run(t:GoalDiscoveryTicket){
    if(!live(t.key)||journal.get(t.key)?.revision!==t.recordRevision)return;
    const before=snapshot(d);
    if(JSON.stringify(planGoalCapabilityDiscovery(t.key.capability,before.view))!==JSON.stringify(t.proposal)||!allowed(t.action))return;
    const stop=new AbortController(),signal=AbortSignal.any([shutdown.signal,stop.signal,AbortSignal.timeout(125000)]);
    const fenced=()=>live(t.key)&&journal.get(t.key)?.revision===t.recordRevision;
    const stillCurrent=()=>!signal.aborted&&fenced()&&JSON.stringify(planGoalCapabilityDiscovery(t.key.capability,snapshot(d).view))===JSON.stringify(t.proposal);
    const timer=setInterval(()=>{try{if(!fenced())stop.abort();}catch{stop.abort();}},1000).unref();
    try{
      if(t.action==='refresh_bindings')await d.refreshBindings();
      else if(t.action==='probe_gateway_metadata')await d.probeGateway?.();
      else if(t.action==='stage_local_skill'){
        const source=t.proposal.sources[0];
        if(source?.localCandidate&&stillCurrent()&&d.reviewedSource?.stage(source))await d.refreshBindings();
      }else if(!proof(t,before))await d.evaluateExact(t,{signal,stillCurrent});
    }catch{d.onError?.('goal_capability_discovery_dispatch');}finally{clearInterval(timer);}
    if(!live(t.key)){service.observe(t.key,empty,{now:d.now(),stopped:true});return;}
    const after=snapshot(d),plan=planGoalCapabilityDiscovery(t.key.capability,after.view);
    let receipt:string|null=null;
    if(t.action==='evaluate_fixed_fixtures')receipt=proof(t,after);
    else if(t.action==='stage_local_skill'){
      const source=t.proposal.sources[0],version=source?.localCandidate?.skillVersion;
      if(version&&after.entries.some(e=>e.manifest.id===source.itemId&&e.manifest.version===version&&!e.reviewed&&e.manifest.provides.includes(t.key.capability)))receipt='staged:'+version;
    }
    else if(plan.reason==='registered')receipt='registry:'+t.idempotencyKey;
    else if(t.action==='probe_gateway_metadata'){
      const down=t.proposal.evidence.filter(e=>e.kind==='mcp'&&e.status!=='available');
      if(down.length&&down.every(e=>after.gateway.some(m=>m.id===e.id&&m.version===e.version&&m.health==='available'&&m.tools.some(tool=>tool.name===e.tool))))receipt='gateway:'+t.idempotencyKey;
    }
    if(receipt)service.acknowledge(t,receipt,d.now());
    else service.retryableResult(t,'unverified:'+t.idempotencyKey,d.now());
    service.observe(t.key,after.view,{now:d.now(),stopped:false,allowDispatch:false});
  }
  async function cycle(){
    let rows=journal.demands(cursor,32);
    if(!rows.length&&cursor){cursor=null;rows=journal.demands(null,32);}
    let s:ReturnType<typeof snapshot>|undefined;
    for(const {key,active} of rows){
      if(closed)return;
      cursor=key;
      if(!active||d.stopped()){
        if(journal.get(key))service.observe(key,empty,{now:d.now(),stopped:true});
        continue;
      }
      s??=snapshot(d);
      if(s.view.registered.includes(key.capability)&&!journal.get(key))continue;
      const reason=planGoalCapabilityDiscovery(key.capability,s.view);
      const {ticket}=service.observe(key,s.view,{now:d.now(),stopped:false,allowDispatch:allowed(reason.action)});
      if(ticket){
        executing=true;
        try{await run(ticket);}finally{executing=false;}
        return;
      }
    }
  }
  return {kick(){
    if(closed)return Promise.resolve();
    if(flight)return flight;
    let done!:()=>void;
    const started=new Promise<void>(r=>{done=r;});
    flight=started;
    void cycle().catch(()=>{d.onError?.('goal_capability_discovery_cycle');}).finally(()=>{flight=undefined;done();});
    return started;
  },busy:()=>executing,list:(goalId:string,revision:number)=>journal.list(goalId,revision),async close(){closed=true;shutdown.abort();
    await flight;}};
}
