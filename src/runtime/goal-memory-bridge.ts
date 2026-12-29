import type {MemoryDatasetLineage,MemoryEventBatchItem,MemoryRecallItemDto,MemorySyncEventsResponse} from '../contracts/memory-service-ports.js';
import {goalMemoryConnectionCurrent,goalMemorySignal,type GoalMemoryConnection} from './goal-memory-connection.js';
interface Store{
  allowsEndpoint(identity:string):boolean;
  bind(identity:string,lineage:MemoryDatasetLineage):boolean;
  pending(now:number,limit?:number):MemoryEventBatchItem[];
  settle(batch:readonly MemoryEventBatchItem[],result:MemorySyncEventsResponse,now:number):void;
  retry(batch:readonly MemoryEventBatchItem[],now:number):void;
  changeCursor?():number;
  setChangeCursor?(seq:number):void;
  recordTombstones?(sourceEventIds:readonly string[],meta:{memoryId?:string;operationId?:string;at:number}):number;
}
type Config=GoalMemoryConnection
function lineage(r:{datasetId?:string;epoch?:number;generationId?:string}):MemoryDatasetLineage|null{
  return r.datasetId&&r.generationId&&Number.isSafeInteger(r.epoch)?{datasetId:r.datasetId,epoch:r.epoch!,generationId:r.generationId}:null;
}
function parseOccurredAt(raw:string):number{
  const ms=Date.parse(raw);
  return Number.isFinite(ms)?ms:0;
}
function classifyRecallItem(item:{targetKind?:string;kind?:string;basis?:string;text?:string}):'tier0'|'tier1'|'userEvent'|'taskEvent'|'other'{
  const k=item.kind??'';
  if(item.targetKind==='memory'&&(k==='constraint'||k==='preference'||item.basis==='user_explicit'))return 'tier0';
  if(k==='memory.owner_correction')return 'tier0';
  if(item.targetKind==='memory')return 'tier1';
  if(item.targetKind==='event'&&(k==='chat.user'||k==='user'))return 'userEvent';
  if(k==='task.receipt'||k==='task.status'||k==='mission.status'||k==='mission.node_status'||k==='goal.run.accepted')return 'taskEvent';
  if(k.startsWith('task.')||k.startsWith('mission.')||k.startsWith('goal.')||(k==='chat.system'&&(item.text??'').startsWith('[后台任务回执 ')))return 'taskEvent';
  return 'other';
}
/** Balance structured constraints/preferences, latest user utterances, and task receipts. */
function selectRecallItems(candidates:readonly MemoryRecallItemDto[],limit=4):MemoryRecallItemDto[]{
  type Entry={item:MemoryRecallItemDto;key:string;bucket:ReturnType<typeof classifyRecallItem>;at:number;rank:number};
  const entries:Entry[]=candidates.map((item,rank)=>({item,key:`${item.targetKind}:${item.id}`,bucket:classifyRecallItem(item),at:parseOccurredAt(item.occurredAt),rank}));
  const byRecency=(a:Entry,b:Entry)=>(b.at-a.at)||(a.rank-b.rank);
  const tier0=entries.filter(e=>e.bucket==='tier0').sort(byRecency);
  const tier1=entries.filter(e=>e.bucket==='tier1').sort(byRecency);
  const userEvents=entries.filter(e=>e.bucket==='userEvent').sort(byRecency);
  const taskEvents=entries.filter(e=>e.bucket==='taskEvent').sort(byRecency);
  const others=entries.filter(e=>e.bucket==='other').sort(byRecency);
  const picked=new Map<string,Entry>();
  const add=(e:Entry|undefined)=>{
    if(e&&picked.size<limit&&!picked.has(e.key))picked.set(e.key,e);
  };
  for(const e of [...tier0,...tier1].slice(0,Math.min(2,limit)))add(e);
  const reserved=[userEvents[0],taskEvents[0]].filter((e):e is Entry=>!!e).sort(byRecency);
  for(const e of reserved)add(e);
  const remainingEvents=[...userEvents,...taskEvents].sort(byRecency);
  for(const e of [...tier0,...tier1,...remainingEvents,...others])add(e);
  const order=(b:Entry['bucket'])=>b==='tier0'?0:b==='tier1'?1:(b==='userEvent'||b==='taskEvent')?2:3;
  return [...picked.values()].sort((a,b)=>(order(a.bucket)-order(b.bucket))||byRecency(a,b)).map(e=>e.item);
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
  private async pullRemoteTombstones(config:Config,binding:MemoryDatasetLineage):Promise<void>{
    if(typeof config.client.listChanges!=='function'||!this.store.recordTombstones||!this.store.changeCursor||!this.store.setChangeCursor)return;
    let cursor=this.store.changeCursor();
    for(let pageIdx=0;pageIdx<100;pageIdx++){
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config))return;
      const prevCursor=cursor;
      const page=await config.client.listChanges(cursor,200,{role:'sync'},binding);
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config))return;
      const actual=lineage(page);
      if(actual&&!this.store.bind(config.identity,actual))return;
      const changes=Array.isArray(page.changes)?page.changes:[];
      const deletedIds=changes.filter(ch=>ch.targetKind==='event'&&(ch.operation==='event_deleted'||ch.operation==='event_tombstoned')).map(ch=>ch.targetId);
      if(deletedIds.length)this.store.recordTombstones(deletedIds,{at:this.now()});
      const maxChangeSeq=changes.length?Math.max(...changes.map(c=>c.seq)):cursor;
      const nextSeq=Math.max(cursor,maxChangeSeq,changes.length<200?Math.max(cursor,page.committedSeq??cursor):cursor);
      if(nextSeq>cursor){
        this.store.setChangeCursor(nextSeq);
        cursor=nextSeq;
      }
      if(changes.length<200||nextSeq<=prevCursor)break;
    }
  }
  async sync(){
    const config=this.config();
    if(!config||this.closed||!this.store.allowsEndpoint(config.identity))return;
    let batch:MemoryEventBatchItem[]=[];
    try{
      const health=await config.client.health({role:'sync'},{signal:config.signal}),binding=lineage(health);
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config)||!health.ok||!binding||!this.store.bind(config.identity,binding))return;
      await this.pullRemoteTombstones(config,binding);
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config))return;
      batch=this.store.pending(this.now());
      if(!batch.length)return;
      const r=await config.client.syncEvents({sourceId:config.sourceId,events:batch},{role:'sync'},{expectedGenerationId:binding.generationId,signal:config.signal});
      const actual=lineage(r);
      if(this.closed||!goalMemoryConnectionCurrent(this.config,config)||!actual||!this.store.bind(config.identity,actual))return;
      this.store.settle(batch,r,this.now());
    }catch{if(batch.length&&!this.closed&&goalMemoryConnectionCurrent(this.config,config))this.store.retry(batch,this.now());}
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
      return selectRecallItems(candidates,4).map(i=>({id:i.id,text:i.text.slice(0,2000),basis:i.basis,occurredAt:i.occurredAt,sourceEventIds:i.sourceEventIds,source:'handsight'}));
    }catch{return [];}
  }
  async close(){this.closed=true;
    clearInterval(this.timer);await this.active;}
}
