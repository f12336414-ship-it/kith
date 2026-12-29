import {sameNativeProtocolPolicy} from '../contracts/goal-native-provider.js';
import type {GoalSandboxAttestation,GoalSandboxAvailability,GoalSandboxBackend,GoalSandboxDescriptor,GoalSandboxOwner,GoalSandboxOwnerRef,GoalSandboxPlacementProof,GoalSandboxProfileRef,GoalSandboxRouteJournal,GoalSandboxServices,GoalSandboxStopProof,GoalSandboxTransportFactory} from '../contracts/goal-sandbox-backend.js';

const backendId=/^[a-z][a-z0-9_.-]{0,63}$/;
const profileId=/^[a-f0-9]{64}$/;
const proofPart=/^[a-zA-Z0-9_.:-]{1,256}$/;
const refEqual=(a:GoalSandboxProfileRef,b:GoalSandboxProfileRef)=>a.backendId===b.backendId&&a.profileId===b.profileId;
const ownerKey=(o:GoalSandboxOwnerRef)=>JSON.stringify([o.scope,o.id]);
const sameDescriptor=(a:GoalSandboxDescriptor,b:GoalSandboxDescriptor)=>refEqual(a.ref,b.ref)&&a.isolation===b.isolation&&a.location===b.location&&
  JSON.stringify([...a.executionKinds].sort())===JSON.stringify([...b.executionKinds].sort())&&JSON.stringify([...a.features].sort())===JSON.stringify([...b.features].sort())&&
  (a.nativePolicy===undefined&&b.nativePolicy===undefined||sameNativeProtocolPolicy(a.nativePolicy,b.nativePolicy));
const unavailable=(reason:string):GoalSandboxAvailability=>({state:'unavailable',reason,stage:'preflight',instanceId:null,proofRevision:null});
function ready(a:GoalSandboxAvailability,expected?:GoalSandboxPlacementProof):a is GoalSandboxAvailability & GoalSandboxPlacementProof{
  return a.state==='ready'&&['preflight','enforced'].includes(a.stage)&&!!a.instanceId&&!!a.proofRevision&&proofPart.test(a.instanceId)&&proofPart.test(a.proofRevision)&&
    (!expected||a.instanceId===expected.instanceId&&a.proofRevision===expected.proofRevision);
}
function validOwner(o:GoalSandboxOwner){
  return !!o&&['attempt','auxiliary'].includes(o.scope)&&typeof o.id==='string'&&!!o.id.trim()&&o.id.length<=256&&typeof o.taskId==='string'&&!!o.taskId.trim()&&o.taskId.length<=256&&typeof o.leaseToken==='string'&&!!o.leaseToken.trim()&&o.leaseToken.length<=256&&
    (o.scope==='attempt'||o.taskId==='aux:'+o.id&&o.leaseToken===o.id);
}
/** Strict launch routing. Historical recovery covers every installed adapter and never silently forgets a missing one. */
export class GoalSandboxBackends{
  private readonly backends=new Map<string,GoalSandboxBackend>();
  private readonly opening=new Set<string>();
  private readonly recovering=new Map<string,Promise<GoalSandboxStopProof>>();
  private sweepAfter:GoalSandboxOwnerRef|null=null;
  constructor(backends:readonly GoalSandboxBackend[],private readonly routes:GoalSandboxRouteJournal){
    for(const b of backends){
      if(!backendId.test(b.id)||this.backends.has(b.id))throw Error('Invalid or duplicate sandbox backend');
      this.backends.set(b.id,b);
    }
  }
  private selected(ref:GoalSandboxProfileRef){
    if(!ref||!backendId.test(ref.backendId)||!profileId.test(ref.profileId))return null;
    const b=this.backends.get(ref.backendId);
    if(!b)return null;
    const d=b.describe(ref);
    return d&&refEqual(d.ref,ref)?{backend:b,descriptor:d}:null;
  }
  describe(ref:GoalSandboxProfileRef){try{return this.selected(ref)?.descriptor??null;}catch{return null;}}
  async availability(ref:GoalSandboxProfileRef):Promise<GoalSandboxAvailability>{
    try{
      const s=this.selected(ref);
      if(!s)return unavailable('sandbox_profile_unavailable');
      const a=await s.backend.availability(ref);
      return a.state==='ready'&&!ready(a)?unavailable('sandbox_attestation_unverified'):a;
    }catch{return unavailable('sandbox_preflight_failed');}
  }
  async attest(ref:GoalSandboxProfileRef):Promise<GoalSandboxAttestation|null>{
    const descriptor=this.describe(ref);
    return descriptor?{descriptor,availability:await this.availability(ref)}:null;
  }
  transport(ref:GoalSandboxProfileRef,owner:GoalSandboxOwner,services:GoalSandboxServices,expected?:GoalSandboxPlacementProof):GoalSandboxTransportFactory{
    if(!validOwner(owner)||!this.describe(ref))throw Error('Unverified sandbox selection');
    const pinned={...ref},o={...owner},proof=expected?{...expected}:undefined;
    return {open:async options=>{
      if(options.lane!=='task'||options.taskId!==o.taskId||options.cwd!=='/work'||options.mcpServers.length||Object.keys(options.extraEnv??{}).length||!services.active())throw Error('Invalid sandbox execution context');
      options.signal?.throwIfAborted();
      const s=this.selected(pinned),a=await this.availability(pinned);
      if(!s||!ready(a,proof)||!services.active())throw Error('Sandbox unavailable or placement changed');
      options.signal?.throwIfAborted();
      const selectedProof={instanceId:a.instanceId,proofRevision:a.proofRevision};
      if(!this.routes.pin(o,pinned,selectedProof))throw Error('Sandbox owner already placed or stopped');
      const key=ownerKey(o);
      this.opening.add(key);
      try{
        // A concurrent route settlement is a fence, not permission to admit a late start.
        const guardedServices={...services,active:()=>{
          try{const current=this.routes.get(o);return services.active()&&!!current&&current.state==='active'&&!current.executionStopped&&refEqual(current.ref,pinned)&&
            current.placement?.instanceId===selectedProof.instanceId&&current.placement.proofRevision===selectedProof.proofRevision;}catch{return false;}
        }};
        const physical=await s.backend.transport(pinned,o,guardedServices,selectedProof).open(options);
        const attested=physical.sandboxAttestation;
        if(!attested||!sameDescriptor(attested.descriptor,s.descriptor)||attested.availability.stage!=='enforced'||!ready(attested.availability,selectedProof)||!guardedServices.active()||!this.routes.markEnforced(o,pinned,selectedProof)){
          await physical.stop().catch(()=>{});
          throw Error('Sandbox enforcement unverified');
        }
        this.opening.delete(key);
        let stopping:Promise<void>|undefined;
        const stop=()=>stopping??=(async()=>{
          await physical.stop();
          const result=await this.recoverOwner(o);
          if(!result.confirmed)throw Error('Sandbox owner stop unverified');
        })().catch(e=>{stopping=undefined;throw e;});
        return {...physical,stop};
      }catch(e){this.opening.delete(key);
        await this.recoverOwner(o);throw e;}
    }};
  }
  placement(owner:GoalSandboxOwnerRef){return this.routes.get(owner);}
  ownerActive(owner:GoalSandboxOwnerRef){
    try{
      const route=this.routes.get(owner);
      return this.opening.has(ownerKey(owner))|| !!route&&route.state==='active'&&!this.backends.has(route.ref.backendId)||[...this.backends.values()].some(b=>b.ownerActive(owner));
    }catch{return true;}
  }
  /** Capacity recovery must not confuse an absent current handle with a verified durable stop. */
  ownerReconciled(owner:GoalSandboxOwnerRef){
    try{const route=this.routes.get(owner);return !this.ownerActive(owner)&&(!route||route.state==='stopped'||route.executionStopped);}
    catch{return false;}
  }
  recoverOwner(owner:GoalSandboxOwnerRef):Promise<GoalSandboxStopProof>{
    const key=ownerKey(owner),previous=this.recovering.get(key);
    if(previous)return previous;
    const recovery=this.recover(owner).finally(()=>this.recovering.delete(key));
    this.recovering.set(key,recovery);
    return recovery;
  }
  private async recover(owner:GoalSandboxOwnerRef):Promise<GoalSandboxStopProof>{
    try{
      if(this.opening.has(ownerKey(owner)))return {confirmed:false,evidence:'sandbox_owner_launch_pending'};
      const route=this.routes.get(owner);
      const all=await Promise.allSettled([...this.backends.values()].map(b=>Promise.resolve().then(()=>b.recoverOwner(owner,route?.ref.backendId===b.id?route:undefined))));
      const missing=!!route&&route.state==='active'&&!this.backends.has(route.ref.backendId);
      if(missing||all.some(r=>r.status!=='fulfilled'||!r.value.confirmed)||this.ownerActive(owner))return {confirmed:false,evidence:'sandbox_owner_stop_unverified'};
      const pending=all.some(r=>r.status==='fulfilled'&&r.value.cleanupPending===true);
      if(route&&route.state==='active'&&!this.routes.confirmExecutionStopped(route,pending))return {confirmed:false,evidence:'sandbox_route_settlement_unverified'};
      return {confirmed:true,evidence:'sandbox_owner_execution_stopped',cleanupPending:pending};
    }catch{return {confirmed:false,evidence:'sandbox_owner_stop_unverified'};}
  }
  async sweep(){
    const results=await Promise.allSettled([...this.backends.values()].map(b=>Promise.resolve().then(()=>b.sweep())));
    const limit=8,candidates=this.routes.activeCandidates(this.sweepAfter,limit);
    this.sweepAfter=candidates.length===limit?candidates[candidates.length-1].owner:null;
    let unverified=false;
    // Workspace lease excludes a second host. Within this host opening and physical owner
    // admission are checked; only an inactive candidate may be independently reconciled.
    for(const route of candidates){
      if(!this.backends.has(route.ref.backendId)||this.ownerActive(route.owner))continue;
      if(!(await this.recoverOwner(route.owner)).confirmed)unverified=true;
    }
    if(results.some(r=>r.status==='rejected')||unverified||this.routes.unresolvedBackends().some(id=>!this.backends.has(id)))throw Error('Sandbox resource recovery requires its original backend and verified stop');
  }
}
