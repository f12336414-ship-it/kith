import type {DatabaseSync} from 'node:sqlite';
/** Read-only projections of migrated records; never executable task or authorization data. */
export class SqliteGoalLegacyHistory{
  constructor(private readonly db:DatabaseSync,private readonly sanitize:(text:string)=>string){}
  private has(table:string){return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
  private safe(v:unknown):unknown{
    if(typeof v==='string')return this.sanitize(v);
    if(Array.isArray(v))return v.map(x=>this.safe(x));
    if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,this.safe(x)]));
    return v;
  }
  private workMessages(id:string,before:number|undefined){
    if(!this.has('goal_legacy_work_messages'))return {workMessages:[],workMessageCount:0,workMessageNextBefore:null};
    const count=Number(this.db.prepare('SELECT count(*) n FROM goal_legacy_work_messages WHERE goal_id=?').get(id)!.n);
    let at=Number.MAX_SAFE_INTEGER,cursor=Number.MAX_SAFE_INTEGER;
    if(before!==undefined){
      if(!Number.isSafeInteger(before)||before<1)throw Error('Invalid Work history cursor');
      const anchor=this.db.prepare('SELECT COALESCE(created_at_ms,-1) at FROM goal_legacy_work_messages WHERE rowid=? AND goal_id=?').get(before,id);
      if(!anchor)throw Error('Unknown Work history cursor in this Goal');
      at=Number(anchor.at);cursor=before;
    }
    const messages:Array<{id:string;role:string;createdAt:string|null;contentPreview:string;truncated:boolean;sourceMonth:string|null}>=[];
    let nextBefore:number|null=null,oldest=0;
    const query=this.db.prepare(`SELECT rowid AS cursor,* FROM goal_legacy_work_messages WHERE goal_id=?
      AND (COALESCE(created_at_ms,-1)<? OR (COALESCE(created_at_ms,-1)=? AND rowid<?))
      ORDER BY COALESCE(created_at_ms,-1) DESC,rowid DESC LIMIT 101`);
    for(const r of query.iterate(id,at,at,cursor)){
      if(messages.length===100){nextBefore=oldest;break;}
      const text=this.sanitize(String(r.body_text));
      messages.push({id:this.sanitize(String(r.message_id)),role:String(r.role),createdAt:r.created_at===null?null:this.sanitize(String(r.created_at)),
        contentPreview:text.slice(0,12000),truncated:text.length>12000,sourceMonth:r.source_month===null?null:String(r.source_month)});
      oldest=Number(r.cursor);
    }
    return {workMessages:messages.reverse(),workMessageCount:count,workMessageNextBefore:nextBefore};
  }
  goal(id:string,workMessagesBefore?:number){
    if(!this.has('goal_legacy_index'))return null;
    const row=this.db.prepare("SELECT source_table,source_id,original_state,title FROM goal_legacy_index WHERE goal_id=? AND source_table IN('workstreams','missions')").get(id);
    if(!row)return null;
    const meta=this.has('goal_legacy_work_config')?this.db.prepare('SELECT metadata_json FROM goal_legacy_work_config WHERE goal_id=?').get(id):undefined;
    const joins=this.has('goal_legacy_links');
    const membership=joins?'EXISTS(SELECT 1 FROM goal_legacy_links l WHERE l.source_table=i.source_table AND l.source_id=i.source_id AND l.goal_id=?)':'i.goal_id=?';
    const history=this.db.prepare("SELECT i.source_table,i.source_id,i.original_state,i.title FROM goal_legacy_index i WHERE "+membership+" AND i.source_table NOT IN ('workstreams','missions','messages') ORDER BY i.rowid DESC LIMIT 100").all(id).map(r=>{
      const receipt=r.source_table==='tasks'&&this.has('goal_legacy_task_receipts')?this.db.prepare('SELECT * FROM goal_legacy_task_receipts WHERE task_id=?').get(String(r.source_id)):null;
      return {table:String(r.source_table),id:String(r.source_id),state:String(r.original_state),title:this.sanitize(String(r.title)),receiptPreview:receipt?this.sanitize(String(receipt.receipt_preview)):null,updatedAt:receipt?String(receipt.updated_at):null};
    });
    const inventory=this.has('goal_legacy_trigger_mappings');
    const unmappedTriggerCount=inventory?Number(this.db.prepare("SELECT count(*) n FROM goal_legacy_trigger_mappings WHERE goal_id=? AND disposition='untranslated'").get(id)!.n):null;
    const triggerCoverage=inventory?this.db.prepare("SELECT * FROM goal_legacy_trigger_mappings WHERE goal_id=? ORDER BY (disposition='untranslated') DESC,source_table,source_id LIMIT 64").all(id).map(r=>({table:r.source_table,id:r.source_id,disposition:r.disposition,reason:r.reason,triggerId:r.trigger_id,details:JSON.parse(String(r.details_json))})):[];
    // Unattributed confirmed writes cannot safely be assumed unrelated. This is read-only evidence, never a grant or new receipt.
    const historicalEffectCount=joins&&this.has('goal_legacy_confirmed_effects')?Number(this.db.prepare(`SELECT count(*) n FROM goal_legacy_confirmed_effects e WHERE
      EXISTS(SELECT 1 FROM goal_legacy_links l WHERE l.source_table='external_actions' AND l.source_id=e.source_id AND l.goal_id=?)
      OR NOT EXISTS(SELECT 1 FROM goal_legacy_links l WHERE l.source_table='external_actions' AND l.source_id=e.source_id)`).get(id)!.n):null;
    const historicalWriteTaskCount=joins&&this.has('goal_legacy_task_effect_keys')?Number(this.db.prepare(`SELECT count(*) n FROM goal_legacy_task_effect_keys e WHERE e.possible_write=1 AND
      (EXISTS(SELECT 1 FROM goal_legacy_links l WHERE l.source_table='tasks' AND l.source_id=e.task_id AND l.goal_id=?)
      OR NOT EXISTS(SELECT 1 FROM goal_legacy_links l WHERE l.source_table='tasks' AND l.source_id=e.task_id))`).get(id)!.n):null;
    const metadata=meta?this.safe({...JSON.parse(String(meta.metadata_json)),unmappedTriggerCount,triggerCoverage,historicalEffectCount,historicalWriteTaskCount}):null;
    return {sourceTable:String(row.source_table),sourceId:String(row.source_id),originalState:String(row.original_state),title:this.sanitize(String(row.title)),metadata,unmappedTriggerCount,historicalEffectCount,historicalWriteTaskCount,history,...this.workMessages(id,workMessagesBefore)};
  }
}
