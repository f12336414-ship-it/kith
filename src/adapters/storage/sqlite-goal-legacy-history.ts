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
  goal(id:string){
    if(!this.has('goal_legacy_index'))return null;
    const row=this.db.prepare("SELECT source_table,source_id,original_state,title FROM goal_legacy_index WHERE goal_id=? AND source_table IN('workstreams','missions')").get(id);
    if(!row)return null;
    const meta=this.has('goal_legacy_work_config')?this.db.prepare('SELECT metadata_json FROM goal_legacy_work_config WHERE goal_id=?').get(id):undefined;
    const history=this.db.prepare("SELECT source_table,source_id,original_state,title FROM goal_legacy_index WHERE goal_id=? AND source_table NOT IN ('workstreams','missions') ORDER BY rowid DESC LIMIT 100").all(id).map(r=>{
      const receipt=r.source_table==='tasks'&&this.has('goal_legacy_task_receipts')?this.db.prepare('SELECT * FROM goal_legacy_task_receipts WHERE task_id=?').get(String(r.source_id)):null;
      return {table:String(r.source_table),id:String(r.source_id),state:String(r.original_state),title:this.sanitize(String(r.title)),receiptPreview:receipt?this.sanitize(String(receipt.receipt_preview)):null,updatedAt:receipt?String(receipt.updated_at):null};
    });
    return {sourceTable:String(row.source_table),sourceId:String(row.source_id),originalState:String(row.original_state),title:this.sanitize(String(row.title)),metadata:meta?this.safe(JSON.parse(String(meta.metadata_json))):null,history};
  }
}
