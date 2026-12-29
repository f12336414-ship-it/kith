import type {MemoryDatasetLineage,MemoryEventBatchItem,MemoryServiceClientPort,MemorySyncEventsResponse} from '../contracts/memory-service-ports.js';
interface Store{
  bind(identity:string,lineage:MemoryDatasetLineage):boolean;
  pending(now:number,limit?:number):MemoryEventBatchItem[];
  settle(batch:readonly MemoryEventBatchItem[],result:MemorySyncEventsResponse,now:number):void;
  retry(batch:readonly MemoryEventBatchItem[],now:number):void;
}
interface Config{identity:string;sourceId:string;client:MemoryServiceClientPort}
function lineage(r:{datasetId?:string;epoch?:number;generationId?:string}):MemoryDatasetLineage|null{
  return r.datasetId&&r.generationId&&Number.isSafeInteger(r.epoch)?{datasetId:r.datasetId,epoch:r.epoch!,generationId:r.generationId}:null;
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
    if(!config||this.closed)return;
    const batch=this.store.pending(this.now());
    if(!batch.length)return;
    try{
      const health=await config.client.health({role:'sync'}),binding=lineage(health);
      if(!health.ok||!binding||!this.store.bind(config.identity,binding))return;
      const r=await config.client.syncEvents({sourceId:config.sourceId,events:batch},{role:'sync'},{expectedGenerationId:binding.generationId});
      const actual=lineage(r);
      if(!actual||!this.store.bind(config.identity,actual))return;
      this.store.settle(batch,r,this.now());
    }catch{this.store.retry(batch,this.now());}
  }
  async recall(query:string,signal:AbortSignal,beforeAt?:number,afterAt?:number){
    const config=this.config();
    if(!config||this.closed)return [];
    try{
      const health=await config.client.health({role:'sync'}),binding=lineage(health);
      if(!health.ok||!binding||!this.store.bind(config.identity,binding)||signal.aborted)return [];
      const r=await config.client.recall({query,limit:4,maxChars:3000,occurredFrom:afterAt===undefined?undefined:new Date(afterAt).toISOString(),occurredTo:beforeAt===undefined?undefined:new Date(beforeAt).toISOString()},{role:'supervisor'},{signal});
      const after=lineage(await config.client.health({role:'sync'}));
      if(!after||!this.store.bind(config.identity,after)||signal.aborted)return [];
      return r.items.filter(i=>!i.historicalOnly&&i.lifecycleStatus!=='retired').slice(0,4).map(i=>({id:i.id,text:i.text.slice(0,2000),basis:i.basis,occurredAt:i.occurredAt,sourceEventIds:i.sourceEventIds,source:'handsight'}));
    }catch{return [];}
  }
  async close(){this.closed=true;
    clearInterval(this.timer);await this.active;}
}
