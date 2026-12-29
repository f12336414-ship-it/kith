import type {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {collaborationTask,parseGoalCollaboration,type GoalCollaborationRequest} from '../../contracts/goal-collaboration.js';
import type {GoalTaskSpec} from '../../contracts/goal-runtime-types.js';
import {getAttempt,getRun,getTask,safeTime} from './sqlite-goal-rows.js';
import type {SqliteGoalTransitions} from './sqlite-goal-transitions.js';
import type {SqliteGoalAttempts} from './sqlite-goal-attempts.js';
import type {SqliteGoalAuthority} from './sqlite-goal-authority.js';
/** Atomic expansion: a new independent read-only Task and a single dependency on it. No cross-Run edges. */
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export class SqliteGoalCollaboration{
  constructor(private readonly db:DatabaseSync,private readonly transitions:SqliteGoalTransitions,private readonly attempts:SqliteGoalAttempts,private readonly authority:SqliteGoalAuthority){
    db.exec('CREATE TABLE IF NOT EXISTS goal_collaboration(parent_id TEXT NOT NULL REFERENCES goal_tasks(id),child_id TEXT NOT NULL UNIQUE REFERENCES goal_tasks(id),request_key TEXT NOT NULL,attempt_id TEXT NOT NULL REFERENCES goal_attempts(id),PRIMARY KEY(parent_id,request_key))');
  }
  canRequest(id:string,lease:string,request:GoalCollaborationRequest,now:number){
    const r=parseGoalCollaboration({...request}),a=getAttempt(this.db,id),t=a?getTask(this.db,a.taskId):null,run=t?getRun(this.db,t.runId):null;
    if(!r||!a||!t||!run||!this.attempts.active(id,lease,now)||t.attemptCount>=12||t.key.startsWith('collab:')||t.dependsOn.length>=32||(t.inputs?.length??0)>=16)return false;
    const child=collaborationTask(t.id,r,hash);
    if(this.db.prepare('SELECT 1 FROM goal_tasks WHERE run_id=? AND task_key=?').get(run.id,child.key)||Number(this.db.prepare('SELECT count(*) n FROM goal_tasks WHERE run_id=?').get(run.id)!.n)>=(run.definition.maxTasksPerRun??32))return false;
    if(Number(this.db.prepare('SELECT count(*) n FROM goal_collaboration WHERE parent_id=?').get(t.id)!.n)>=3)return false;
    if(!run.definition.authorizationRef&&child.capabilities.some(c=>c!=='goal.compute'&&!c.startsWith('goal.compute.')))return false;
    if(!this.authority.scopeValid({...t,...child},now))return false;
    // Suspended collaboration is never used to defer or replay an uncertain or confirmed external write.
    if(this.db.prepare("SELECT 1 FROM goal_action_intents WHERE task_id=? AND state<>'failed_safe'").get(t.id))return false;
    return true;
  }
  suspend(id:string,lease:string,request:GoalCollaborationRequest,proof:string,now:number){
    safeTime(now);
    if(!proof.trim()||proof.length>1000||!this.canRequest(id,lease,request,now)||!this.attempts.resourcesStopped(id))return false;
    const a=getAttempt(this.db,id)!,t=getTask(this.db,a.taskId)!,r=parseGoalCollaboration({...request})!,child=collaborationTask(t.id,r,hash);
    const childId=randomUUID(),cp=randomUUID(),spec=JSON.parse(String(this.db.prepare('SELECT spec_json FROM goal_tasks WHERE id=?').get(t.id)!.spec_json)) as GoalTaskSpec;
    const changed={...spec,dependsOn:[...spec.dependsOn,child.key],inputs:[...(spec.inputs??[]),{taskKey:child.key,artifactKey:'collaboration_result'}]};
    this.db.prepare("INSERT INTO goal_tasks(id,run_id,task_key,spec_json,state,blocker) VALUES(?,?,?,?,'ready',NULL)").run(childId,t.runId,child.key,JSON.stringify(child));
    this.db.prepare('INSERT INTO goal_collaboration VALUES(?,?,?,?)').run(t.id,childId,child.key,id);
    this.db.prepare('UPDATE goal_tasks SET spec_json=? WHERE id=?').run(JSON.stringify(changed),t.id);
    this.db.prepare('INSERT INTO goal_checkpoints VALUES(?,?,?,?,?)').run(cp,id,r.remaining,'[]',now);
    this.db.prepare("UPDATE goal_attempts SET state='suspended',stop_evidence=?,checkpoint_id=? WHERE id=?").run(proof,cp,id);
    this.transitions.apply(t,{type:'collaboration_suspended'},now);
    this.transitions.event(now,t.runId,childId,'task.collaboration_created',{parentId:t.id,taskKey:child.key});
    return true;
  }
}
