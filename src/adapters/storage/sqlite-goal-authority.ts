import type {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {goalRuleMatches} from '../../contracts/goal-authority-types.js';
import type {GoalAuthorization,TaskAuthorization,GoalApproval,GoalOperationRequest,GoalOperationAdmission,GoalEffectProof,GoalScopeRequest} from '../../contracts/goal-authority-types.js';
import {getAttempt,getGoal,getRun,getTask,safeTime} from './sqlite-goal-rows.js';
import {capabilityInGoalScope,operationInGoalScope,ruleInGoalScope,type GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
import type {SqliteGoalTransitions} from './sqlite-goal-transitions.js';
import {GOAL_AUTHORITY_SCHEMA} from './sqlite-goal-authority-schema.js';
const risks=['low','medium','high','critical'];
const deny=(reason:string):GoalOperationAdmission=>({admitted:false,reason});
const hash=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
export class SqliteGoalAuthority{
  constructor(private readonly db:DatabaseSync,private readonly transitions:SqliteGoalTransitions){db.exec(GOAL_AUTHORITY_SCHEMA);}
  root(id:string):GoalAuthorization|null{
    const r=this.db.prepare('SELECT root_json FROM goal_authorizations WHERE id=?').get(id);
    return r?JSON.parse(String(r.root_json)):null;
  }
  currentRoot(id:string,goalId:string,revision:number,now:number){
    const r=this.root(id);
    return r&&r.goalId===goalId&&r.goalRevision===revision&&r.revokedAt===null&&now>=r.validFrom&&now<r.validUntil?r:null;
  }
  scopeValid(task:GoalTaskSnapshot,now:number){
    const run=getRun(this.db,task.runId);
    if(!run||task.capabilities.some(c=>!capabilityInGoalScope(run.definition,c)))return false;
    if(!run.definition.authorizationRef)return task.effectRisk==='read_only'&&(!run.definition.executionScope||task.capabilities.every(c=>c==='goal.compute'||c.startsWith('goal.compute.')));
    const root=this.currentRoot(run.definition.authorizationRef,run.goalId,run.goalRevision,now);
    return !!root&&task.capabilities.every(c=>c==='goal.compute'||c.startsWith('goal.compute.')||root.rules.some(r=>r.capability===c&&r.mode!=='deny'&&ruleInGoalScope(run.definition,r)));
  }
  install(root:GoalAuthorization){
    const goal=getGoal(this.db,root.goalId),prior=this.root(root.id);
    if(!goal||goal.revision!==root.goalRevision||goal.definition.authorizationRef!==root.id||prior&&(prior.goalId!==root.goalId||root.revision!==prior.revision+1)||!prior&&root.revision!==1)return false;
    const json=JSON.stringify(root);
    this.db.prepare('INSERT INTO goal_authorization_versions VALUES(?,?,?)').run(root.id,root.revision,json);
    this.db.prepare('INSERT INTO goal_authorizations VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,goal_revision=excluded.goal_revision,root_json=excluded.root_json').run(root.id,root.revision,root.goalId,root.goalRevision,json);
    this.db.prepare("UPDATE goal_approvals SET state='cancelled' WHERE root_id=? AND root_revision<>? AND state IN ('pending','approved') AND used_at IS NULL").run(root.id,root.revision);
    return true;
  }
  restrict(child:TaskAuthorization,now:number,validate:(child:TaskAuthorization,root:GoalAuthorization,now:number)=>boolean){
    const task=getTask(this.db,child.taskId),run=task?getRun(this.db,task.runId):null,root=this.root(child.rootId);
    if(!root||!task||!run||run.id!==child.runId||run.goalId!==child.goalId||run.goalRevision!==child.goalRevision||!validate(child,root,now)||run.definition.authorizationRef!==root.id||task.capabilities.some(c=>!capabilityInGoalScope(run.definition,c)))return false;
    if(child.ruleIds.some(id=>{const rule=root.rules.find(r=>r.id===id);return !rule||!task.capabilities.includes(rule.capability)||!ruleInGoalScope(run.definition,rule);}))return false;
    const old=this.db.prepare('SELECT child_json FROM goal_task_authorizations WHERE id=?').get(child.id);
    if(old)return old.child_json===JSON.stringify(child);
    this.db.prepare('INSERT INTO goal_task_authorizations VALUES(?,?,?)').run(child.id,child.taskId,JSON.stringify(child));
    return true;
  }
  private child(id:string):TaskAuthorization|null{
    const r=this.db.prepare('SELECT child_json FROM goal_task_authorizations WHERE id=?').get(id);
    return r?JSON.parse(String(r.child_json)):null;
  }
  approval(id:string):GoalApproval|null{
    const r=this.db.prepare('SELECT * FROM goal_approvals WHERE id=?').get(id);
    return r?{id:String(r.id),taskId:String(r.task_id),operationKey:String(r.operation_key),operation:JSON.parse(String(r.operation_json)),state:r.state as GoalApproval['state'],expiresAt:Number(r.expires_at),usedAt:r.used_at===null?null:Number(r.used_at)}:null;
  }
  authorize(req:GoalOperationRequest,opValid:(op:GoalOperationRequest['operation'])=>boolean,validate:(child:TaskAuthorization,root:GoalAuthorization,now:number)=>boolean):GoalOperationAdmission{
    safeTime(req.now);
    const a=getAttempt(this.db,req.attemptId),task=a?getTask(this.db,a.taskId):null,run=task?getRun(this.db,task.runId):null;
    const child=this.child(req.taskAuthorizationId),root=child?this.root(child.rootId):null,op=req.operation;
    if(!opValid(op)||!req.logicalActionKey.trim()||req.logicalActionKey.length>256)return deny('system_boundary');
    if(!a||!task||!run||a.state!=='running'||a.leaseToken!==req.leaseToken||a.leaseUntil<=req.now||a.number!==task.attemptCount||task.state!=='running'||run.state!=='active'||run.mode!=='running'||
       !child||!root||child.taskId!==task.id||child.runId!==run.id||run.definition.authorizationRef!==root.id||!validate(child,root,req.now)||!task.capabilities.includes(op.capability)||!operationInGoalScope(run.definition,op)||
       op.effect==='write'&&task.effectRisk!=='possible_write')return deny('scope_unavailable');
    const risk=risks.indexOf(op.risk);
    if(risk>risks.indexOf(child.maxRisk))return deny('risk_outside_task_scope');
    const matching=root.rules.filter(r=>goalRuleMatches(r,op));
    if(matching.some(r=>r.mode==='deny'))return deny('explicit_deny');
    const permitted=matching.filter(r=>child.ruleIds.includes(r.id)&&ruleInGoalScope(run.definition,r)&&risk<=risks.indexOf(r.maxRisk));
    if(!permitted.length){
      this.db.prepare("UPDATE goal_scope_requests SET state='cancelled' WHERE task_id=? AND attempt_id<>? AND state='pending' AND checkpoint_id IS NULL").run(task.id,a.id);
      const existing=this.db.prepare("SELECT id FROM goal_scope_requests WHERE task_id=? AND attempt_id=? AND state='pending'").get(task.id,a.id);
      if(existing)return {admitted:false,reason:'scope_expansion_pending',scopeRequestId:String(existing.id)};
      const id=randomUUID();
      this.db.prepare("INSERT INTO goal_scope_requests VALUES(?,?,?,?,?,?,'pending',?,NULL)").run(id,task.id,a.id,root.id,root.revision,JSON.stringify(op),req.now);
      this.transitions.event(req.now,run.id,id,'authority.scope_requested',{taskId:task.id,capability:op.capability,risk:op.risk});
      return {admitted:false,reason:'scope_expansion_pending',scopeRequestId:id};
    }
    // Approval binds the exact normalized arguments and current scope, not just a tool name.
    const operationKey=hash([req.logicalActionKey,op.adapterId,op.capability,op.target,op.argumentDigest,op.effect,op.risk]);
    const priorAction=op.effect==='write'?this.db.prepare('SELECT * FROM goal_action_intents WHERE task_id=? AND action_key=?').get(task.id,req.logicalActionKey):undefined;
    if(priorAction&&(priorAction.operation_digest!==operationKey||priorAction.state!=='failed_safe'))return deny(priorAction.state==='confirmed'?'effect_already_confirmed':'effect_unverified');
    const needsApproval=op.risk==='critical'||permitted.some(r=>r.mode==='approve');
    let approvalId:string|undefined;
    if(needsApproval){
      if(!op.reviewPreview?.trim())return deny('approval_preview_missing');
      this.db.prepare("UPDATE goal_approvals SET state='expired' WHERE expires_at<=? AND state IN ('pending','approved') AND used_at IS NULL").run(req.now);
      const prior=this.db.prepare("SELECT * FROM goal_approvals WHERE task_id=? AND root_id=? AND root_revision=? AND child_id=? AND operation_key=? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1").get(task.id,root.id,root.revision,child.id,operationKey);
      if(prior?.state==='rejected')return deny('approval_rejected');
      if(prior?.state==='approved'&&Number(prior.expires_at)>req.now)approvalId=String(prior.id);
      else if(prior?.state==='pending')return {admitted:false,reason:'approval_pending',approvalId:String(prior.id)};
      else{
        const id=randomUUID(),expiresAt=Math.min(child.validUntil,root.validUntil,req.now+3600000);
        this.db.prepare("INSERT INTO goal_approvals VALUES(?,?,?,?,?,?,?,'pending',?,NULL,?)").run(id,task.id,root.id,root.revision,child.id,operationKey,JSON.stringify(op),expiresAt,req.now);
        this.transitions.event(req.now,run.id,id,'approval.pending',{taskId:task.id,risk:op.risk});
        return {admitted:false,reason:'approval_pending',approvalId:id};
      }
    }
    let actionId:string|undefined;
    if(op.effect==='write'){
      const prior=priorAction;
      actionId=prior?String(prior.id):randomUUID();
      if(prior&&this.db.prepare('SELECT 1 FROM goal_action_attempts WHERE action_id=? AND attempt_id=?').get(actionId,a.id))return deny('effect_attempt_already_used');
      if(prior)this.db.prepare("UPDATE goal_action_intents SET state='reserved',evidence=NULL,settled_at=NULL WHERE id=? AND state='failed_safe'").run(actionId);
      else this.db.prepare("INSERT INTO goal_action_intents(id,task_id,action_key,operation_digest,state,evidence,operation_json,settled_at) VALUES(?,?,?,?,'reserved',NULL,?,NULL)").run(actionId,task.id,req.logicalActionKey,operationKey,JSON.stringify(op));
      this.db.prepare("INSERT INTO goal_action_attempts(action_id,attempt_id,state,evidence,settled_at) VALUES(?,?,'reserved',NULL,NULL)").run(actionId,a.id);
    }
    if(approvalId)this.db.prepare('UPDATE goal_approvals SET used_at=? WHERE id=? AND used_at IS NULL').run(req.now,approvalId);
    const notice=permitted.some(r=>r.mode==='notify');
    if(notice)this.transitions.event(req.now,run.id,task.id,'authority.notice',{capability:op.capability,risk:op.risk});
    return {admitted:true,reason:'authorized',actionId,notice};
  }
  scopeRequest(id:string):GoalScopeRequest|null{
    const r=this.db.prepare('SELECT * FROM goal_scope_requests WHERE id=?').get(id);
    return r?{id:String(r.id),taskId:String(r.task_id),attemptId:String(r.attempt_id),rootId:String(r.root_id),rootRevision:Number(r.root_revision),operation:JSON.parse(String(r.operation_json)),state:r.state as GoalScopeRequest['state'],createdAt:Number(r.created_at)}:null;
  }
  pendingScopeRequests(){return this.db.prepare("SELECT q.id FROM goal_scope_requests q JOIN goal_tasks t ON t.id=q.task_id WHERE q.state='pending' AND q.checkpoint_id IS NOT NULL AND t.state='waiting' AND t.blocker='authorization' ORDER BY q.created_at LIMIT 100").all().map(r=>this.scopeRequest(String(r.id))!);}
  resolveScopeRequest(id:string,rootRevision:number,approved:boolean,now:number,mode?:'automatic'|'notify'|'approve'){
    const request=this.scopeRequest(id),t=request?getTask(this.db,request.taskId):null,run=t?getRun(this.db,t.runId):null;
    if(!request||!t||!run||getAttempt(this.db,request.attemptId)?.state!=='suspended'||request.state!=='pending'||request.rootRevision!==rootRevision||t.state!=='waiting'||t.blocker!=='authorization'||run.mode!=='running')return false;
    const root=this.root(request.rootId),op=request.operation;
    if(!operationInGoalScope(run.definition,op)||!root||root.revision!==rootRevision||root.revokedAt!==null||root.validUntil<=now||root.goalRevision!==run.goalRevision)return false;
    if(approved){
      if(root.rules.length>=128||root.rules.some(r=>goalRuleMatches(r,op)&&r.mode==='deny'))return false;
      const selected=op.risk==='critical'?'approve':mode??(op.risk==='low'?'automatic':op.risk==='medium'?'notify':'approve');
      if(!['automatic','notify','approve'].includes(selected))return false;
      const rule={id:'scope-'+id,capability:op.capability,target:op.target,maxRisk:op.risk,mode:selected};
      if(!this.install({...root,revision:root.revision+1,rules:[...root.rules,rule]}))return false;
    }
    this.db.prepare('UPDATE goal_scope_requests SET state=? WHERE id=?').run(approved?'approved':'rejected',id);
    if(approved)this.transitions.apply(t,{type:'authorization_restored'},now);
    return true;
  }
  reconcileScopeRequests(now:number){
    let count=0;
    for(const p of this.pendingScopeRequests()){
      const t=getTask(this.db,p.taskId),r=t?getRun(this.db,t.runId):null,root=this.root(p.rootId);
      if(!t||!r||!root||r.mode!=='running'||root.revokedAt!==null||root.validUntil<=now||root.goalRevision!==r.goalRevision||root.revision===p.rootRevision)continue;
      if(!operationInGoalScope(r.definition,p.operation)){
        this.db.prepare("UPDATE goal_scope_requests SET state='rejected' WHERE id=?").run(p.id);
        continue;
      }
      const matching=root.rules.filter(rule=>goalRuleMatches(rule,p.operation));
      if(matching.some(rule=>rule.mode==='deny'))this.db.prepare("UPDATE goal_scope_requests SET state='rejected' WHERE id=?").run(p.id);
      else if(matching.some(rule=>ruleInGoalScope(r.definition,rule)&&risks.indexOf(rule.maxRisk)>=risks.indexOf(p.operation.risk))){
        this.db.prepare("UPDATE goal_scope_requests SET state='approved' WHERE id=?").run(p.id);
        this.transitions.apply(t,{type:'authorization_restored'},now);
      }else this.db.prepare('UPDATE goal_scope_requests SET root_revision=? WHERE id=?').run(root.revision,p.id);
      count++;
    }
    this.db.prepare("UPDATE goal_scope_requests SET state='cancelled' WHERE state='pending' AND task_id IN(SELECT id FROM goal_tasks WHERE state IN('succeeded','failed','cancelled'))").run();
    return count;
  }
  readTargetAllowed(req:GoalOperationRequest,target:string){
    if(req.operation.effect!=='read'||!this.operationActive(req))return false;
    const child=this.child(req.taskAuthorizationId),root=child?this.root(child.rootId):null;
    if(!child||!root)return false;
    const a=getAttempt(this.db,req.attemptId),t=a?getTask(this.db,a.taskId):null,run=t?getRun(this.db,t.runId):null;
    const operation={...req.operation,target};
    if(!run||!operationInGoalScope(run.definition,operation))return false;
    const matching=root.rules.filter(r=>goalRuleMatches(r,operation));
    if(matching.some(r=>r.mode==='deny'))return false;
    const permitted=matching.filter(r=>child.ruleIds.includes(r.id)&&ruleInGoalScope(run.definition,r)&&risks.indexOf(operation.risk)<=risks.indexOf(r.maxRisk));
    return operation.risk!=='critical'&&permitted.length>0&&!permitted.some(r=>r.mode==='approve');
  }
  readTargetDenied(req:GoalOperationRequest,target:string){
    const child=this.child(req.taskAuthorizationId),root=child?this.root(child.rootId):null;
    if(!root)return false;
    const operation={...req.operation,target};
    return root.rules.some(r=>r.mode==='deny'&&goalRuleMatches(r,operation));
  }
  operationActive(req:GoalOperationRequest):boolean{
    const a=getAttempt(this.db,req.attemptId),t=a?getTask(this.db,a.taskId):null,r=t?getRun(this.db,t.runId):null;
    const c=this.child(req.taskAuthorizationId),root=c?this.root(c.rootId):null;
    return !!a&&!!t&&!!r&&!!c&&!!root&&a.state==='running'&&a.leaseToken===req.leaseToken&&a.leaseUntil>req.now&&a.number===t.attemptCount&&t.state==='running'&&r.mode==='running'&&
      c.taskId===t.id&&c.runId===r.id&&root.revision===c.rootRevision&&c.revokedAt===null&&c.validUntil>req.now&&root.revokedAt===null&&root.validUntil>req.now&&root.validFrom<=req.now&&r.definition.authorizationRef===root.id&&operationInGoalScope(r.definition,req.operation);
  }
  resolve(id:string,operationKey:string,approved:boolean,now:number){
    const row=this.db.prepare("SELECT * FROM goal_approvals WHERE id=? AND state='pending' AND operation_key=? AND expires_at>?").get(id,operationKey,now);
    if(!row)return false;
    const root=this.root(String(row.root_id)),child=this.child(String(row.child_id));
    if(!root||!child||root.revision!==row.root_revision||root.revokedAt!==null||child.revokedAt!==null||now>=child.validUntil||now>=root.validUntil)return false;
    return this.db.prepare("UPDATE goal_approvals SET state=? WHERE id=? AND state='pending'").run(approved?'approved':'rejected',id).changes===1;
  }
  settleEffect(actionId:string,attemptId:string,proof:GoalEffectProof,now:number){
    safeTime(now);
    if(!['unknown','confirmed','failed_safe'].includes(proof.state)||!proof.evidenceRef.trim()||proof.evidenceRef.length>2000)return false;
    const row=this.db.prepare('SELECT * FROM goal_action_attempts WHERE action_id=? AND attempt_id=?').get(actionId,attemptId);
    if(!row||!['reserved','unknown'].includes(String(row.state)))return false;
    const latest=this.db.prepare('SELECT attempt_id FROM goal_action_attempts WHERE action_id=? ORDER BY rowid DESC LIMIT 1').get(actionId);
    if(latest?.attempt_id!==attemptId)return false;
    this.db.prepare('UPDATE goal_action_attempts SET state=?,evidence=?,settled_at=? WHERE action_id=? AND attempt_id=?').run(proof.state,proof.evidenceRef,now,actionId,attemptId);
    this.db.prepare('UPDATE goal_action_intents SET state=?,evidence=?,settled_at=? WHERE id=?').run(proof.state,proof.evidenceRef,now,actionId);
    return true;
  }
}
