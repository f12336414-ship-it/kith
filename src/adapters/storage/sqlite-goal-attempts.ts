import type {DatabaseSync} from 'node:sqlite';
import {committedGoalArtifacts,stageGoalResult} from './sqlite-goal-artifacts.js';
import {randomUUID} from 'node:crypto';
import type {GoalAttempt,GoalClaim,GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
import {getAttempt,getRun,getTask,listAttempts,safeTime} from './sqlite-goal-rows.js';
import type {SqliteGoalTransitions} from './sqlite-goal-transitions.js';
import {workerLimitsForRecovery} from '../../contracts/goal-budget.js';
import type {SqliteGoalBudget} from './sqlite-goal-budget.js';
import type {SqliteGoalWorkerRegistry} from './sqlite-goal-worker-registry.js';
const leaseValid=(a:GoalAttempt,token:string,now:number)=>a.state==='running'&&a.leaseToken===token&&a.leaseUntil>now;
const isRepairMode=(mode:GoalTaskSnapshot['recoveryMode'])=>mode==='collect_evidence'||mode==='revise_output';
export class SqliteGoalAttempts{
  constructor(private readonly db:DatabaseSync,private readonly transitions:SqliteGoalTransitions,private readonly workers:SqliteGoalWorkerRegistry,private readonly scopeValid:(task:GoalTaskSnapshot,now:number)=>boolean,private readonly budget:SqliteGoalBudget){}
  private live(id:string,token:string,now:number){
    const attempt=getAttempt(this.db,id),task=attempt?getTask(this.db,attempt.taskId):null,run=task?getRun(this.db,task.runId):null;
    return attempt&&task&&run&&leaseValid(attempt,token,now)&&task.state==='running'&&task.attemptCount===attempt.number&&run.state==='active'&&run.mode==='running'&&this.scopeValid(task,now)?{attempt,task,run}:null;
  }
  active(id:string,token:string,now:number){return !!this.live(id,token,now);}
  claim(taskId:string,now:number,leaseMs:number,eligible?:readonly {id:string;revision:string}[]):GoalClaim|null{
    safeTime(now);
    if(!Number.isSafeInteger(leaseMs)||leaseMs<1||leaseMs>3600000||!Number.isSafeInteger(now+leaseMs))throw Error('Invalid Attempt lease');
    let task=getTask(this.db,taskId);
    const run=task?getRun(this.db,task.runId):null;
    if(!task||!run||run.state!=='active'||run.mode!=='running'||task.failedAttempts>=task.maxAttempts&&!isRepairMode(task.recoveryMode)||task.attemptCount>=12)return null;
    if(task.state==='waiting'&&task.blocker==='capability')task=this.transitions.apply(task,{type:'capability_restored'},now);
    if(task.state==='waiting'&&task.blocker==='authorization_missing'&&this.scopeValid(task,now))task=this.transitions.apply(task,{type:'authorization_restored'},now);
    if(task.state!=='ready')return null;
    if(!this.scopeValid(task,now)){this.transitions.apply(task,{type:'authorization_missing'},now);return null;}
    if(this.db.prepare('SELECT 1 FROM goal_attempts WHERE task_id=? AND stop_evidence IS NULL').get(taskId))return null;
    const worker=this.workers.select(task,now,eligible);
    if(!worker)return null;
    const id=randomUUID(),token=randomUUID(),limits=workerLimitsForRecovery(task.recoveryMode);
    if(!this.budget.reserveInTransaction({goalId:run.goalId,revision:run.goalRevision,key:run.triggerKey,policy:run.definition.budget},id,'worker',limits.steps,limits.steps*limits.outputTokens,now)){this.transitions.apply(task,{type:'budget_blocked'},now);return null;}
    const changed=this.transitions.apply(task,{type:'claimed'},now);
    this.db.prepare("INSERT INTO goal_attempts(id,task_id,worker_id,worker_revision,number,lease_token,lease_until,state,started_at) VALUES(?,?,?,?,?,?,?,'running',?)")
      .run(id,taskId,worker.id,worker.revision,changed.attemptCount,token,now+leaseMs,now);
    if(isRepairMode(task.recoveryMode)&&task.lastRecoveryKey){
      this.db.prepare('UPDATE goal_recovery_requests SET to_attempt_id=? WHERE task_id=? AND request_key=? AND to_attempt_id IS NULL')
        .run(id,taskId,task.lastRecoveryKey);
    }
    this.transitions.event(now,task.runId,id,'attempt.claimed',{workerId:worker.id,workerRevision:worker.revision});
    return {attempt:getAttempt(this.db,id)!,task:changed,worker};
  }
  renew(id:string,token:string,now:number,ms:number){
    safeTime(now);
    if(!Number.isSafeInteger(ms)||ms<1||ms>3600000||!Number.isSafeInteger(now+ms)||!this.live(id,token,now))return false;
    return this.db.prepare("UPDATE goal_attempts SET lease_until=? WHERE id=? AND lease_until<?").run(now+ms,id,now+ms).changes===1;
  }
  observe(id:string,token:string,text:string,now:number){
    safeTime(now);
    const x=this.live(id,token,now);
    if(!x||typeof text!=='string'||!text.trim()||text.length>120000)return false;
    // An observation is not proof. Physical resources must stop before independent acceptance.
    if(!stageGoalResult(this.db,x.attempt,x.task,text))return false;
    if(this.db.prepare("UPDATE goal_attempts SET state='ended',observation=? WHERE id=?").run(text,id).changes!==1)throw Error('Worker observation transaction incomplete');
    this.transitions.apply(x.task,{type:'observed'},now);
    return true;
  }
  interrupt(id:string,token:string,now:number,planned=false){
    safeTime(now);
    const a=getAttempt(this.db,id),t=a?getTask(this.db,a.taskId):null;
    if(!a||!t||a.leaseToken!==token||a.stopEvidence||a.state!=='running'&&a.state!=='ended'||t.attemptCount!==a.number||!['running','verifying'].includes(t.state))return false;
    if(!a.observation)this.db.prepare("UPDATE goal_artifacts SET state='discarded' WHERE attempt_id=? AND state='staged'").run(id);
    this.db.prepare("UPDATE goal_attempts SET state='interrupted',planned_stop=? WHERE id=?").run(planned?1:0,id);
    this.db.prepare("UPDATE goal_action_intents SET state='unknown' WHERE id IN (SELECT action_id FROM goal_action_attempts WHERE attempt_id=? AND state='reserved') AND state='reserved'").run(id);
    this.db.prepare("UPDATE goal_action_attempts SET state='unknown' WHERE attempt_id=? AND state='reserved'").run(id);
    this.transitions.apply(t,{type:'interrupted'},now);
    return true;
  }
  expire(now:number){
    safeTime(now);
    const rows=this.db.prepare("SELECT id,lease_token FROM goal_attempts WHERE state='running' AND lease_until<=? AND stop_evidence IS NULL").all(now);
    return rows.filter(r=>this.interrupt(String(r.id),String(r.lease_token),now)).length;
  }
  resourcesStopped(id:string){
    return !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_execution_resources'").get()||
      !this.db.prepare("SELECT 1 FROM goal_execution_resources WHERE attempt_id=? AND execution_state<>'stopped'").get(id);
  }
  private effect(taskId:string):'none'|'unknown'|'confirmed'{
    const rows=this.db.prepare('SELECT state FROM goal_action_intents WHERE task_id=?').all(taskId);
    if(rows.some(r=>r.state==='reserved'||r.state==='unknown'))return 'unknown';
    return rows.some(r=>r.state==='confirmed')?'confirmed':'none';
  }
  stop(id:string,evidence:string,now:number){
    safeTime(now);
    const a=getAttempt(this.db,id),task=a?getTask(this.db,a.taskId):null,run=task?getRun(this.db,task.runId):null;
    if(!a||!task||!run||a.state==='running'||a.stopEvidence||!evidence.trim()||evidence.length>1000||!this.resourcesStopped(id))return false;
    this.db.prepare('UPDATE goal_attempts SET stop_evidence=? WHERE id=?').run(evidence,id);
    this.transitions.event(now,task.runId,id,'attempt.stopped',{evidence});
    const effect=this.effect(task.id);
    if(a.state==='ended'&&effect==='unknown'){
      this.db.prepare("UPDATE goal_attempts SET state='interrupted' WHERE id=?").run(id);
      const waiting=this.transitions.apply(task,{type:'interrupted'},now);
      this.transitions.apply(waiting,{type:'stopped',effect:'unknown',planned:false,cancel:run.mode==='cancelling'},now);
    }else if(a.state==='ended'&&run.mode==='cancelling'){
      this.transitions.apply(task,{type:'cancelled'},now);
      this.transitions.converge(run.id,now);
    }else if(a.state==='interrupted'){
      if(effect!=='unknown')this.db.prepare('UPDATE goal_attempts SET effect_resolution=? WHERE id=?').run(effect,id);
      this.transitions.apply(task,{type:'stopped',effect,planned:a.plannedStop,cancel:run.mode==='cancelling'},now);
      this.transitions.converge(run.id,now);
    }
    return true;
  }
  accept(taskId:string,attemptId:string,evidence:string,now:number,reject=false){
    safeTime(now);
    const t=getTask(this.db,taskId),a=getAttempt(this.db,attemptId),r=t?getRun(this.db,t.runId):null;
    if(!t||!a||!r||r.mode!=='running'||t.state!=='verifying'||a.taskId!==taskId||a.number!==t.attemptCount||!a.stopEvidence||a.state!=='ended'&&a.effectResolution!=='confirmed'||!evidence.trim()||evidence.length>6000)return false;
    if(!reject){
      if(this.effect(t.id)==='unknown'||t.effectRisk==='possible_write'&&this.effect(t.id)!=='confirmed')return false;
      if(!committedGoalArtifacts(this.db,a,t,'staged'))return false;
      this.db.prepare("UPDATE goal_artifacts SET state='accepted' WHERE attempt_id=? AND state='staged'").run(a.id);
    }else this.db.prepare("UPDATE goal_artifacts SET state='discarded' WHERE task_id=? AND state='staged'").run(t.id);
    this.transitions.apply(t,{type:reject?'rejected':'accepted',evidence},now);
    this.transitions.converge(r.id,now);
    return true;
  }
  reconcileEffect(taskId:string,now:number){
    const task=getTask(this.db,taskId),run=task?getRun(this.db,task.runId):null;
    if(!task||!run||task.state!=='waiting'||task.blocker!=='effect_unverified')return false;
    const a=listAttempts(this.db,taskId).at(-1),effect=this.effect(taskId);
    if(!a?.stopEvidence||effect==='unknown')return false;
    this.db.prepare('UPDATE goal_attempts SET effect_resolution=? WHERE id=?').run(effect,a.id);
    this.transitions.apply(task,{type:'effect_resolved',effect,cancel:run.mode==='cancelling'},now);
    this.transitions.converge(run.id,now);
    return true;
  }
  cancelUnverified(taskId:string,now:number){
    safeTime(now);
    const task=getTask(this.db,taskId),run=task?getRun(this.db,task.runId):null;
    if(!task||!run||run.mode!=='cancelling'||!['active','verifying'].includes(run.state)||task.state!=='waiting'||task.blocker!=='effect_unverified')return false;
    const a=listAttempts(this.db,taskId).at(-1);
    if(a&&!a.stopEvidence)return false;
    this.transitions.apply(task,{type:'cancelled',allowUnverifiedEffect:true},now);
    this.transitions.converge(run.id,now);
    return true;
  }
}
