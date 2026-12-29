import type {DatabaseSync} from 'node:sqlite';
import type {MemoryDatasetLineage,MemoryEventBatchItem,MemorySyncEventsResponse} from '../../contracts/memory-service-ports.js';
export class SqliteGoalMemory{
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_memory_outbox(message_id TEXT PRIMARY KEY REFERENCES goal_chat_messages(id),state TEXT NOT NULL CHECK(state IN('pending','acked','blocked')),attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,remote_event_id TEXT,reason TEXT);
      CREATE TRIGGER IF NOT EXISTS goal_memory_capture AFTER INSERT ON goal_chat_messages BEGIN INSERT OR IGNORE INTO goal_memory_outbox(message_id,state) VALUES(new.id,'pending'); END;
      CREATE TABLE IF NOT EXISTS goal_memory_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),identity TEXT NOT NULL,lineage_json TEXT NOT NULL,blocked TEXT);
      INSERT OR IGNORE INTO goal_memory_outbox(message_id,state) SELECT id,'pending' FROM goal_chat_messages WHERE id NOT LIKE 'legacy:%';`);
  }
  bind(identity:string,lineage:MemoryDatasetLineage){
    const json=JSON.stringify(lineage),row=this.db.prepare('SELECT * FROM goal_memory_binding').get();
    if(!row){this.db.prepare('INSERT INTO goal_memory_binding VALUES(1,?,?,NULL)').run(identity,json);return true;}
    if(row.identity!==identity||row.lineage_json!==json){this.db.prepare("UPDATE goal_memory_binding SET blocked='memory_dataset_or_endpoint_changed'").run();return false;}
    return row.blocked===null;
  }
  pending(now:number,limit=16):MemoryEventBatchItem[]{
    return this.db.prepare("SELECT m.* FROM goal_memory_outbox o JOIN goal_chat_messages m ON m.id=o.message_id WHERE o.state='pending' AND o.next_at<=? ORDER BY m.rowid LIMIT ?").all(now,Math.max(1,Math.min(32,limit))).map(r=>({sourceEventId:'goal-chat:'+String(r.id),kind:'chat.'+String(r.role),actor:String(r.role),body:String(r.text),occurredAt:new Date(Number(r.at)).toISOString(),sensitivity:'private',context:{conversationId:'goal-main',originScope:'main',originMessageId:String(r.id)}}));
  }
  settle(batch:readonly MemoryEventBatchItem[],result:MemorySyncEventsResponse,now:number){
    const refs=new Map(result.results.map(r=>[r.sourceEventId,r]));
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const event of batch){
        const id=event.sourceEventId.slice('goal-chat:'.length),r=refs.get(event.sourceEventId);
        if(r&&(r.status==='inserted'||r.status==='deduplicated')&&r.eventId)this.db.prepare("UPDATE goal_memory_outbox SET state='acked',remote_event_id=?,reason=NULL WHERE message_id=? AND state='pending'").run(r.eventId,id);
        else if(r&&['conflict','tombstoned','missing_artifact'].includes(r.status))this.db.prepare("UPDATE goal_memory_outbox SET state='blocked',reason=? WHERE message_id=? AND state='pending'").run(r.status,id);
        else this.db.prepare("UPDATE goal_memory_outbox SET attempts=attempts+1,next_at=?,reason='receipt_unverified' WHERE message_id=? AND state='pending'").run(now+30000,id);
      }
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  retry(batch:readonly MemoryEventBatchItem[],now:number){
    for(const e of batch)this.db.prepare("UPDATE goal_memory_outbox SET attempts=attempts+1,next_at=?,reason='memory_engine_unavailable' WHERE message_id=? AND state='pending'").run(now+30000,e.sourceEventId.slice('goal-chat:'.length));
  }
  health(){const rows=this.db.prepare('SELECT state,count(*) n FROM goal_memory_outbox GROUP BY state').all();
    return {counts:Object.fromEntries(rows.map(r=>[r.state,Number(r.n)])),blocked:this.db.prepare('SELECT blocked FROM goal_memory_binding').get()?.blocked??null};}
}
