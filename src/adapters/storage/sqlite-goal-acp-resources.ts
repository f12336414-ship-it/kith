import {nativeVolumeOccupied} from './sqlite-goal-native-volume.js';
import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {GoalAttempt} from '../../contracts/goal-runtime-types.js';
import type {GoalAcpResource,GoalAcpResourceJournal,GoalExecutionOwner,GoalNativeAuthVolume} from '../../contracts/goal-acp-sandbox.js';
import {getAttempt,getTask,getRun} from './sqlite-goal-rows.js';

function row(r:Record<string,unknown>):GoalAcpResource{return {id:String(r.id),attemptId:String(r.attempt_id),daemonId:String(r.daemon_id),name:String(r.container_name),imageId:String(r.image_id),authVolume:r.auth_volume_json?JSON.parse(String(r.auth_volume_json)):null,containerId:r.container_id===null?null:String(r.container_id),startAdmitted:r.start_admitted===1,cleaned:r.cleaned===1};}
export class SqliteGoalAcpResources implements GoalAcpResourceJournal{
  constructor(private readonly db:DatabaseSync,private readonly scopeActive:(a:GoalAttempt,now:number)=>boolean){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_acp_resources(id TEXT PRIMARY KEY REFERENCES goal_execution_resources(id),attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),
      daemon_id TEXT NOT NULL,container_name TEXT NOT NULL UNIQUE,image_id TEXT NOT NULL,container_id TEXT UNIQUE,start_admitted INTEGER NOT NULL DEFAULT 0 CHECK(start_admitted IN(0,1)),cleaned INTEGER NOT NULL DEFAULT 0 CHECK(cleaned IN(0,1)),prompt_succeeded INTEGER NOT NULL DEFAULT 0 CHECK(prompt_succeeded IN(0,1)),
      CHECK(start_admitted=0 OR container_id IS NOT NULL));`);
    const cols=db.prepare('PRAGMA table_info(goal_acp_resources)').all();
    if(!cols.some(r=>r.name==='auth_volume_json'))db.exec('ALTER TABLE goal_acp_resources ADD COLUMN auth_volume_json TEXT');
    if(!cols.some(r=>r.name==='prompt_succeeded'))db.exec('ALTER TABLE goal_acp_resources ADD COLUMN prompt_succeeded INTEGER NOT NULL DEFAULT 0 CHECK(prompt_succeeded IN(0,1))');
  }
  private active(a:GoalExecutionOwner,now:number){
    const current=getAttempt(this.db,a.id),task=current?getTask(this.db,current.taskId):null,run=task?getRun(this.db,task.runId):null;
    return current&&task&&run&&current.state==='running'&&current.leaseToken===a.leaseToken&&current.leaseUntil>now&&task.state==='running'&&run.mode==='running'&&run.state==='active'&&this.scopeActive(current,now);
  }
  reserve(a:GoalExecutionOwner,daemonId:string,imageId:string,now:number,authVolume?:GoalNativeAuthVolume){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(!this.active(a,now)||!/^[a-f0-9]{64}$/.test(imageId)||!daemonId||daemonId.length>128||nativeVolumeOccupied(this.db,daemonId,authVolume)||
        this.db.prepare("SELECT 1 FROM goal_execution_resources WHERE attempt_id=? AND kind='acp_docker' AND execution_state='active'").get(a.id)||
        Number(this.db.prepare("SELECT count(*) n FROM goal_acp_resources WHERE cleaned=0").get()!.n)>=32||
        Number(this.db.prepare("SELECT count(*) n FROM goal_execution_resources WHERE kind='acp_docker' AND execution_state='active'").get()!.n)>=7){this.db.exec('ROLLBACK');return null;}
      const id=randomUUID(),name='kith-goal-'+id;
      this.db.prepare("INSERT INTO goal_execution_resources VALUES(?,?,'acp_docker','{}','active',NULL,?)").run(id,a.id,now);
      this.db.prepare('INSERT INTO goal_acp_resources(id,attempt_id,daemon_id,container_name,image_id,auth_volume_json) VALUES(?,?,?,?,?,?)').run(id,a.id,daemonId,name,imageId,authVolume?JSON.stringify(authVolume):null);
      this.db.exec('COMMIT');
      return this.get(id);
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  bind(id:string,containerId:string){
    return /^[a-f0-9]{64}$/.test(containerId)&&this.db.prepare("UPDATE goal_acp_resources SET container_id=? WHERE id=? AND container_id IS NULL AND cleaned=0 AND start_admitted=0 AND EXISTS(SELECT 1 FROM goal_execution_resources r WHERE r.id=? AND r.execution_state='active')").run(containerId,id,id).changes===1;
  }
  admitStart(id:string,a:GoalExecutionOwner,now:number){
    return !!this.active(a,now)&&this.db.prepare("UPDATE goal_acp_resources SET start_admitted=1 WHERE id=? AND attempt_id=? AND cleaned=0 AND start_admitted=0 AND container_id IS NOT NULL AND EXISTS(SELECT 1 FROM goal_execution_resources r WHERE r.id=? AND r.execution_state='active')").run(id,a.id,id).changes===1;
  }
  markPromptSucceeded(attemptId:string){
    return this.db.prepare("UPDATE goal_acp_resources SET prompt_succeeded=1 WHERE id=(SELECT id FROM goal_acp_resources WHERE attempt_id=? AND start_admitted=1 AND EXISTS(SELECT 1 FROM goal_execution_resources r WHERE r.id=goal_acp_resources.id AND r.execution_state='active') ORDER BY rowid DESC LIMIT 1)").run(attemptId).changes===1;
  }
  markStopped(id:string,evidence:string,cleaned:boolean){
    if(!evidence.trim()||evidence.length>500)return false;
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const r=this.get(id);
      if(!r||!cleaned&&r.startAdmitted){this.db.exec('ROLLBACK');return false;}
      this.db.prepare("UPDATE goal_execution_resources SET execution_state='stopped',evidence=? WHERE id=? AND execution_state='active'").run(evidence,id);
      if(cleaned)this.db.prepare('UPDATE goal_acp_resources SET cleaned=1 WHERE id=?').run(id);
      this.db.exec('COMMIT');
      return true;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  get(id:string){
    const r=this.db.prepare('SELECT * FROM goal_acp_resources WHERE id=?').get(id);
    return r?row(r):null;
  }
  activeForAttempt(id:string){return !!this.db.prepare("SELECT 1 FROM goal_acp_resources a JOIN goal_execution_resources r ON r.id=a.id WHERE a.attempt_id=? AND r.execution_state='active'").get(id);}
  cleanupCandidates(){return this.db.prepare("SELECT a.* FROM goal_acp_resources a JOIN goal_execution_resources r ON r.id=a.id WHERE a.cleaned=0 AND r.execution_state='stopped' ORDER BY a.rowid LIMIT 8").all().map(row);}
  outstanding(){return this.db.prepare('SELECT * FROM goal_acp_resources WHERE cleaned=0 ORDER BY rowid').all().map(row);}
}
