import {createHash} from 'node:crypto';
import type {GoalAcquisitionProposal,GoalDiscoveryAction,GoalDiscoveryCatalog,GoalDiscoveryEvidence,GoalDiscoveryJournal,GoalDiscoveryKey,GoalDiscoveryReason,GoalDiscoveryRecord,GoalDiscoverySkill,GoalDiscoveryTicket} from '../contracts/goal-capability-discovery.js';
import type {CapabilityCatalogSnapshot,McpCapabilityManifest,SkillCapabilityManifest,WorkerBindingSpec} from '../contracts/goal-capability-types.js';
import {proposeWorkerBindings} from '../domain/goals/worker-capabilities.js';

const capPattern=/^[a-z][a-z0-9_.-]{0,127}$/;
const identifier=/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,255}$/;
const sourceName=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127})?$/;
const digest=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const cmp=(a:string,b:string)=>a<b?-1:a>b?1:0;
const sortEvidence=(a:GoalDiscoveryEvidence,b:GoalDiscoveryEvidence)=>cmp(JSON.stringify(a),JSON.stringify(b));
function stableMetadata(x:unknown):string{
  if(Array.isArray(x))return '['+x.map(stableMetadata).sort().join(',')+']';
  if(x!==null&&typeof x==='object')return '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stableMetadata((x as Record<string,unknown>)[k])).join(',')+'}';
  return JSON.stringify(x);
}
function uniqueCurrent<T extends {id:string;version:string}>(items:readonly T[]){
  const grouped=new Map<string,Map<string,T>>();
  for(const x of items){
    if(!identifier.test(x.id)||!identifier.test(x.version))continue;
    const group=grouped.get(x.id)??new Map<string,T>();
    group.set(stableMetadata(x),x);grouped.set(x.id,group);
  }
  return [...grouped.values()].filter(g=>g.size===1).map(g=>[...g.values()][0]).sort((a,b)=>cmp(a.id,b.id));
}
export function uniqueGoalDiscoveryCatalog(v:CapabilityCatalogSnapshot){return {skills:uniqueCurrent(v.skills),mcp:uniqueCurrent(v.mcp)};}
function serviceEvidence(s:McpCapabilityManifest,tool:string):GoalDiscoveryEvidence{
  return {kind:'mcp',id:s.id,version:s.version,tool,status:s.health};
}
function dependencies(m:SkillCapabilityManifest,services:readonly McpCapabilityManifest[]){
  return m.requiresMcp.map(d=>{
    const s=services.find(s=>s.id===d.serviceId&&s.tools.some(t=>t.name===d.tool));
    return s?serviceEvidence(s,d.tool):{kind:'mcp' as const,id:d.serviceId,version:null,tool:d.tool,status:'missing'};
  }).sort(sortEvidence);
}
function skillEvidence(x:GoalDiscoverySkill):GoalDiscoveryEvidence{
  const ids=x.fixedFixtureIds??[],valid=ids.length>=5&&ids.length<=12&&ids.every(s=>identifier.test(s))&&new Set(ids).size===ids.length;
  return {kind:'skill',id:x.manifest.id,version:x.manifest.version,status:x.review,fixtureIds:valid?[...ids].sort():[],...(x.fixtureDigest&&/^[a-f0-9]{64}$/.test(x.fixtureDigest)?{fixtureDigest:x.fixtureDigest}:{}),
    ...(x.reviewFingerprint&&/^[a-f0-9]{64}$/.test(x.reviewFingerprint)?{reviewFingerprint:x.reviewFingerprint}:{})};
}
const checkGate=['verify_exact_bindings','apply_existing_goal_authority'];
const checkSkill=['verify_trusted_fixed_fixture_provenance','paired_no_tool_evaluation','verify_profile_decision',...checkGate];
/** Pure diagnosis from host-owned metadata. No downloads, model calls, certification or authority mutation. */
export function planGoalCapabilityDiscovery(capability:string,v:GoalDiscoveryCatalog):GoalAcquisitionProposal{
  if(!capPattern.test(capability))throw Error('Invalid discovery capability');
  if(v.profileKey!==undefined&&!identifier.test(v.profileKey))throw Error('Invalid discovery profile');
  const finish=(reason:GoalDiscoveryReason,action:GoalDiscoveryAction|null,evidence:GoalDiscoveryEvidence[],checks:readonly string[],bindings:WorkerBindingSpec|null=null):GoalAcquisitionProposal=>({
    capability,profileKey:v.profileKey??null,reason,action,bindings,evidence:evidence.sort(sortEvidence),sources:[],checks});
  if(capability==='capability.unresolved')return finish('intent_unresolved',null,[],['identify_exact_required_capability']);
  if(v.registered.includes(capability))return finish('registered',null,[],['apply_existing_goal_authority']);
  const catalog=uniqueGoalDiscoveryCatalog(v.verified);
  const selected=proposeWorkerBindings([capability],catalog);
  if(!selected.missing.length){
    const out:GoalDiscoveryEvidence[]=[];
    for(const b of selected.bindings.skills){
      const s=catalog.skills.find(x=>x.id===b.id&&x.version===b.version)!;
      out.push({kind:'skill',id:s.id,version:s.version,status:'reviewed'},...dependencies(s,catalog.mcp));
    }
    for(const b of selected.bindings.mcp){
      const s=catalog.mcp.find(x=>x.id===b.id&&x.version===b.version)!;
      for(const t of s.tools.filter(t=>t.provides.includes(capability)))out.push(serviceEvidence(s,t.name));
    }
    return finish('binding_available','refresh_bindings',out,checkGate,selected.bindings);
  }
  const candidates=v.skills.filter(s=>s.review!=='excluded'&&s.manifest.enabled&&s.manifest.provides.includes(capability))
    .sort((a,b)=>cmp(a.manifest.id,b.manifest.id)||cmp(a.manifest.version,b.manifest.version));
  const local=candidates.filter(s=>candidates.filter(x=>x.manifest.id===s.manifest.id).length===1)
    .map(s=>({s,e:skillEvidence(s),d:dependencies(s.manifest,catalog.mcp)}));
  const trial=local.find(x=>x.s.review==='candidate'&&x.e.fixtureIds!.length>=5&&x.d.every(d=>d.status==='available'));
  if(trial)return finish('candidate_skill','evaluate_fixed_fixtures',[trial.e,...trial.d],checkSkill);
  const offline=catalog.mcp.filter(s=>s.health!=='available').flatMap(s=>s.tools.filter(t=>t.provides.includes(capability)).map(t=>serviceEvidence(s,t.name)));
  if(offline.length)return finish('service_offline','probe_gateway_metadata',offline,['verify_pinned_health_and_tool_schema',...checkGate]);
  const delayed=local.find(x=>x.d.some(d=>d.status==='offline'||d.status==='degraded')&&!x.d.some(d=>d.status==='missing'));
  if(delayed)return finish('service_offline','probe_gateway_metadata',[delayed.e,...delayed.d],['verify_pinned_health_and_tool_schema',...checkGate]);
  const pending=local.find(x=>x.s.review==='candidate'&&x.d.every(d=>d.status==='available'));
  if(pending)return finish('candidate_skill',null,[pending.e,...pending.d],checkSkill);
  const needs=local.find(x=>x.d.some(d=>d.status==='missing'));
  if(needs)return finish('dependency_missing',null,[needs.e,...needs.d],['locate_declared_service_and_tool','review_exact_tool_schema',...checkSkill]);
  if(local.length)return finish('binding_unavailable',null,[local[0].e,...local[0].d],['verify_reviewed_runtime_adapter',...checkGate]);
  const blocked:GoalDiscoveryEvidence[]=[];
  for(const s of v.skills.filter(x=>x.manifest.provides.includes(capability)))blocked.push({kind:'skill',id:s.manifest.id,version:s.manifest.version,status:'not_bindable'});
  for(const s of v.verified.skills.filter(x=>x.provides.includes(capability)))blocked.push({kind:'skill',id:s.id,version:s.version,status:'not_bindable'});
  for(const s of v.verified.mcp.filter(x=>x.tools.some(t=>t.provides.includes(capability))))blocked.push({kind:'mcp',id:s.id,version:s.version,status:'not_bindable'});
  if(blocked.length)return finish('binding_unavailable',null,blocked.sort(sortEvidence).slice(0,16),['verify_unambiguous_live_version_and_review',...checkGate]);
  const absent=finish('not_in_pool',null,[],['locate_approved_source','pin_source_revision_and_digest','review_declared_capabilities_and_dependencies','independent_sandbox_verification',...checkGate]);
  const sources=(v.approvedSources??[]).filter(s=>s.provides.includes(capability)&&sourceName.test(s.sourceId)&&sourceName.test(s.itemId)&&identifier.test(s.revision)&&/^[a-f0-9]{64}$/.test(s.sha256)&&(s.kind==='skill'||s.kind==='mcp'))
    .map(s=>({kind:s.kind,sourceId:s.sourceId,itemId:s.itemId,revision:s.revision,sha256:s.sha256,
      ...(s.kind==='skill'&&s.localCandidate&&/^[a-f0-9]{64}$/.test(s.localCandidate.manifestSha256)&&/^[a-f0-9]{64}$/.test(s.localCandidate.skillVersion)?{localCandidate:s.localCandidate}:{})})).sort((a,b)=>cmp(JSON.stringify(a),JSON.stringify(b)));
  const unique=sources.filter((s,i)=>i===0||JSON.stringify(s)!==JSON.stringify(sources[i-1])).slice(0,16);
  const localSource=unique.find(s=>s.localCandidate&&unique.filter(t=>t.itemId===s.itemId&&t.kind===s.kind).length===1);
  return {...absent,action:localSource?'stage_local_skill':null,sources:localSource?[localSource,...unique.filter(s=>s!==localSource)]:unique};
}
interface ObserveOptions{now:number;stopped:boolean;allowDispatch?:boolean}
interface Result{record:GoalDiscoveryRecord;ticket:GoalDiscoveryTicket|null}
/** Metadata-only outbox; consumers must honor the stable ticket key. An accepted ticket never certifies a capability. */
export class GoalCapabilityDiscovery{
  constructor(private readonly journal:GoalDiscoveryJournal,private readonly limit=4,private readonly cooldownMs=60000){
    if(!Number.isInteger(limit)||limit<1||limit>32||!Number.isSafeInteger(cooldownMs)||cooldownMs<1||cooldownMs>86400000)throw Error('Invalid discovery policy');
  }
  observe(k:GoalDiscoveryKey,view:GoalDiscoveryCatalog,o:ObserveOptions):Result{
    if(typeof k.goalId!=='string'||!k.goalId.trim()||k.goalId.length>256||!Number.isSafeInteger(k.goalRevision)||k.goalRevision<1||!capPattern.test(k.capability)||!Number.isSafeInteger(o.now)||o.now<0)throw Error('Invalid discovery request');
    const old=this.journal.get(k),p=o.stopped?old?.proposal??null:planGoalCapabilityDiscovery(k.capability,view);
    const same=JSON.stringify(p)===JSON.stringify(old?.proposal),now=Math.max(o.now,old?.updatedAt??0);
    const r:GoalDiscoveryRecord={...k,revision:(old?.revision??0)+1,generation:old&&same?old.generation:(old?.generation??0)+1,state:'proposed',attempts:old?.attempts??0,attemptLimit:old?.attemptLimit??this.limit,
      nextAt:same?old?.nextAt??0:0,updatedAt:now,proposal:p,lastRetryableRef:same?old?.lastRetryableRef??null:null,receiptRef:same?old?.receiptRef??null:null};
    let ticket:GoalDiscoveryTicket|null=null;
    if(o.stopped)r.state='stopped';
    else if(p?.reason==='registered')r.state='resolved';
    else if(p?.action){
      if(r.receiptRef)r.state='submitted';
      else if(same&&r.nextAt>now)r.state='cooldown';
      else if(r.attempts>=r.attemptLimit)r.state='exhausted';
      else if(o.allowDispatch===false)r.state='proposed';
      else{
        r.state='cooldown';
        r.nextAt=now+Math.min(86400000,this.cooldownMs*2**Math.min(r.attempts,12));
        r.attempts++;
        ticket={key:{...k},recordRevision:r.revision,action:p.action,idempotencyKey:this.ticketKey(k,p,r.generation),proposal:p};
      }
    }
    if(!ticket&&old&&same&&old.state===r.state)return {record:old,ticket:null};
    if(this.journal.save(r,old?.revision??0))return {record:r,ticket};
    const winner=this.journal.get(k);
    if(!winner)throw Error('Lost discovery journal fence');
    return {record:winner,ticket:null};
  }
  /** Ack only after durable downstream enqueue (or observed completion), never for merely starting async work. */
  acknowledge(t:GoalDiscoveryTicket,receiptRef:string,now:number){
    if(!identifier.test(receiptRef)||!Number.isSafeInteger(now)||now<0)return false;
    const old=this.journal.get(t.key);
    if(!old||old.state!=='cooldown'||old.revision!==t.recordRevision||!old.proposal||old.proposal.action!==t.action||this.ticketKey(t.key,old.proposal,old.generation)!==t.idempotencyKey)return false;
    return this.journal.save({...old,state:'submitted',revision:old.revision+1,receiptRef,updatedAt:Math.max(now,old.updatedAt)},old.revision);
  }
  /** A completed probe/evaluation with no usable registration is not durable acceptance.
   * Release it explicitly after recording downstream evidence. A crashed/unconfirmed call instead reuses its ticket.
   */
  retryableResult(t:GoalDiscoveryTicket,evidenceRef:string,now:number){
    if(!identifier.test(evidenceRef)||!Number.isSafeInteger(now)||now<0)return false;
    const old=this.journal.get(t.key);
    if(!old||!old.proposal||this.ticketKey(t.key,old.proposal,old.generation)!==t.idempotencyKey)return false;
    const pending=old.state==='cooldown'&&old.revision===t.recordRevision;
    const accepted=old.state==='submitted'&&old.revision===t.recordRevision+1;
    if(!pending&&!accepted)return false;
    return this.journal.save({...old,state:old.attempts>=old.attemptLimit?'exhausted':'cooldown',receiptRef:null,
      generation:old.generation+1,revision:old.revision+1,lastRetryableRef:evidenceRef,updatedAt:Math.max(now,old.updatedAt)},old.revision);
  }
  private ticketKey(k:GoalDiscoveryKey,p:GoalAcquisitionProposal,generation:number){
    return digest(['goal-discovery-v1',k.goalId,k.goalRevision,k.capability,generation,p]);
  }
}
