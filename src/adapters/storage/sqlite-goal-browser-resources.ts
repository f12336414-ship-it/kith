import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {GoalBrowserContext,GoalBrowserJournal,GoalBrowserResource,GoalCsdnWriteLedger,GoalCsdnWriteRecord} from '../../contracts/goal-browser.js';
function row(r:Record<string,unknown>):GoalBrowserResource{return {id:String(r.id),attemptId:String(r.attempt_id),daemon:String(r.daemon),endpoint:String(r.endpoint),marker:String(r.marker),targetId:r.target_id===null?null:String(r.target_id),navigationAdmitted:r.navigation_admitted===1,cleaned:r.cleaned===1};}
function csdnRow(r:Record<string,unknown>):GoalCsdnWriteRecord{return {logicalKey:String(r.logical_key),capability:String(r.capability),account:String(r.account),state:r.state as GoalCsdnWriteRecord['state'],externalId:r.external_id===null?null:String(r.external_id),actionId:r.action_id===null?null:String(r.action_id),meta:r.meta===null?null:String(r.meta),at:Number(r.at)};}
export class SqliteGoalBrowserResources implements GoalBrowserJournal,GoalCsdnWriteLedger{
  constructor(private readonly db:DatabaseSync,private readonly active:(c:GoalBrowserContext,now:number)=>boolean){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_browser_resources(id TEXT PRIMARY KEY REFERENCES goal_execution_resources(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),daemon TEXT NOT NULL,endpoint TEXT NOT NULL,marker TEXT NOT NULL UNIQUE,target_id TEXT,navigation_admitted INTEGER NOT NULL DEFAULT 0,cleaned INTEGER NOT NULL DEFAULT 0,CHECK(navigation_admitted=0 OR target_id IS NOT NULL));
      CREATE TABLE IF NOT EXISTS goal_browser_artifacts(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),task_id TEXT NOT NULL REFERENCES goal_tasks(id),target TEXT NOT NULL,data BLOB NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_csdn_writes(logical_key TEXT PRIMARY KEY,capability TEXT NOT NULL,account TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('reserved','confirmed','unknown','failed_safe')),external_id TEXT,action_id TEXT,meta TEXT,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_csdn_write_attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,logical_key TEXT NOT NULL,capability TEXT NOT NULL,account TEXT NOT NULL,action_id TEXT,at INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'active');
      CREATE INDEX IF NOT EXISTS idx_goal_csdn_write_attempts_cap_acct_at ON goal_csdn_write_attempts(capability,account,at);`);
    const attemptCols=db.prepare('PRAGMA table_info(goal_csdn_write_attempts)').all() as Array<{name?:string}>;
    if(!attemptCols.some(c=>c.name==='status')){
      db.exec("ALTER TABLE goal_csdn_write_attempts ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    }
    db.exec(`INSERT INTO goal_csdn_write_attempts(logical_key,capability,account,action_id,at)
        SELECT w.logical_key,w.capability,w.account,w.action_id,w.at FROM goal_csdn_writes w
        WHERE w.state IN ('reserved','confirmed','unknown')
          AND NOT EXISTS(SELECT 1 FROM goal_csdn_write_attempts a WHERE a.logical_key=w.logical_key);`);
  }
  reserve(c:GoalBrowserContext,daemon:string,endpoint:string,now:number){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(!this.active(c,now)||!daemon||daemon.length>512||!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)||
        Number(this.db.prepare('SELECT count(*) n FROM goal_browser_resources WHERE cleaned=0').get()!.n)>=32||
        Number(this.db.prepare("SELECT count(*) n FROM goal_execution_resources WHERE kind='browser_tab' AND execution_state='active'").get()!.n)>=8){this.db.exec('ROLLBACK');return null;}
      const id=randomUUID(),marker='about:blank#kith-goal-'+id;
      this.db.prepare("INSERT INTO goal_execution_resources VALUES(?,?,'browser_tab','{}','active',NULL,?)").run(id,c.attemptId,now);
      this.db.prepare('INSERT INTO goal_browser_resources(id,attempt_id,daemon,endpoint,marker) VALUES(?,?,?,?,?)').run(id,c.attemptId,daemon,endpoint,marker);
      this.db.exec('COMMIT');
      return this.get(id);
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  bind(id:string,targetId:string){return /^[a-fA-F0-9]{16,64}$/.test(targetId)&&this.db.prepare("UPDATE goal_browser_resources SET target_id=? WHERE id=? AND target_id IS NULL AND navigation_admitted=0 AND cleaned=0 AND EXISTS(SELECT 1 FROM goal_execution_resources r WHERE r.id=? AND r.execution_state='active')").run(targetId,id,id).changes===1;}
  admitNavigation(id:string,c:GoalBrowserContext,now:number){return this.active(c,now)&&this.db.prepare("UPDATE goal_browser_resources SET navigation_admitted=1 WHERE id=? AND attempt_id=? AND target_id IS NOT NULL AND navigation_admitted=0 AND cleaned=0 AND EXISTS(SELECT 1 FROM goal_execution_resources r WHERE r.id=? AND r.execution_state='active')").run(id,c.attemptId,id).changes===1;}
  get(id:string){const r=this.db.prepare('SELECT * FROM goal_browser_resources WHERE id=?').get(id);return r?row(r):null;}
  markStopped(id:string,evidence:string,cleaned:boolean){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const r=this.get(id);
      if(!r||!cleaned&&r.navigationAdmitted||!evidence.trim()){this.db.exec('ROLLBACK');return false;}
      this.db.prepare("UPDATE goal_execution_resources SET execution_state='stopped',evidence=? WHERE id=? AND execution_state='active'").run(evidence.slice(0,500),id);
      if(cleaned)this.db.prepare('UPDATE goal_browser_resources SET cleaned=1 WHERE id=?').run(id);
      this.db.exec('COMMIT');return true;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  outstanding(){return this.db.prepare('SELECT * FROM goal_browser_resources WHERE cleaned=0 ORDER BY rowid').all().map(row);}
  cleanupCandidates(){return this.db.prepare("SELECT b.* FROM goal_browser_resources b JOIN goal_execution_resources r ON r.id=b.id WHERE b.cleaned=0 AND r.execution_state='stopped' ORDER BY b.rowid LIMIT 8").all().map(row);}
  saveScreenshot(c:GoalBrowserContext,target:string,bytes:Uint8Array,now:number){
    if(Number(this.db.prepare('SELECT coalesce(sum(length(data)),0) n FROM goal_browser_artifacts').get()!.n)+bytes.length>256*1024*1024||Number(this.db.prepare('SELECT count(*) n FROM goal_browser_artifacts WHERE task_id=?').get(c.taskId)!.n)>=20||!this.active(c,now)||bytes.length<4||bytes.length>2*1024*1024||bytes[0]!==0xff||bytes[1]!==0xd8)return null;
    const id=randomUUID();
    this.db.prepare('INSERT INTO goal_browser_artifacts VALUES(?,?,?,?,?,?)').run(id,c.attemptId,c.taskId,target,bytes,now);
    return id;
  }
  listArtifacts(taskId:string){return this.db.prepare('SELECT id,target,created_at,length(data) bytes FROM goal_browser_artifacts WHERE task_id=? ORDER BY rowid LIMIT 20').all(taskId).map(r=>({id:String(r.id),target:String(r.target),createdAt:Number(r.created_at),bytes:Number(r.bytes)}));}
  getArtifact(id:string){const r=this.db.prepare('SELECT data FROM goal_browser_artifacts WHERE id=?').get(id);return r?.data instanceof Uint8Array?r.data:null;}
  findCsdnWrite(logicalKey:string):GoalCsdnWriteRecord|null{
    const r=this.db.prepare('SELECT * FROM goal_csdn_writes WHERE logical_key=?').get(logicalKey);
    return r?csdnRow(r):null;
  }
  findCsdnWriteByActionId(actionId:string):GoalCsdnWriteRecord|null{
    const r=this.db.prepare('SELECT * FROM goal_csdn_writes WHERE action_id=? ORDER BY at DESC LIMIT 1').get(actionId);
    return r?csdnRow(r):null;
  }
  countCsdnWritesSince(capability:string,account:string,sinceMs:number):number{
    const r=this.db.prepare("SELECT count(*) n FROM goal_csdn_write_attempts WHERE capability=? AND account=? AND at>=? AND status!='failed_safe'").get(capability,account,sinceMs);
    return Number(r?.n??0);
  }
  findCsdnDraftByExternalId(account:string,externalId:string):GoalCsdnWriteRecord|null{
    const r=this.db.prepare("SELECT logical_key,capability,account,state,external_id,action_id,meta,at FROM goal_csdn_writes WHERE capability='csdn.save_draft' AND account=? AND external_id=? AND state='confirmed' ORDER BY at DESC LIMIT 1").get(account,externalId);
    if(!r)return null;
    return {logicalKey:String(r.logical_key),capability:String(r.capability),account:String(r.account),state:String(r.state) as GoalCsdnWriteRecord['state'],externalId:r.external_id===null?null:String(r.external_id),actionId:r.action_id===null?null:String(r.action_id),meta:r.meta===null?null:String(r.meta),at:Number(r.at)};
  }
  recordCsdnWrite(record:GoalCsdnWriteRecord):void{
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(record.state==='reserved'){
        this.db.prepare("INSERT INTO goal_csdn_write_attempts(logical_key,capability,account,action_id,at,status) VALUES(?,?,?,?,?,'active')")
          .run(record.logicalKey,record.capability,record.account,record.actionId??null,record.at);
      }else if(record.state==='failed_safe'){
        const existing=this.findCsdnWrite(record.logicalKey);
        if(existing&&(existing.state==='confirmed'||existing.state==='unknown'||existing.externalId!==null)){
          this.db.exec('COMMIT');
          return;
        }
        if(record.actionId){
          this.db.prepare("UPDATE goal_csdn_write_attempts SET status='failed_safe' WHERE logical_key=? AND action_id=? AND status='active'")
            .run(record.logicalKey,record.actionId);
        }else{
          this.db.prepare("UPDATE goal_csdn_write_attempts SET status='failed_safe' WHERE id=(SELECT id FROM goal_csdn_write_attempts WHERE logical_key=? AND action_id IS NULL AND status='active' ORDER BY id DESC LIMIT 1)")
            .run(record.logicalKey);
        }
      }
      this.db.prepare(`INSERT INTO goal_csdn_writes(logical_key,capability,account,state,external_id,action_id,meta,at) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(logical_key) DO UPDATE SET
          state=CASE WHEN excluded.state='reserved' AND goal_csdn_writes.state IN ('confirmed','unknown') THEN goal_csdn_writes.state ELSE excluded.state END,
          external_id=COALESCE(excluded.external_id,goal_csdn_writes.external_id),
          action_id=CASE WHEN excluded.state='reserved' AND goal_csdn_writes.state IN ('confirmed','unknown') THEN goal_csdn_writes.action_id ELSE COALESCE(excluded.action_id,goal_csdn_writes.action_id) END,
          meta=COALESCE(excluded.meta,goal_csdn_writes.meta),
          at=excluded.at`)
        .run(record.logicalKey,record.capability,record.account,record.state,record.externalId,record.actionId??null,record.meta??null,record.at);
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
}
