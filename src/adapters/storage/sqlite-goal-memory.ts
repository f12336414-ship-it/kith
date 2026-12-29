import type {DatabaseSync} from 'node:sqlite';
import type {MemoryDatasetLineage,MemoryEventBatchItem,MemorySyncEventsResponse} from '../../contracts/memory-service-ports.js';
function event(r:Record<string,unknown>):MemoryEventBatchItem{
  const id=String(r.id);
  return {sourceEventId:'goal-chat:'+id,kind:id.startsWith('memory-correction:')?'memory.owner_correction':'chat.'+String(r.role),actor:String(r.role),body:String(r.text),occurredAt:new Date(Number(r.at)).toISOString(),sensitivity:'private',context:{conversationId:'goal-main',originScope:'main',originMessageId:id}};
}
export class SqliteGoalMemory{
  constructor(private readonly db:DatabaseSync,private readonly sanitize:(text:string)=>string=x=>x){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_memory_outbox(message_id TEXT PRIMARY KEY REFERENCES goal_chat_messages(id),state TEXT NOT NULL CHECK(state IN('pending','acked','blocked')),attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,remote_event_id TEXT,reason TEXT);
      CREATE TRIGGER IF NOT EXISTS goal_memory_capture AFTER INSERT ON goal_chat_messages BEGIN INSERT OR IGNORE INTO goal_memory_outbox(message_id,state) VALUES(new.id,'pending'); END;
      CREATE TABLE IF NOT EXISTS goal_memory_run_outbox(run_id TEXT PRIMARY KEY,state TEXT NOT NULL CHECK(state IN('pending','acked','blocked')),at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,remote_event_id TEXT,reason TEXT);
      CREATE TABLE IF NOT EXISTS goal_memory_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),identity TEXT NOT NULL,lineage_json TEXT NOT NULL,blocked TEXT);
      CREATE TABLE IF NOT EXISTS goal_memory_tombstones(source_event_id TEXT PRIMARY KEY,remote_event_id TEXT,memory_id TEXT,operation_id TEXT,at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_goal_memory_tombstones_remote ON goal_memory_tombstones(remote_event_id);
      CREATE TABLE IF NOT EXISTS goal_memory_sync_cursor(singleton INTEGER PRIMARY KEY CHECK(singleton=1),seq INTEGER NOT NULL);
      INSERT OR IGNORE INTO goal_memory_outbox(message_id,state) SELECT id,'pending' FROM goal_chat_messages WHERE id NOT LIKE 'legacy:%';`);
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_events'").get())db.exec(`CREATE TRIGGER IF NOT EXISTS goal_memory_run_capture AFTER INSERT ON goal_events WHEN new.type='run.accepted' BEGIN
      INSERT OR IGNORE INTO goal_memory_run_outbox(run_id,state,at) VALUES(new.subject_id,'pending',new.at); END;
      INSERT OR IGNORE INTO goal_memory_run_outbox(run_id,state,at) SELECT subject_id,'pending',at FROM goal_events WHERE type='run.accepted';`);
  }
  changeCursor():number{
    const row=this.db.prepare('SELECT seq FROM goal_memory_sync_cursor WHERE singleton=1').get();
    return row?Number(row.seq):0;
  }
  setChangeCursor(seq:number):void{
    if(!Number.isSafeInteger(seq)||seq<0)return;
    this.db.prepare('INSERT INTO goal_memory_sync_cursor(singleton,seq) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET seq=excluded.seq').run(seq);
  }
  trackedSourceEventIds(limit?:number,offset=0):string[]{
    const chatGuard=this.notTombstoned('goal-chat:','goal_memory_outbox','message_id');
    const runGuard=this.notTombstoned('goal-run:','goal_memory_run_outbox','run_id');
    const sql=`SELECT 'goal-chat:'||goal_memory_outbox.message_id sid FROM goal_memory_outbox WHERE ${chatGuard} UNION ALL SELECT 'goal-run:'||goal_memory_run_outbox.run_id sid FROM goal_memory_run_outbox WHERE ${runGuard} ORDER BY sid`;
    const off=Number.isFinite(offset)?Math.max(0,Math.floor(offset)):0;
    if(limit===undefined||!Number.isFinite(limit)){
      return off>0
        ?this.db.prepare(`${sql} LIMIT -1 OFFSET ?`).all(off).map(r=>String(r.sid))
        :this.db.prepare(sql).all().map(r=>String(r.sid));
    }
    const n=Math.max(0,Math.floor(limit));
    if(n===0)return [];
    return this.db.prepare(`${sql} LIMIT ? OFFSET ?`).all(n,off).map(r=>String(r.sid));
  }
  private notTombstoned(prefix:'goal-chat:'|'goal-run:',table:'goal_memory_outbox'|'goal_memory_run_outbox',col:'message_id'|'run_id'){
    return `(${table}.reason IS NULL OR ${table}.reason!='forgotten') AND NOT EXISTS(SELECT 1 FROM goal_memory_tombstones t WHERE t.source_event_id='${prefix}'||${table}.${col} OR (${table}.remote_event_id IS NOT NULL AND t.remote_event_id=${table}.remote_event_id))`;
  }
  /** Persist local tombstones for withdrawn source event IDs or remote event IDs. */
  recordTombstones(sourceEventIds:readonly string[],meta:{memoryId?:string;operationId?:string;at:number}){
    const ids=[...new Set(sourceEventIds.map(x=>x.trim()).filter(Boolean))];
    if(!ids.length)return 0;
    const upsert=this.db.prepare('INSERT INTO goal_memory_tombstones(source_event_id,remote_event_id,memory_id,operation_id,at) VALUES(?,?,?,?,?) ON CONFLICT(source_event_id) DO UPDATE SET remote_event_id=COALESCE(excluded.remote_event_id,goal_memory_tombstones.remote_event_id),memory_id=COALESCE(excluded.memory_id,goal_memory_tombstones.memory_id),operation_id=COALESCE(excluded.operation_id,goal_memory_tombstones.operation_id)');
    let recorded=0;
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const id of ids){
        if(id.startsWith('goal-chat:')){
          const msgId=id.slice('goal-chat:'.length);
          const row=this.db.prepare('SELECT remote_event_id FROM goal_memory_outbox WHERE message_id=?').get(msgId);
          upsert.run(id,row?.remote_event_id??null,meta.memoryId??null,meta.operationId??null,meta.at);
          this.db.prepare("UPDATE goal_memory_outbox SET state='acked',reason='forgotten' WHERE message_id=?").run(msgId);
          recorded++;
        }else if(id.startsWith('goal-run:')){
          const runId=id.slice('goal-run:'.length);
          const row=this.db.prepare('SELECT remote_event_id FROM goal_memory_run_outbox WHERE run_id=?').get(runId);
          upsert.run(id,row?.remote_event_id??null,meta.memoryId??null,meta.operationId??null,meta.at);
          this.db.prepare("UPDATE goal_memory_run_outbox SET state='acked',reason='forgotten' WHERE run_id=?").run(runId);
          recorded++;
        }else{
          const chats=this.db.prepare('SELECT message_id FROM goal_memory_outbox WHERE remote_event_id=?').all(id);
          const runs=this.db.prepare('SELECT run_id FROM goal_memory_run_outbox WHERE remote_event_id=?').all(id);
          for(const c of chats){
            upsert.run('goal-chat:'+String(c.message_id),id,meta.memoryId??null,meta.operationId??null,meta.at);
            this.db.prepare("UPDATE goal_memory_outbox SET state='acked',reason='forgotten' WHERE message_id=?").run(c.message_id);
            recorded++;
          }
          for(const r of runs){
            upsert.run('goal-run:'+String(r.run_id),id,meta.memoryId??null,meta.operationId??null,meta.at);
            this.db.prepare("UPDATE goal_memory_run_outbox SET state='acked',reason='forgotten' WHERE run_id=?").run(r.run_id);
            recorded++;
          }
          if(!chats.length&&!runs.length){
            upsert.run('remote:'+id,id,meta.memoryId??null,meta.operationId??null,meta.at);
            recorded++;
          }
        }
      }
      this.db.exec('COMMIT');
      return recorded;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  /** Fence a previously bound endpoint before even sending a health request with credentials. */
  allowsEndpoint(identity:string){
    const row=this.db.prepare('SELECT identity,blocked FROM goal_memory_binding').get();
    if(!row)return true;
    if(row.identity!==identity){this.db.prepare("UPDATE goal_memory_binding SET blocked='memory_dataset_or_endpoint_changed'").run();return false;}
    return row.blocked===null;
  }
  bind(identity:string,lineage:MemoryDatasetLineage){
    if(!this.allowsEndpoint(identity))return false;
    const json=JSON.stringify(lineage),row=this.db.prepare('SELECT * FROM goal_memory_binding').get();
    if(!row){this.db.prepare('INSERT INTO goal_memory_binding VALUES(1,?,?,NULL)').run(identity,json);return true;}
    if(row.identity!==identity||row.lineage_json!==json){this.db.prepare("UPDATE goal_memory_binding SET blocked='memory_dataset_or_endpoint_changed'").run();return false;}
    return row.blocked===null;
  }
  rebind(identity:string,lineage:MemoryDatasetLineage){
    const json=JSON.stringify(lineage);
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const row=this.db.prepare('SELECT identity,lineage_json FROM goal_memory_binding WHERE singleton=1').get();
      const changed=!row||row.identity!==identity||row.lineage_json!==json;
      this.db.prepare('INSERT INTO goal_memory_binding(singleton,identity,lineage_json,blocked) VALUES(1,?,?,NULL) ON CONFLICT(singleton) DO UPDATE SET identity=excluded.identity,lineage_json=excluded.lineage_json,blocked=NULL').run(identity,json);
      const chatGuard=this.notTombstoned('goal-chat:','goal_memory_outbox','message_id');
      const runGuard=this.notTombstoned('goal-run:','goal_memory_run_outbox','run_id');
      if(changed){
        this.db.prepare('INSERT INTO goal_memory_sync_cursor(singleton,seq) VALUES(1,0) ON CONFLICT(singleton) DO UPDATE SET seq=0').run();
        this.db.prepare(`UPDATE goal_memory_outbox SET state='pending',attempts=0,next_at=0,reason=NULL WHERE ${chatGuard}`).run();
        this.db.prepare(`UPDATE goal_memory_run_outbox SET state='pending',attempts=0,next_at=0,reason=NULL WHERE ${runGuard}`).run();
      }else{
        this.db.prepare(`UPDATE goal_memory_outbox SET state='pending',attempts=0,next_at=0,reason=NULL WHERE state='blocked' AND ${chatGuard}`).run();
        this.db.prepare(`UPDATE goal_memory_run_outbox SET state='pending',attempts=0,next_at=0,reason=NULL WHERE state='blocked' AND ${runGuard}`).run();
      }
      this.db.exec('COMMIT');
      return true;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  pending(now:number,limit=16):MemoryEventBatchItem[]{
    const n=Math.max(1,Math.min(32,limit));
    const chat=this.db.prepare("SELECT m.* FROM goal_memory_outbox o JOIN goal_chat_messages m ON m.id=o.message_id WHERE o.state='pending' AND o.next_at<=? AND (o.reason IS NULL OR o.reason!='forgotten') AND NOT EXISTS(SELECT 1 FROM goal_memory_tombstones t WHERE t.source_event_id='goal-chat:'||o.message_id OR (o.remote_event_id IS NOT NULL AND t.remote_event_id=o.remote_event_id)) ORDER BY m.rowid LIMIT ?").all(now,n).map(event);
    const runs=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_runs'").get()?this.db.prepare("SELECT r.id,r.goal_id,r.definition_json,r.accepted_evidence,o.at FROM goal_memory_run_outbox o JOIN goal_runs r ON r.id=o.run_id WHERE o.state='pending' AND o.next_at<=? AND (o.reason IS NULL OR o.reason!='forgotten') AND NOT EXISTS(SELECT 1 FROM goal_memory_tombstones t WHERE t.source_event_id='goal-run:'||o.run_id OR (o.remote_event_id IS NOT NULL AND t.remote_event_id=o.remote_event_id)) AND r.state='succeeded' ORDER BY o.at LIMIT ?").all(now,n).map(r=>{
      const g=JSON.parse(String(r.definition_json)) as {title:string;kind:string;acceptance:string[]};
      return {sourceEventId:'goal-run:'+String(r.id),kind:'goal.run.accepted',actor:'assistant',body:this.sanitize(JSON.stringify({goalId:r.goal_id,runId:r.id,title:g.title,kind:g.kind,acceptance:g.acceptance,verifiedEvidence:r.accepted_evidence})).slice(0,8000),occurredAt:new Date(Number(r.at)).toISOString(),sensitivity:'private' as const,context:{conversationId:'goal-main',originScope:'goal-run'}};
    }):[];
    return [...chat,...runs].sort((a,b)=>a.occurredAt.localeCompare(b.occurredAt)).slice(0,n);
  }
  private target(sourceEventId:string){
    if(sourceEventId.startsWith('goal-chat:'))return {table:'goal_memory_outbox',column:'message_id',id:sourceEventId.slice('goal-chat:'.length)};
    if(sourceEventId.startsWith('goal-run:'))return {table:'goal_memory_run_outbox',column:'run_id',id:sourceEventId.slice('goal-run:'.length)};
    throw Error('Unknown memory outbox source');
  }
  recordOwnerCorrection(operationId:string,memoryId:string,value:string,now:number){
    if(!/^[a-f0-9-]{36}$/.test(operationId)||!memoryId.trim()||memoryId.length>256||!value.trim()||value.length>4000)return null;
    const id='memory-correction:'+operationId,text='用户更正长期记忆 ['+memoryId+']：'+value;
    this.db.prepare("INSERT OR IGNORE INTO goal_chat_messages VALUES(?,'user',?,?)").run(id,text,now);
    const r=this.db.prepare('SELECT * FROM goal_chat_messages WHERE id=?').get(id);
    return r&&r.role==='user'&&r.text===text?event(r):null;
  }
  settle(batch:readonly MemoryEventBatchItem[],result:MemorySyncEventsResponse,now:number){
    const refs=new Map(result.results.map(r=>[r.sourceEventId,r]));
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const event of batch){
        const {table,column,id}=this.target(event.sourceEventId),r=refs.get(event.sourceEventId);
        if(r&&(r.status==='inserted'||r.status==='deduplicated')&&r.eventId)this.db.prepare(`UPDATE ${table} SET state='acked',remote_event_id=?,reason=NULL WHERE ${column}=? AND state='pending' AND (reason IS NULL OR reason!='forgotten')`).run(r.eventId,id);
        else if(r&&r.status==='tombstoned'){
          const row=this.db.prepare(`SELECT remote_event_id FROM ${table} WHERE ${column}=?`).get(id);
          this.db.prepare('INSERT INTO goal_memory_tombstones(source_event_id,remote_event_id,memory_id,operation_id,at) VALUES(?,?,NULL,NULL,?) ON CONFLICT(source_event_id) DO UPDATE SET remote_event_id=COALESCE(excluded.remote_event_id,goal_memory_tombstones.remote_event_id)').run(event.sourceEventId,row?.remote_event_id??null,now);
          this.db.prepare(`UPDATE ${table} SET state='acked',reason='forgotten' WHERE ${column}=?`).run(id);
        }
        else if(r&&['conflict','missing_artifact'].includes(r.status))this.db.prepare(`UPDATE ${table} SET state='blocked',reason=? WHERE ${column}=? AND state='pending' AND (reason IS NULL OR reason!='forgotten')`).run(r.status,id);
        else this.db.prepare(`UPDATE ${table} SET attempts=attempts+1,next_at=?,reason='receipt_unverified' WHERE ${column}=? AND state='pending' AND (reason IS NULL OR reason!='forgotten')`).run(now+30000,id);
      }
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  retry(batch:readonly MemoryEventBatchItem[],now:number){
    for(const e of batch){const {table,column,id}=this.target(e.sourceEventId);
      this.db.prepare(`UPDATE ${table} SET attempts=attempts+1,next_at=?,reason='memory_engine_unavailable' WHERE ${column}=? AND state='pending' AND (reason IS NULL OR reason!='forgotten')`).run(now+30000,id);}
  }
  health(){const rows=this.db.prepare(`SELECT s state,count(*) n FROM (
      SELECT CASE WHEN o.reason='forgotten' OR EXISTS(SELECT 1 FROM goal_memory_tombstones t WHERE t.source_event_id='goal-chat:'||o.message_id OR (o.remote_event_id IS NOT NULL AND t.remote_event_id=o.remote_event_id)) THEN 'forgotten' ELSE o.state END s FROM goal_memory_outbox o
      UNION ALL
      SELECT CASE WHEN o.reason='forgotten' OR EXISTS(SELECT 1 FROM goal_memory_tombstones t WHERE t.source_event_id='goal-run:'||o.run_id OR (o.remote_event_id IS NOT NULL AND t.remote_event_id=o.remote_event_id)) THEN 'forgotten' ELSE o.state END s FROM goal_memory_run_outbox o
    ) GROUP BY s`).all();
    return {counts:Object.fromEntries(rows.map(r=>[r.state,Number(r.n)])),blocked:this.db.prepare('SELECT blocked FROM goal_memory_binding').get()?.blocked??null};}
}
