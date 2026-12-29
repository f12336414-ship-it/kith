import type {MemoryDatasetLineage,MemoryEventBatchItem,MemorySyncEventsResponse} from '../contracts/memory-service-ports.js';
import {goalMemoryConnectionCurrent,goalMemorySignal,type GoalMemoryConnection} from './goal-memory-connection.js';
interface Store{
  allowsEndpoint(identity:string):boolean;
  bind(identity:string,lineage:MemoryDatasetLineage):boolean;
  pending(now:number,limit?:number):MemoryEventBatchItem[];
  settle(batch:readonly MemoryEventBatchItem[],result:MemorySyncEventsResponse,now:number):void;
  retry(batch:readonly MemoryEventBatchItem[],now:number):void;
}
type Config=GoalMemoryConnection
function lineage(r:{datasetId?:string;epoch?:number;generationId?:string}):MemoryDatasetLineage|null{
  return r.datasetId&&r.generationId&&Number.isSafeInteger(r.epoch)?{datasetId:r.datasetId,epoch:r.epoch!,generationId:r.generationId}:null;
}
function recallPriority(item:{targetKind?:string;kind?:string;basis?:string;text?:string}):number{
  const k=item.kind??'';
  if(item.targetKind==='memory'&&(k==='constraint'||k==='preference'||item.basis==='user_explicit'))return 0;
  if(k==='memory.owner_correction')return 0;
  if(item.targetKind==='memory')return 1;
  if(k==='task.receipt'||k==='task.status'||k==='mission.status'||k==='mission.node_status'||k==='goal.run.accepted')return 2;
  if(k.startsWith('task.')||k.startsWith('mission.')||k.startsWith('goal.')||(k==='chat.system'&&(item.text??'').startsWith('[后台任务回执 ')))return 2;
  return 3;
}
function parseOccurredAt(raw:string):number{
  const ms=Date.parse(raw);
  return Number.isFinite(ms)?ms:0;
}
/** Local messages are authoritative; Handsight is an explicitly configured recall/ingestion engine. */
export class GoalMemoryBridge{
  private timer?:ReturnType<typeof setInterval>;
  private active?:Promise<void>;
  private closed=false;
  constructor(private readonly store:Store,private readonly config:()=>Config|null,private readonly now=Date.now){}
  start(){if(this.timer||this.closed)return;
    this.timer=setInterval(()=>this.kick(),5000).unref();
    this.kick();}
  private kick(){if(!this.active&&!this.closed)this.active=this.sync().catch(()=>{}).finally(()=>{this.active=undefined;});}
  async sync(){
    const config=this.config();
    if(!config||this.closed||!this.store.allowsEndpoint(config.identity))return;
    const batch=this.store.pending(this.now());
    if(!batch.length)return;
    try{
      const health=await config.client.health({role:'sync'},{signal:config.signal}),binding=lineage(health);
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config)||!health.ok||!binding||!this.store.bind(config.identity,binding))return;
      const r=await config.client.syncEvents({sourceId:config.sourceId,events:batch},{role:'sync'},{expectedGenerationId:binding.generationId,signal:config.signal});
      const actual=lineage(r);
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config)||!actual||!this.store.bind(config.identity,actual))return;
      this.store.settle(batch,r,this.now());
    }catch{if(!this.closed&&goalMemoryConnectionCurrent(this.config,config))this.store.retry(batch,this.now());}
  }
  async recall(query:string,signal:AbortSignal,beforeAt?:number,afterAt?:number){
    const config=this.config();
    if(!config||this.closed||!this.store.allowsEndpoint(config.identity))return [];
    const activeSignal=goalMemorySignal(config,signal);
    try{
      const health=await config.client.health({role:'sync'},{signal:activeSignal}),binding=lineage(health);
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config)||!health.ok||!binding||!this.store.bind(config.identity,binding)||activeSignal?.aborted)return [];
      const r=await config.client.recall({query,limit:16,maxChars:8000,occurredFrom:afterAt===undefined?undefined:new Date(afterAt).toISOString(),occurredTo:beforeAt===undefined?undefined:new Date(beforeAt).toISOString()},{role:'supervisor'},{signal:activeSignal});
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config)||activeSignal?.aborted)return [];
      const after=lineage(await config.client.health({role:'sync'},{signal:activeSignal}));
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config)||!after||!this.store.bind(config.identity,after)||activeSignal?.aborted)return [];
      const seen=new Set<string>(),candidates=[...(r.activeConstraints??[]),...(r.items??[])].filter(i=>{
        if(i.historicalOnly||i.lifecycleStatus==='retired')return false;
        const key=`${i.targetKind}:${i.id}`;
        if(seen.has(key))return false;
        seen.add(key);return true;
      });
      candidates.sort((a,b)=>(recallPriority(a)-recallPriority(b))||(parseOccurredAt(b.occurredAt)-parseOccurredAt(a.occurredAt)));
      return candidates.slice(0,4).map(i=>({id:i.id,text:i.text.slice(0,2000),basis:i.basis,occurredAt:i.occurredAt,sourceEventIds:i.sourceEventIds,source:'handsight'}));
    }catch{return [];}
  }
  async close(){this.closed=true;
    clearInterval(this.timer);await this.active;}
}
