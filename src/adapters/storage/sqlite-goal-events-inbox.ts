import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import type {GoalSourceEvent,GoalEventSubscription,GoalEventDelivery} from '../../contracts/goal-event-trigger.js';
import type {EmailInboxCursor,EmailInboxPollResult} from '../../contracts/email-types.js';
const hash=(s:unknown)=>createHash('sha256').update(JSON.stringify(s)).digest('hex');
export class SqliteGoalEventInbox{
  constructor(private readonly db:DatabaseSync,private readonly sanitize:(text:string)=>string){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_source_cursors(source_id TEXT PRIMARY KEY,version TEXT NOT NULL,cursor_json TEXT NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_source_events(source_id TEXT NOT NULL,event_id TEXT NOT NULL,event_type TEXT NOT NULL,at INTEGER NOT NULL,data_json TEXT NOT NULL,PRIMARY KEY(source_id,event_id));
      CREATE TABLE IF NOT EXISTS goal_event_deliveries(goal_id TEXT NOT NULL,goal_revision INTEGER NOT NULL,trigger_id TEXT NOT NULL,trigger_key TEXT NOT NULL,source_id TEXT NOT NULL,event_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN('pending','dispatched','skipped')),PRIMARY KEY(goal_id,goal_revision,trigger_id,source_id,event_id),UNIQUE(goal_id,trigger_key),
        FOREIGN KEY(source_id,event_id) REFERENCES goal_source_events(source_id,event_id));`);
  }
  cursor(sourceId:string,version:string):EmailInboxCursor|undefined{
    const r=this.db.prepare('SELECT * FROM goal_source_cursors WHERE source_id=? AND version=?').get(sourceId,version);
    return r?JSON.parse(String(r.cursor_json)):undefined;
  }
  /** Cursor and every matching delivery commit atomically, before any Run is started. */
  acceptEmail(sourceId:string,version:string,result:EmailInboxPollResult,subscriptions:readonly GoalEventSubscription[],now:number){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const m of result.messages){
        if(result.baseline)throw Error('Baseline must not replay old messages');
        const eventId=hash([result.cursor.mailboxId,result.cursor.uidValidity,m.uid]),event:GoalSourceEvent={sourceId,eventId,eventType:'email.received',at:now,data:{uid:m.uid,uidValidity:result.cursor.uidValidity,subject:this.sanitize(m.subject).slice(0,500),from:this.sanitize(m.from).slice(0,500),date:m.date??null}};
        const inserted=this.db.prepare('INSERT OR IGNORE INTO goal_source_events VALUES(?,?,?,?,?)').run(sourceId,eventId,event.eventType,event.at,JSON.stringify(event.data)).changes===1;
        if(!inserted)continue;
        for(const sub of subscriptions){
          const key='event:'+hash([sub.triggerId,sourceId,eventId]);
          this.db.prepare("INSERT OR IGNORE INTO goal_event_deliveries VALUES(?,?,?,?,?,?,'pending')").run(sub.goalId,sub.goalRevision,sub.triggerId,key,sourceId,eventId);
        }
      }
      this.db.prepare('INSERT INTO goal_source_cursors VALUES(?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET version=excluded.version,cursor_json=excluded.cursor_json,updated_at=excluded.updated_at').run(sourceId,version,JSON.stringify(result.cursor),now);
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  /** Record a verified cross-Goal event and enqueue pending deliveries atomically. */
  acceptGoalEvent(sourceGoalId:string,eventId:string,eventType:string,data:Record<string,unknown>,subscriptions:readonly GoalEventSubscription[],now:number):number{
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const inserted=this.db.prepare('INSERT OR IGNORE INTO goal_source_events VALUES(?,?,?,?,?)')
        .run(sourceGoalId,eventId,eventType,now,JSON.stringify(data)).changes===1;
      let count=0;
      if(inserted){
        for(const sub of subscriptions){
          const key='event:'+hash([sub.triggerId,sourceGoalId,eventId]);
          const res=this.db.prepare("INSERT OR IGNORE INTO goal_event_deliveries VALUES(?,?,?,?,?,?,'pending')")
            .run(sub.goalId,sub.goalRevision,sub.triggerId,key,sourceGoalId,eventId);
          count+=Number(res.changes);
        }
      }
      this.db.exec('COMMIT');
      return count;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  private row(r:Record<string,unknown>):GoalEventDelivery{return {goalId:String(r.goal_id),goalRevision:Number(r.goal_revision),triggerId:String(r.trigger_id),key:String(r.trigger_key),event:{sourceId:String(r.source_id),eventId:String(r.event_id),eventType:String(r.event_type),at:Number(r.at),data:JSON.parse(String(r.data_json))}};}
  pending(){return this.db.prepare("SELECT * FROM (SELECT d.*,e.event_type,e.at,e.data_json,row_number() OVER(PARTITION BY d.goal_id ORDER BY e.at,d.rowid) position FROM goal_event_deliveries d JOIN goal_source_events e ON e.source_id=d.source_id AND e.event_id=d.event_id WHERE d.state='pending') ORDER BY position,at LIMIT 128").all().map(r=>this.row(r));}
  event(goalId:string,key:string){const r=this.db.prepare('SELECT d.*,e.event_type,e.at,e.data_json FROM goal_event_deliveries d JOIN goal_source_events e ON e.source_id=d.source_id AND e.event_id=d.event_id WHERE d.goal_id=? AND d.trigger_key=?').get(goalId,key);return r?this.row(r).event:null;}
  settle(goalId:string,key:string,dispatched:boolean){return this.db.prepare("UPDATE goal_event_deliveries SET state=? WHERE goal_id=? AND trigger_key=? AND state='pending'").run(dispatched?'dispatched':'skipped',goalId,key).changes===1;}
}
