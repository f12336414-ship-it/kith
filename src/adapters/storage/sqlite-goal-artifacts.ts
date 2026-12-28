import type {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {getAttempt,getRun,getTask,safeTime} from './sqlite-goal-rows.js';
export class SqliteGoalArtifacts{
  constructor(private readonly db:DatabaseSync){}
  private live(id:string,lease:string,now:number){
    safeTime(now);
    const a=getAttempt(this.db,id),t=a?getTask(this.db,a.taskId):null,r=t?getRun(this.db,t.runId):null;
    return a&&t&&r&&a.state==='running'&&a.leaseToken===lease&&a.leaseUntil>now&&t.state==='running'&&a.number===t.attemptCount&&r.mode==='running'?{a,t}:null;
  }
  stage(id:string,lease:string,key:string,content:string,now:number){
    const x=this.live(id,lease,now);
    if(!x||!x.t.outputs?.includes(key)||!content.trim()||content.length>60000)return null;
    const digest=createHash('sha256').update(content).digest('hex'),prior=this.db.prepare('SELECT id,digest FROM goal_artifacts WHERE attempt_id=? AND artifact_key=?').get(id,key);
    if(prior)return prior.digest===digest?String(prior.id):null;
    const artifact=randomUUID();
    this.db.prepare("INSERT INTO goal_artifacts VALUES(?,?,?,?,?,?,'staged')").run(artifact,x.t.id,id,key,content,digest);
    return artifact;
  }
  input(id:string,lease:string,taskKey:string,artifactKey:string,now:number){
    const x=this.live(id,lease,now);
    if(!x||!x.t.inputs?.some(i=>i.taskKey===taskKey&&i.artifactKey===artifactKey))return null;
    const row=this.db.prepare(`SELECT a.* FROM goal_artifacts a JOIN goal_tasks t ON t.id=a.task_id
      WHERE t.run_id=? AND t.task_key=? AND t.state='succeeded' AND a.artifact_key=? AND a.state='accepted' LIMIT 1`).get(x.t.runId,taskKey,artifactKey);
    return row&&createHash('sha256').update(String(row.content)).digest('hex')===row.digest?{id:String(row.id),content:String(row.content),digest:String(row.digest)}:null;
  }
}
