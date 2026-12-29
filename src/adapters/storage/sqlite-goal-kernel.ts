import type {DatabaseSync} from 'node:sqlite';
import type {GoalRuntimePort} from '../../contracts/goal-runtime-port.js';
import {operationInGoalScope,ruleInGoalScope,type GoalDefinition,type GoalTaskReducer,type GoalTaskSpec} from '../../contracts/goal-runtime-types.js';
import type {GoalWorkerRegistration} from '../../contracts/goal-capability-types.js';
import type {GoalAuthorization,GoalEffectProof,GoalOperationRequest,TaskAuthorization} from '../../contracts/goal-authority-types.js';
import {GOAL_SCHEMA} from './sqlite-goal-schema.js';
import {getAttempt,getGoal,getRun,getTask,listTasks,listAttempts,attemptRow,runRow,safeTime} from './sqlite-goal-rows.js';
import {SqliteGoalTransitions} from './sqlite-goal-transitions.js';
import {SqliteGoalControls} from './sqlite-goal-controls.js';
import {SqliteGoalPlans} from './sqlite-goal-plans.js';
import {SqliteGoalWorkerRegistry} from './sqlite-goal-worker-registry.js';
import {SqliteGoalAttempts} from './sqlite-goal-attempts.js';
import {SqliteGoalAuthority} from './sqlite-goal-authority.js';
import {SqliteGoalSuspensions} from './sqlite-goal-suspensions.js';
import type {GoalUnknownAction} from '../../contracts/goal-action-reconciliation.js';
import {goalRuleMatches} from '../../contracts/goal-authority-types.js';
import {SqliteGoalBudget} from './sqlite-goal-budget.js';
import type {GoalBudgetPolicy,GoalBudgetScope} from '../../contracts/goal-budget.js';
import type {GoalCollaborationRequest} from '../../contracts/goal-collaboration.js';
import {SqliteGoalCollaboration} from './sqlite-goal-collaboration.js';
import {SqliteGoalArtifacts,committedGoalArtifacts,hasAcceptedGoalBundles} from './sqlite-goal-artifacts.js';
/** New runtime can open only a separate candidate database. Never mount an unaudited existing legacy workspace. */
export class SqliteGoalKernel implements GoalRuntimePort{
  private readonly transitions:SqliteGoalTransitions;
  private readonly controls:SqliteGoalControls;
  private readonly plans:SqliteGoalPlans;
  private readonly registry:SqliteGoalWorkerRegistry;
  private readonly execution:SqliteGoalAttempts;
  private readonly authority:SqliteGoalAuthority;
  private readonly suspensions:SqliteGoalSuspensions;
  private readonly collaboration:SqliteGoalCollaboration;
  private readonly artifacts:SqliteGoalArtifacts;
  readonly budgets:SqliteGoalBudget;
  constructor(private readonly db:DatabaseSync,reducer:GoalTaskReducer,limits={activeSlots:7,temporaryGlobal:4,temporaryPerRun:2}){
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('tasks','missions','workstreams')").get())throw Error('Legacy workspace requires audited cutover; no mixed runtime');
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    db.exec(GOAL_SCHEMA);
    if(!db.prepare('PRAGMA table_info(goal_action_intents)').all().some(r=>r.name==='operation_json'))db.exec('ALTER TABLE goal_action_intents ADD COLUMN operation_json TEXT');
    db.prepare("INSERT OR IGNORE INTO goal_runtime_identity VALUES(1,'isolated')").run();
    const mode=db.prepare('SELECT mode FROM goal_runtime_identity').get()?.mode;
    if(mode!=='isolated'&&(mode!=='active'||!db.prepare("SELECT 1 FROM sqlite_master WHERE name='goal_cutover_receipt'").get()||!db.prepare('SELECT 1 FROM goal_cutover_receipt WHERE id=1').get()))throw Error('Candidate runtime cannot execute unaudited migration');
    this.transitions=new SqliteGoalTransitions(db,reducer);
    this.plans=new SqliteGoalPlans(db,this.transitions);
    this.registry=new SqliteGoalWorkerRegistry(db,limits);
    this.authority=new SqliteGoalAuthority(db,this.transitions);
    this.budgets=new SqliteGoalBudget(db);
    this.execution=new SqliteGoalAttempts(db,this.transitions,this.registry,(t,n)=>this.authority.scopeValid(t,n),this.budgets);
    this.controls=new SqliteGoalControls(db,this.transitions,this.execution,()=>this.isStopped());
    this.suspensions=new SqliteGoalSuspensions(db,this.transitions,this.execution,this.authority);
    this.artifacts=new SqliteGoalArtifacts(db);
    this.collaboration=new SqliteGoalCollaboration(db,this.transitions,this.execution,this.authority);
  }
  private tx<T>(f:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{const r=f();this.db.exec('COMMIT');
      return r;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  runtimeMode(){return String(this.db.prepare('SELECT mode FROM goal_runtime_identity').get()?.mode);}
  createGoal(g:GoalDefinition){this.tx(()=>this.plans.create(g));}
  reviseGoal(g:GoalDefinition,v:number){return this.tx(()=>this.plans.revise(g,v));}
  requestSchedule(g:GoalDefinition,v:number,n:number){
    return this.tx(()=>this.plans.requestSchedule(g,v,n));
  }
  pendingSchedule(id:string){return this.plans.pendingSchedule(id);}
  applySchedules(now:number){
    return this.tx(()=>{
      let applied=0;
      for(const id of this.plans.schedulesReady()){
        const p=this.plans.pendingSchedule(id),g=getGoal(this.db,id);
        if(!p||!g||g.revision!==p.revision||!['active','paused'].includes(g.state)){this.plans.clearSchedule(id);continue;}
        const root=g.definition.authorizationRef?this.authority.currentRoot(g.definition.authorizationRef,id,g.revision,now):null;
        // User changed cadence only; identical existing scope and expiration are carried to the new revision.
        const revision=this.plans.revise(p.definition,p.revision);
        if(revision===null)throw Error('Schedule revision conflict');
        if(root&&!this.authority.install({...root,revision:root.revision+1,goalRevision:revision}))throw Error('Schedule authorization carry-forward conflict');
        this.plans.clearSchedule(id);
        this.transitions.event(now,null,id,'goal.schedule_revision_applied',{revision});
        applied++;
      }
      return applied;
    });
  }
  getGoal(id:string){return getGoal(this.db,id);}
  listGoals(){return this.plans.list();}
  pauseGoal(id:string,p:boolean,v:number,n:number){return this.tx(()=>this.plans.pause(id,p,v,n));}
  enqueue(id:string,k:string,t:string,n:number){return this.tx(()=>this.plans.enqueue(id,k,t,n));}
  listOccurrences(n:number){return this.plans.occurrences(n);}
  startRun(id:string,k:string,p:readonly GoalTaskSpec[],n:number){return this.tx(()=>{if(this.isStopped())throw Error('Runtime emergency stopped');return this.plans.start(id,k,p,n);});}
  getRun(id:string){return getRun(this.db,id);}
  listRuns(n:number){return this.db.prepare('SELECT * FROM goal_runs ORDER BY rowid DESC LIMIT ?').all(Math.max(1,Math.min(200,n))).map(runRow);}
  listTasks(id:string){return listTasks(this.db,id);}
  registerWorker(w:GoalWorkerRegistration,n:number,v:string|null){return this.tx(()=>this.registry.register(w,n,v));}
  workers(){return this.registry.list();}
  workerVersion(id:string,revision:string){const r=this.db.prepare('SELECT profile_json FROM goal_worker_versions WHERE worker_id=? AND revision=?').get(id,revision);return r?JSON.parse(String(r.profile_json)) as GoalWorkerRegistration:null;}
  retireWorker(id:string,v:string){return this.tx(()=>this.registry.retire(id,v));}
  reconcileWorkers(n:number){safeTime(n);return this.tx(()=>this.registry.reconcile(n));}
  syncModelCapacity(v:number,c:readonly {connectionId:string;connectionVersion:number;capacity:number}[]){return this.tx(()=>this.registry.syncModelCapacity(v,c));}
  waitProvider(id:string,n:number){return this.tx(()=>{const t=getTask(this.db,id);if(!t||t.state!=='ready'&&!(t.state==='waiting'&&t.blocker==='capability'))return false;
    this.transitions.apply(t,{type:'provider_blocked'},n);return true;});}
  restoreProvider(id:string,n:number){return this.tx(()=>{const t=getTask(this.db,id);if(!t||t.state!=='waiting'||t.blocker!=='provider')return false;
    this.transitions.apply(t,{type:'provider_restored'},n);return true;});}
  waitCapability(id:string,n:number){return this.tx(()=>{const t=getTask(this.db,id);if(!t||t.state!=='ready')return false;
    this.transitions.apply(t,{type:'capability_blocked'},n);return true;});}
  executionScopeValid(id:string,n:number){const t=getTask(this.db,id);return !!t&&this.authority.scopeValid(t,n);}
  claim(id:string,n:number,m:number,eligible?:readonly {id:string;revision:string}[]){return this.tx(()=>this.isStopped()?null:this.execution.claim(id,n,m,eligible));}
  extendBudget(scope:GoalBudgetScope,expected:number,policy:GoalBudgetPolicy,now:number){
    return this.tx(()=>{
      if(!this.budgets.extendInTransaction(scope,expected,policy))return false;
      this.db.prepare("UPDATE goal_occurrences SET state='queued',reason=NULL WHERE goal_id=? AND goal_revision=? AND trigger_key=? AND state='blocked' AND reason='goal_budget_exhausted'").run(scope.goalId,scope.revision,scope.key);
      for(const r of this.db.prepare('SELECT id FROM goal_runs WHERE goal_id=? AND goal_revision=? AND trigger_key=?').all(scope.goalId,scope.revision,scope.key)){
        for(const t of listTasks(this.db,String(r.id)))if(t.state==='waiting'&&t.blocker==='budget')this.transitions.apply(t,{type:'budget_extended'},now);
        if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='goal_verifications'").get())this.db.prepare("UPDATE goal_verifications SET state='retry_wait',next_at=? WHERE run_id=? AND state='blocked' AND reason='goal_budget_exhausted'").run(now,String(r.id));
      }
      return true;
    });
  }
  attemptActive(id:string,token:string,now:number){return !this.isStopped()&&this.execution.active(id,token,now);}
  renew(id:string,l:string,n:number,m:number){return this.tx(()=>this.execution.renew(id,l,n,m));}
  observe(id:string,l:string,t:string,n:number){return this.tx(()=>!this.isStopped()&&this.execution.observe(id,l,t,n));}
  interrupt(id:string,l:string,n:number,p=false){return this.tx(()=>this.execution.interrupt(id,l,n,p));}
  expireLeases(n:number){return this.tx(()=>this.execution.expire(n));}
  confirmStopped(id:string,e:string,n:number){return this.tx(()=>this.execution.stop(id,e,n));}
  private verificationValid(subject:'task'|'run',id:string,token:string|undefined,now:number,attemptId?:string){
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='goal_verifications'").get())return token===undefined;
    const row=this.db.prepare("SELECT * FROM goal_verifications WHERE subject=? AND subject_id=? AND state='checking' AND token=? AND lease_until>?").get(subject,id,token??'',now);
    return !!row&&(subject==='run'||row.attempt_id===attemptId);
  }
  private verificationAccepted(subject:'task'|'run',id:string){
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='goal_verifications'").get())this.db.prepare("UPDATE goal_verifications SET state='verified',token=NULL,lease_until=NULL,reason='verified' WHERE subject=? AND subject_id=?").run(subject,id);
  }
  acceptTask(t:string,a:string,e:string,n:number,token?:string){
    return this.tx(()=>{
      if(!this.verificationValid('task',t,token,n,a)||!this.execution.accept(t,a,e,n))return false;
      this.verificationAccepted('task',t);
      return true;
    });
  }
  rejectTask(t:string,a:string,e:string,n:number){return this.tx(()=>this.execution.accept(t,a,e,n,true));}
  unknownActionScope(a:GoalUnknownAction,now:number){
    const t=this.db.prepare('SELECT run_id FROM goal_tasks WHERE id=?').get(a.taskId),r=t?getRun(this.db,String(t.run_id)):null,root=r?.definition.authorizationRef?this.root(r.definition.authorizationRef):null;
    if(this.isStopped()||!r||!operationInGoalScope(r.definition,a.operation)||!['running','cancelling'].includes(r.mode)||!root||root.revokedAt!==null||root.goalRevision!==r.goalRevision||root.validFrom>now||root.validUntil<=now)return false;
    const matches=root.rules.filter(rule=>goalRuleMatches(rule,a.operation)),risks=['low','medium','high','critical'];
    return !matches.some(rule=>rule.mode==='deny')&&matches.some(rule=>ruleInGoalScope(r.definition,rule)&&risks.indexOf(rule.maxRisk)>=risks.indexOf(a.operation.risk));
  }
  settleReconciliation(a:GoalUnknownAction,proof:GoalEffectProof,n:number){
    return this.tx(()=>{if(!this.unknownActionScope(a,n)||!this.authority.settleEffect(a.id,a.attemptId,proof,n))return false;
      return this.execution.reconcileEffect(a.taskId,n);});
  }
  reconcileEffect(t:string,n:number){return this.tx(()=>this.execution.reconcileEffect(t,n));}
  canCollaborate(id:string,l:string,r:GoalCollaborationRequest,n:number){return !this.isStopped()&&this.collaboration.canRequest(id,l,r,n);}
  suspendCollaboration(id:string,l:string,r:GoalCollaborationRequest,e:string,n:number){return this.tx(()=>!this.isStopped()&&this.collaboration.suspend(id,l,r,e,n));}
  suspendApproval(id:string,l:string,p:string,r:string,c:readonly string[],e:string,n:number){return this.tx(()=>this.suspensions.suspend(id,l,p,r,c,e,n));}
  suspendScope(id:string,l:string,p:string,r:string,e:string,n:number){return this.tx(()=>this.suspensions.suspendScope(id,l,p,r,e,n));}
  pendingScopeRequests(){return this.authority.pendingScopeRequests();}
  resolveScopeRequest(id:string,v:number,approved:boolean,n:number,mode?:'automatic'|'notify'|'approve'){return this.tx(()=>this.authority.resolveScopeRequest(id,v,approved,n,mode));}
  reconcileApprovals(n:number){return this.tx(()=>this.suspensions.reconcile(n));}
  hasCommittedRunOutputs(id:string){return hasAcceptedGoalBundles(this.db,listTasks(this.db,id));}
  hasCommittedOutputs(taskId:string,attemptId:string){
    const t=getTask(this.db,taskId),a=getAttempt(this.db,attemptId);
    return !!t&&!!a&&a.taskId===t.id&&a.number===t.attemptCount&&!!a.stopEvidence&&!!committedGoalArtifacts(this.db,a,t);
  }
  readDeclaredInput(id:string,l:string,k:string,a:string,n:number){return this.artifacts.input(id,l,k,a,n);}
  attempts(id:string){return listAttempts(this.db,id);}
  pendingStops(limit:number){return this.db.prepare("SELECT * FROM goal_attempts WHERE state<>'running' AND stop_evidence IS NULL ORDER BY lease_until LIMIT ?").all(Math.max(1,Math.min(128,limit))).map(attemptRow);}
  installOwnerAuthorization(root:GoalAuthorization){return this.tx(()=>this.authority.install(root));}
  restrictTaskAuthorization(c:TaskAuthorization,n:number,v:(c:TaskAuthorization,r:GoalAuthorization,n:number)=>boolean){return this.tx(()=>this.authority.restrict(c,n,v));}
  authorize(req:GoalOperationRequest,opValid:(op:GoalOperationRequest['operation'])=>boolean,v:(c:TaskAuthorization,r:GoalAuthorization,n:number)=>boolean){return this.tx(()=>this.authority.authorize(req,opValid,v));}
  readTargetAllowed(req:GoalOperationRequest,target:string){return !this.isStopped()&&this.authority.readTargetAllowed(req,target);}
  operationActive(req:GoalOperationRequest){return this.authority.operationActive(req);}
  resolveApproval(id:string,key:string,yes:boolean,n:number){return this.tx(()=>this.authority.resolve(id,key,yes,n));}
  approval(id:string){return this.authority.approval(id);}
  pendingApprovals(){return this.db.prepare("SELECT id FROM goal_approvals WHERE state='pending' ORDER BY created_at LIMIT 200").all().map(r=>this.authority.approval(String(r.id))!);}
  root(id:string){return this.authority.root(id);}
  settleEffect(a:string,t:string,p:GoalEffectProof,n:number){return this.tx(()=>this.authority.settleEffect(a,t,p,n));}
  isStopped(){return this.db.prepare('SELECT stopped FROM goal_runtime_switch').get()?.stopped===1;}
  emergencyStop(stopped:boolean,now:number){
    safeTime(now);
    return this.tx(()=>{
      this.db.prepare('UPDATE goal_runtime_switch SET stopped=?').run(stopped?1:0);
      if(stopped){
        for(const r of this.db.prepare("SELECT * FROM goal_runs WHERE state IN ('active','verifying') AND mode='running'").all().map(runRow)){
          this.db.prepare("UPDATE goal_runs SET mode='paused',control_revision=control_revision+1 WHERE id=?").run(r.id);
          for(const t of listTasks(this.db,r.id)){
            const a=listAttempts(this.db,t.id).at(-1);
            if(a&&!a.stopEvidence&&a.state==='running')this.execution.interrupt(a.id,a.leaseToken,now,true);
          }
        }
      }
      this.transitions.event(now,null,'runtime',stopped?'runtime.emergency_stop':'runtime.unlocked');
      return true;
    });
  }
  controlRun(id:string,mode:'running'|'paused'|'cancelling',revision:number,now:number){return this.tx(()=>this.controls.run(id,mode,revision,now));}
  archiveGoal(id:string,revision:number,now:number){return this.tx(()=>this.controls.archive(id,revision,now));}
  acceptRun(id:string,evidence:string,now:number,token?:string){
    safeTime(now);
    return this.tx(()=>{
      const r=getRun(this.db,id);
      if(!this.verificationValid('run',id,token,now)||!this.hasCommittedRunOutputs(id)||!r||r.state!=='verifying'||r.mode!=='running'||!evidence.trim()||evidence.length>6000||listTasks(this.db,id).some(t=>t.state!=='succeeded'||!t.acceptedEvidence))return false;
      this.db.prepare("UPDATE goal_runs SET state='succeeded',accepted_evidence=? WHERE id=?").run(evidence,id);
      this.transitions.event(now,id,id,'run.accepted');
      this.transitions.finishOnce(r.goalId);
      this.verificationAccepted('run',id);
      return true;
    });
  }
  latestEventSeq(){return Number(this.db.prepare('SELECT coalesce(max(seq),0) n FROM goal_events').get()!.n);}
  events(after:number,limit:number){
    return this.db.prepare('SELECT * FROM goal_events WHERE seq>? ORDER BY seq LIMIT ?').all(after,Math.max(1,Math.min(1000,limit))).map(r=>({seq:Number(r.seq),at:Number(r.at),runId:r.run_id===null?null:String(r.run_id),subjectId:String(r.subject_id),type:String(r.type),detail:JSON.parse(String(r.detail_json))}));
  }
}
