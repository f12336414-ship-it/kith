import {isGoalExecutionKind} from '../../contracts/goal-native-provider.js';
import type {CapabilityCatalogSnapshot,GoalWorkerRegistration,WorkerBindingSpec,WorkerCapabilitySet} from '../../contracts/goal-capability-types.js';
const validCap=/^[a-z][a-z0-9_.-]{0,127}$/;
export function materializeWorkerCapabilities(bindings:WorkerBindingSpec,skills:CapabilityCatalogSnapshot['skills'],mcp:CapabilityCatalogSnapshot['mcp']):WorkerCapabilitySet{
  if(bindings.skills.length>32||bindings.mcp.length>16||new Set(bindings.skills.map(b=>b.id)).size!==bindings.skills.length||new Set(bindings.mcp.map(b=>b.id)).size!==bindings.mcp.length)throw Error('Invalid Worker bindings');
  const result=new Set<string>(),unavailable:Array<{kind:'skill'|'mcp';id:string;reason:string}>=[];
  const services=bindings.mcp.flatMap(b=>{
    const matches=mcp.filter(s=>s.id===b.id&&s.version===b.version&&s.health==='available');
    if(matches.length!==1){unavailable.push({kind:'mcp',id:b.id,reason:'unverified_or_unavailable'});return [];}
    for(const tool of matches[0].tools)for(const c of tool.provides)if(typeof c==='string'&&validCap.test(c))result.add(c);
    return matches;
  });
  for(const b of bindings.skills){
    const matches=skills.filter(s=>s.id===b.id&&s.version===b.version&&s.enabled);
    const skill=matches.length===1?matches[0]:undefined;
    if(!skill||skill.requiresMcp.some(d=>!services.some(m=>m.id===d.serviceId&&m.tools.some(t=>t.name===d.tool)))){
      unavailable.push({kind:'skill',id:b.id,reason:'unverified_or_missing_dependency'});continue;
    }
    for(const c of skill.provides)if(typeof c==='string'&&validCap.test(c))result.add(c);
  }
  return {bindings,available:[...result].sort(),unavailable};
}
export function validateWorker(w:GoalWorkerRegistration){
  if(!w.id.trim()||w.id.length>256||!w.revision.trim()||w.revision.length>256||!Number.isSafeInteger(w.maxConcurrency)||w.maxConcurrency<1||w.maxConcurrency>7||typeof w.readOnly!=='boolean'||w.capabilities.available.some(c=>typeof c!=='string'||!validCap.test(c)))throw Error('Invalid Worker registration');
  if(w.lifecycle==='permanent'?(w.runId!==null||w.expiresAt!==null):w.lifecycle!=='temporary'||!w.runId||!Number.isSafeInteger(w.expiresAt)||w.expiresAt!<=0)throw Error('Invalid Worker lifetime');
  if(w.configFingerprint!==undefined&&!/^[a-f0-9]{64}$/.test(w.configFingerprint))throw Error('Invalid Worker configuration fingerprint');
  if(w.executionKind!==undefined&&!isGoalExecutionKind(w.executionKind))throw Error('Invalid Worker execution kind');
  if(w.sandboxProfile!==undefined&&(!w.sandboxProfile||!/^[a-z][a-z0-9_.-]{0,63}$/.test(w.sandboxProfile.backendId)||!/^[a-f0-9]{64}$/.test(w.sandboxProfile.profileId)))throw Error('Invalid sandbox profile identity');
  if(w.sandboxRequirement!==undefined&&!['local_isolated','isolated_environment'].includes(w.sandboxRequirement)||!!w.sandboxRequirement!==!!w.sandboxProfile||w.sandboxProfile&&w.executionKind==='api')throw Error('Invalid sandbox placement requirement');
  if(w.executionKind==='native-acp'&&(!w.modelPin||!w.sandboxProfile||!w.sandboxRequirement))throw Error('Generic native ACP requires an exact sandbox profile');
  if(w.executionImageId!==undefined&&!/^[a-f0-9]{64}$/.test(w.executionImageId))throw Error('Invalid execution image identity');
  if(w.resourceLocks!==undefined){
    const validLock=/^[a-z0-9][a-z0-9_.:-]{0,127}$/i;
    if(!Array.isArray(w.resourceLocks)||w.resourceLocks.length>16||new Set(w.resourceLocks).size!==w.resourceLocks.length||w.resourceLocks.some(l=>typeof l!=='string'||!validLock.test(l)))throw Error('Invalid Worker resource locks');
  }
  if(w.modelPin&&(!w.modelPin.connectionId.trim()||!w.modelPin.model.trim()||!Number.isSafeInteger(w.modelPin.version)||w.modelPin.version<1))throw Error('Invalid model pin');
}
export function proposeWorkerBindings(required:readonly string[],catalog:CapabilityCatalogSnapshot,existing:WorkerBindingSpec={skills:[],mcp:[]}){
  let bindings={skills:[...existing.skills],mcp:[...existing.mcp]};
  const missing:string[]=[];
  const add=<T extends {id:string;version:string}>(items:T[],v:T)=>items.some(x=>x.id===v.id)?items:[...items,v];
  for(const c of [...new Set(required)].sort()){
    if(!validCap.test(c))throw Error('Invalid required capability');
    if(materializeWorkerCapabilities(bindings,catalog.skills,catalog.mcp).available.includes(c))continue;
    const candidates:typeof bindings[]=[];
    for(const m of catalog.mcp)if(m.health==='available'&&m.tools.some(t=>t.provides.includes(c)))candidates.push({...bindings,mcp:add(bindings.mcp,{id:m.id,version:m.version})});
    for(const s of catalog.skills)if(s.enabled&&s.provides.includes(c)){
      let mcp=bindings.mcp;
      for(const d of s.requiresMcp){
        const m=catalog.mcp.find(x=>x.id===d.serviceId&&x.health==='available'&&x.tools.some(t=>t.name===d.tool));
        if(m)mcp=add(mcp,{id:m.id,version:m.version});
      }
      candidates.push({skills:add(bindings.skills,{id:s.id,version:s.version}),mcp});
    }
    candidates.sort((a,b)=>a.skills.length+a.mcp.length-b.skills.length-b.mcp.length||JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const chosen=candidates.find(b=>materializeWorkerCapabilities(b,catalog.skills,catalog.mcp).available.includes(c));
    if(chosen)bindings=chosen;else missing.push(c);
  }
  return {bindings,missing};
}
