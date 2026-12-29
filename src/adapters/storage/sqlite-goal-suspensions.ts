import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {getAttempt,getRun,getTask,safeTime} from './sqlite-goal-rows.js';
import type {SqliteGoalTransitions} from './sqlite-goal-transitions.js';
import type {SqliteGoalAttempts} from './sqlite-goal-attempts.js';
import type {SqliteGoalAuthority} from './sqlite-goal-authority.js';
export class SqliteGoalSuspensions{
  constructor(private readonly db:DatabaseSync,private readonly transitions:SqliteGoalTransitions,private readonly attempts:SqliteGoalAttempts,private readonly authority:SqliteGoalAuthority){}
  suspend(id:string,lease:string,approvalId:string,remaining:string,completed:readonly string[],stopEvidence:string,now:number){
    safeTime(now);
    const a=getAttempt(this.db,id),t=a?getTask(this.db,a.taskId):null,r=t?getRun(this.db,t.runId):null,p=this.authority.approval(approvalId);
    if(!a||!t||!r||!p||a.state!=='running'||a.leaseToken!==lease||a.leaseUntil<=now||a.number!==t.attemptCount||t.state!=='running'||r.mode!=='running'||p.taskId!==t.id||
      !['pending','approved','rejected'].includes(p.state)||p.usedAt!==null||!remaining.trim()||remaining.length>12000||completed.length>32||completed.some(x=>typeof x!=='string'||x.length>2000)||!stopEvidence.trim()||!this.attempts.resourcesStopped(id))return false;
    if(this.db.prepare("SELECT 1 FROM goal_action_attempts WHERE attempt_id=? AND state IN ('reserved','unknown')").get(id))return false;
    const checkpoint=randomUUID();
    this.db.prepare('INSERT INTO goal_checkpoints VALUES(?,?,?,?,?)').run(checkpoint,id,remaining,JSON.stringify(completed),now);
    this.db.prepare("UPDATE goal_attempts SET state='suspended',stop_evidence=?,checkpoint_id=? WHERE id=?").run(stopEvidence,checkpoint,id);
    this.db.prepare('INSERT INTO goal_suspensions VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET attempt_id=excluded.attempt_id,approval_id=excluded.approval_id,checkpoint_id=excluded.checkpoint_id').run(t.id,id,approvalId,checkpoint);
    this.transitions.apply(t,{type:'suspended'},now);
    return true;
  }
  suspendScope(id:string,lease:string,requestId:string,remaining:string,stopEvidence:string,now:number){
    const a=getAttempt(this.db,id),t=a?getTask(this.db,a.taskId):null,r=t?getRun(this.db,t.runId):null,p=this.authority.scopeRequest(requestId);
    if(!a||!t||!r||!p||p.attemptId!==a.id||p.taskId!==t.id||p.state!=='pending'||a.state!=='running'||a.leaseToken!==lease||a.leaseUntil<=now||a.number!==t.attemptCount||t.state!=='running'||r.mode!=='running'||!remaining.trim()||remaining.length>12000||!stopEvidence.trim()||!this.attempts.resourcesStopped(id))return false;
    if(this.db.prepare("SELECT 1 FROM goal_action_attempts WHERE attempt_id=? AND state IN ('reserved','unknown')").get(id))return false;
    const checkpoint=randomUUID();
    this.db.prepare('INSERT INTO goal_checkpoints VALUES(?,?,?,?,?)').run(checkpoint,id,remaining,'[]',now);
    this.db.prepare("UPDATE goal_attempts SET state='suspended',stop_evidence=?,checkpoint_id=? WHERE id=?").run(stopEvidence,checkpoint,id);
    this.db.prepare('UPDATE goal_scope_requests SET checkpoint_id=? WHERE id=?').run(checkpoint,requestId);
    this.transitions.apply(t,{type:'scope_suspended'},now);
    return true;
  }
  reconcile(now:number){
    safeTime(now);
    this.db.prepare("UPDATE goal_approvals SET state='expired' WHERE expires_at<=? AND state IN ('pending','approved') AND used_at IS NULL").run(now);
    let n=0;
    for(const row of this.db.prepare('SELECT * FROM goal_suspensions ORDER BY rowid').all()){
      const t=getTask(this.db,String(row.task_id)),p=this.authority.approval(String(row.approval_id));
      if(!t||!p||t.state!=='waiting'||t.blocker!=='approval')continue;
      const r=getRun(this.db,t.runId);
      if(!r||r.mode!=='running')continue;
      if(p.state==='pending')continue;
      const source=this.db.prepare('SELECT root_id,root_revision FROM goal_approvals WHERE id=?').get(p.id),root=source?this.authority.root(String(source.root_id)):null;
      const reevaluate=p.state==='cancelled'&&root&&root.revision!==Number(source!.root_revision)&&this.authority.scopeValid(t,now);
      this.transitions.apply(t,{type:'approval_resolved',approved:p.state==='approved'&&this.authority.scopeValid(t,now)||!!reevaluate},now);
      n++;
    }
    return n+this.authority.reconcileScopeRequests(now);
  }
}
