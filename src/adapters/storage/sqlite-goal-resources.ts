import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {GoalAttempt} from '../../contracts/goal-runtime-types.js';
import {getAttempt,getRun,getTask,attemptRow} from './sqlite-goal-rows.js';
import {currentGoalHostIdentity,hostProcessGone,type GoalHostIdentity} from './goal-host-process-proof.js';
export class SqliteGoalResources{
  private readonly owner=currentGoalHostIdentity();
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_execution_resources(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),kind TEXT NOT NULL,
      owner_json TEXT NOT NULL,execution_state TEXT NOT NULL CHECK(execution_state IN ('active','stopped')),evidence TEXT,created_at INTEGER NOT NULL,
      CHECK(execution_state<>'stopped' OR evidence IS NOT NULL));CREATE INDEX IF NOT EXISTS idx_goal_resources ON goal_execution_resources(attempt_id,execution_state);`);
  }
  reserveApi(a:GoalAttempt,now:number):string|null{
    const current=getAttempt(this.db,a.id),task=current?getTask(this.db,current.taskId):null,r=task?getRun(this.db,task.runId):null;
    if(!current||!task||!r||current.state!=='running'||current.leaseToken!==a.leaseToken||current.leaseUntil<=now||task.state!=='running'||r.mode!=='running'||this.db.prepare("SELECT 1 FROM goal_execution_resources WHERE attempt_id=? AND execution_state='active'").get(a.id))return null;
    const id=randomUUID();
    this.db.prepare("INSERT INTO goal_execution_resources VALUES(?,?,'api_process',?,'active',NULL,?)").run(id,a.id,JSON.stringify(this.owner),now);
    return id;
  }
  closeApi(id:string,evidence:string):boolean{
    if(!evidence.trim())return false;
    return this.db.prepare("UPDATE goal_execution_resources SET execution_state='stopped',evidence=? WHERE id=? AND kind='api_process' AND owner_json=? AND execution_state='active'").run(evidence,id,JSON.stringify(this.owner)).changes===1;
  }
  deadRunning(limit=32){
    return this.db.prepare(`SELECT a.*,r.owner_json FROM goal_attempts a JOIN goal_execution_resources r ON r.attempt_id=a.id
      WHERE a.state='running' AND a.stop_evidence IS NULL AND r.kind='api_process' AND r.execution_state='active' ORDER BY a.lease_until LIMIT ?`).all(limit)
      .filter(r=>hostProcessGone(JSON.parse(String(r.owner_json)) as GoalHostIdentity,this.owner)).map(attemptRow);
  }
  recover(a:GoalAttempt):string|null{
    if(a.state==='running'||a.stopEvidence)return null;
    const rows=this.db.prepare('SELECT * FROM goal_execution_resources WHERE attempt_id=?').all(a.id);
    if(!rows.length)return 'no_execution_resource_admitted';
    for(const r of rows){
      if(r.execution_state==='stopped')continue;
      if(r.kind!=='api_process'||!hostProcessGone(JSON.parse(String(r.owner_json)) as GoalHostIdentity,this.owner))return null;
      this.db.prepare("UPDATE goal_execution_resources SET execution_state='stopped',evidence='previous_host_process_gone' WHERE id=? AND execution_state='active'").run(String(r.id));
    }
    return 'actual_process_local_resources_stopped';
  }
}
