import type {MemoryDatasetLineage,MemoryEventBatchItem,MemorySyncEventsResponse} from '../contracts/memory-service-ports.js';
import {goalMemoryConnectionCurrent,goalMemorySignal,type GoalMemoryConnection} from './goal-memory-connection.js';
interface Store{
  allowsEndpoint(identity:string):boolean;
  bind(identity:string,lineage:MemoryDatasetLineage):boolean;
  rebind?(identity:string,lineage:MemoryDatasetLineage):boolean;
  recordOwnerCorrection(operationId:string,memoryId:string,value:string,now:number):MemoryEventBatchItem|null;
  settle(batch:readonly MemoryEventBatchItem[],result:MemorySyncEventsResponse,now:number):void;
  recordTombstones?(sourceEventIds:readonly string[],meta:{memoryId?:string;operationId?:string;at:number}):number;
  trackedSourceEventIds?(limit?:number,offset?:number):string[];
}
const isRevisionConflict=(error:unknown)=>{
  if(!(error instanceof Error))return false;
  const e=error as {code?:unknown;status?:unknown;statusCode?:unknown};
  return e.code==='REVISION_CONFLICT'||e.statusCode===409||e.status===409||/REVISION_CONFLICT|\b409\b/.test(error.message);
};
type Config=GoalMemoryConnection
type Result={state:'confirmed'|'conflict'|'unavailable'|'uncertain';reason:string};
type RawMemory={memoryId:string;revision:number;value:string;status:string;sourceEventIds?:string[]};
function lineage(r:{datasetId?:string;epoch?:number;generationId?:string}):MemoryDatasetLineage|null{
  return r.datasetId&&r.generationId&&Number.isSafeInteger(r.epoch)?{datasetId:r.datasetId,epoch:r.epoch!,generationId:r.generationId}:null;
}
/** Owner-only memory administration. Neither Main nor Worker receives a mutator tool. */
export class GoalMemoryOwner{
  constructor(private readonly store:Store,private readonly config:()=>Config|null,private readonly now=Date.now){}
  private async verified(c:Config){
    if(!goalMemoryConnectionCurrent(this.config,c)||!this.store.allowsEndpoint(c.identity))return null;
    const h=await c.client.health({role:'sync'},{signal:c.signal}),l=lineage(h);
    return goalMemoryConnectionCurrent(this.config,c)&&h.ok&&l&&this.store.bind(c.identity,l)?l:null;
  }
  async search(query:string,signal:AbortSignal){
    const c=this.config();
    if(!c)return {available:false,reason:'memory_not_configured',items:[]};
    try{
      if(!await this.verified(c)||signal.aborted)return {available:false,reason:'memory_lineage_unverified',items:[]};
      const r=await c.client.recall({query,limit:12,maxChars:12000},{role:'supervisor'},{signal:goalMemorySignal(c,signal)});
      if(!await this.verified(c)||signal.aborted)return {available:false,reason:'memory_lineage_unverified',items:[]};
      return {available:true,reason:null,items:r.items.filter(i=>!i.historicalOnly&&i.lifecycleStatus!=='retired').slice(0,12).map(i=>({id:i.id,targetKind:i.targetKind,kind:i.kind,revision:i.revision,text:i.text.slice(0,4000),basis:i.basis,occurredAt:i.occurredAt,sourceEventIds:i.sourceEventIds.slice(0,20)}))};
    }catch{return {available:false,reason:'memory_engine_unavailable',items:[]};}
  }
  private async source(c:Config,id:string){
    if(!goalMemoryConnectionCurrent(this.config,c))return null;
    const r=await c.client.source({targetKind:'memory',targetId:id,maxChars:4000},{role:'supervisor'},{signal:c.signal});
    if(!goalMemoryConnectionCurrent(this.config,c))return null;
    const memory=(r as unknown as {memory?:RawMemory}).memory;
    return memory?.memoryId===id&&memory.status==='active'&&Number.isSafeInteger(memory.revision)?memory:null;
  }
  async correct(id:string,expectedRevision:number,value:string,operationId:string):Promise<Result>{
    const c=this.config();
    if(!c)return {state:'unavailable',reason:'memory_not_configured'};
    let mutating=false;
    try{
      const l=await this.verified(c);
      if(!l)return {state:'unavailable',reason:'memory_lineage_unverified'};
      const current=await this.source(c,id);
      if(!current||current.revision!==expectedRevision)return {state:'conflict',reason:'memory_revision_changed'};
      if(!goalMemoryConnectionCurrent(this.config,c))return {state:'unavailable',reason:'memory_lineage_unverified'};
      const event=this.store.recordOwnerCorrection(operationId,id,value,this.now());
      if(!event)return {state:'conflict',reason:'invalid_owner_correction'};
      const r=await c.client.syncEvents({sourceId:c.sourceId,events:[event]},{role:'sync'},{expectedGenerationId:l.generationId,signal:c.signal});
      const receipt=r.results.find(x=>x.sourceEventId===event.sourceEventId),actual=lineage(r);
      if(!goalMemoryConnectionCurrent(this.config,c)||!actual||!this.store.bind(c.identity,actual)||!receipt?.eventId||!['inserted','deduplicated'].includes(receipt.status)||!await this.verified(c))return {state:'unavailable',reason:'correction_evidence_not_confirmed'};
      this.store.settle([event],r,this.now());
      mutating=true;
      await c.client.correct({memoryId:id,expectedRevision,value,basis:'user_explicit',effectiveFrom:event.occurredAt,sourceEventIds:[receipt.eventId]},{role:'mutator'},{signal:c.signal});
      const saved=await this.source(c,id);
      if(!await this.verified(c)||!saved||saved.revision<=expectedRevision||saved.value!==value||!saved.sourceEventIds?.includes(receipt.eventId))return {state:'uncertain',reason:'memory_revision_receipt_unverified'};
      return {state:'confirmed',reason:'owner_correction_verified'};
    }catch(error){
      if(isRevisionConflict(error))return {state:'conflict',reason:'memory_revision_changed'};
      return {state:mutating?'uncertain':'unavailable',reason:mutating?'memory_revision_receipt_unverified':'memory_correction_unavailable'};
    }
  }
  async forget(id:string,expectedRevision:number,operationId:string):Promise<Result>{
    const c=this.config();
    if(!c)return {state:'unavailable',reason:'memory_not_configured'};
    let mutating=false;
    try{
      if(!await this.verified(c))return {state:'unavailable',reason:'memory_lineage_unverified'};
      const current=await this.source(c,id);
      if(!current||current.revision!==expectedRevision)return {state:'conflict',reason:'memory_revision_changed'};
      if(!await this.verified(c))return {state:'unavailable',reason:'memory_lineage_unverified'};
      mutating=true;
      const result=await c.client.forget({targetKind:'memory',targetId:id,operationId,expectedRevision,reason:'explicit_owner_memory_withdrawal'},{role:'mutator'},{signal:c.signal}) as {operationId?:string;revokedMemoryIds?:string[];affectedEventIds?:string[]};
      if(!await this.verified(c)||result.operationId!==operationId||!result.revokedMemoryIds?.includes(id))return {state:'uncertain',reason:'memory_forget_receipt_unverified'};
      const rawIds=[...new Set([...(Array.isArray(current.sourceEventIds)?current.sourceEventIds:[]),...(Array.isArray(result.affectedEventIds)?result.affectedEventIds:[])].filter((x):x is string=>typeof x==='string'&&x.length>0))];
      const resolvedIds=new Set<string>(rawIds);
      for(const eid of rawIds){
        if(!goalMemoryConnectionCurrent(this.config,c))break;
        if(eid.startsWith('goal-chat:')||eid.startsWith('goal-run:'))continue;
        try{
          const evRes=await c.client.source({targetKind:'event',targetId:eid,maxChars:100},{role:'supervisor'},{signal:c.signal}) as {event?:{sourceEventId?:unknown}};
          if(typeof evRes?.event?.sourceEventId==='string'&&evRes.event.sourceEventId)resolvedIds.add(evRes.event.sourceEventId);
        }catch{}
      }
      if(resolvedIds.size>0)this.store.recordTombstones?.([...resolvedIds],{memoryId:id,operationId,at:this.now()});
      return {state:'confirmed',reason:'owner_memory_withdrawal_verified'};
    }catch(error){
      if(isRevisionConflict(error))return {state:'conflict',reason:'memory_revision_changed'};
      return {state:mutating?'uncertain':'unavailable',reason:mutating?'memory_forget_receipt_unverified':'memory_withdrawal_unavailable'};
    }
  }
  async rebind(expectedGenerationId?:string):Promise<Result>{
    const c=this.config();
    if(!c)return {state:'unavailable',reason:'memory_not_configured'};
    try{
      const h=await c.client.health({role:'sync'},{signal:c.signal}),l=lineage(h);
      if(!goalMemoryConnectionCurrent(this.config,c)||!h.ok||!l)return {state:'unavailable',reason:'memory_engine_unavailable'};
      if(expectedGenerationId&&l.generationId!==expectedGenerationId)return {state:'conflict',reason:'memory_generation_mismatch'};
      if(this.store.recordTombstones){
        if(typeof c.client.checkEvents==='function'&&this.store.trackedSourceEventIds){
          const tracked=this.store.trackedSourceEventIds();
          for(let i=0;i<tracked.length;i+=500){
            if(!goalMemoryConnectionCurrent(this.config,c))return {state:'unavailable',reason:'memory_lineage_unverified'};
            const batch=tracked.slice(i,i+500);
            const checked=await c.client.checkEvents({sourceId:c.sourceId,sourceEventIds:batch},{role:'sync'});
            if(!goalMemoryConnectionCurrent(this.config,c))return {state:'unavailable',reason:'memory_lineage_unverified'};
            if(checked?.tombstoned?.length)this.store.recordTombstones(checked.tombstoned,{at:this.now()});
          }
        }
        if(typeof c.client.listChanges==='function'){
          let cursor=0;
          for(let i=0;i<1000;i++){
            if(!goalMemoryConnectionCurrent(this.config,c))return {state:'unavailable',reason:'memory_lineage_unverified'};
            const page=await c.client.listChanges(cursor,200,{role:'sync'},l);
            if(!goalMemoryConnectionCurrent(this.config,c))return {state:'unavailable',reason:'memory_lineage_unverified'};
            const changes=Array.isArray(page.changes)?page.changes:[];
            const deletedIds=changes.filter(ch=>ch.targetKind==='event'&&(ch.operation==='event_deleted'||ch.operation==='event_tombstoned')).map(ch=>ch.targetId);
            if(deletedIds.length)this.store.recordTombstones(deletedIds,{at:this.now()});
            const next=changes.length?Math.max(...changes.map(ch=>ch.seq),cursor):cursor;
            if(changes.length<200||next<=cursor)break;
            cursor=next;
          }
        }
      }
      if(!this.store.rebind?.(c.identity,l))return {state:'unavailable',reason:'memory_rebind_unsupported'};
      return {state:'confirmed',reason:'memory_binding_recovered'};
    }catch{return {state:'unavailable',reason:'memory_engine_unavailable'};}
  }
}
