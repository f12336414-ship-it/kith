import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalScheduling} from '../dist/adapters/storage/sqlite-goal-scheduling.js';
import {SqliteGoalEvidence} from '../dist/adapters/storage/sqlite-goal-evidence.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';

const sha256=s=>createHash('sha256').update(s).digest('hex');
const goalSpec=(over={})=>({id:'g',kind:'once',title:'recovery fixture',objective:'verify recovery storage',acceptance:['done'],constraints:[],authorizationRef:null,triggerSpec:null,...over});
const taskSpec=(key,over={})=>({key,objective:key,acceptance:['verified'],capabilities:['fixture.read'],dependsOn:[],effectRisk:'read_only',maxAttempts:2,...over});
const issue=(code,criterionId='0',missingEvidence=[])=>({criterionId,code,description:`issue:${code}`,evidenceRefs:[],missingEvidence});
const decision=(verdict,issues=[],summary=`verdict:${verdict}`)=>({verdict,issues,summary,criteria:[{index:0,passed:verdict==='accepted',refs:[],reason:summary}]});

function createFixture(t,{budget,nowStart=1000}={}){
  const dir=mkdtempSync(join(tmpdir(),'kith-goal-recovery-storage-'));
  const dbPath=join(dir,'candidate.db');
  let db,port,store,evidence,kernel,authority,now=nowStart;
  const reopen=()=>{
    db?.close();
    db=new DatabaseSync(dbPath);
    port=new SqliteGoalKernel(db,reduceGoalTask);
    store=new SqliteGoalScheduling(db);
    evidence=new SqliteGoalEvidence(db,s=>s,()=>now);
    kernel=new GoalKernel(port);
    authority=new GoalAuthorityService(port);
  };
  reopen();
  t.after(()=>{db?.close();rmSync(dir,{recursive:true,force:true});});
  const register=(provides=['fixture.read','fixture.write','fixture.screenshot'])=>{
    const manifest={id:'fixture-skill',version:'v1',enabled:true,provides,requiresMcp:[]};
    assert.equal(kernel.registerWorker({
      id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:2,readOnly:false,
      bindings:{skills:[{id:manifest.id,version:manifest.version}],mcp:[]},
    },{skills:[manifest],mcp:[]},now),true);
  };
  const grant=(task,run,caps,target='fixture://item/1')=>{
    const rules=caps.map((capability,i)=>({id:'r'+i,capability,target,maxRisk:'high',mode:'automatic'}));
    const root={id:'root',revision:1,goalId:run.goalId,goalRevision:run.goalRevision,validFrom:0,validUntil:now+1000000,revokedAt:null,rules};
    assert.equal(authority.installOwnerAuthorization(root),true);
    assert.equal(authority.restrictToTask({
      id:'child-'+task.id,rootId:'root',rootRevision:1,goalId:run.goalId,goalRevision:run.goalRevision,
      runId:run.id,taskId:task.id,ruleIds:rules.map(r=>r.id),maxRisk:'high',validUntil:now+900000,revokedAt:null,
    },now),true);
    return 'child-'+task.id;
  };
  return {
    get db(){return db;},
    get port(){return port;},
    get store(){return store;},
    get evidence(){return evidence;},
    get kernel(){return kernel;},
    get authority(){return authority;},
    get now(){return now;},
    set now(v){now=v;},
    reopen,register,grant,budget,
  };
}

test('legacy DB migrates additively without losing rows in goal_tasks, goal_verifications, or goal_read_receipts',t=>{
  const dir=mkdtempSync(join(tmpdir(),'kith-legacy-migration-'));
  const dbPath=join(dir,'legacy.db');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const raw=new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE goal_runtime_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),mode TEXT NOT NULL CHECK(mode IN ('isolated','rehearsal','active')));
    INSERT INTO goal_runtime_identity VALUES(1,'isolated');
    CREATE TABLE goal_runtime_switch(singleton INTEGER PRIMARY KEY CHECK(singleton=1),stopped INTEGER NOT NULL CHECK(stopped IN (0,1)));
    INSERT INTO goal_runtime_switch VALUES(1,0);
    CREATE TABLE goals(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,definition_json TEXT NOT NULL,state TEXT NOT NULL);
    CREATE TABLE goal_revisions(goal_id TEXT NOT NULL,revision INTEGER NOT NULL,definition_json TEXT NOT NULL,PRIMARY KEY(goal_id,revision));
    CREATE TABLE goal_runs(id TEXT PRIMARY KEY,goal_id TEXT NOT NULL,goal_revision INTEGER NOT NULL,trigger_key TEXT NOT NULL,definition_json TEXT NOT NULL,state TEXT NOT NULL,mode TEXT NOT NULL,control_revision INTEGER NOT NULL,accepted_evidence TEXT,created_at INTEGER NOT NULL);
    CREATE TABLE goal_tasks(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,task_key TEXT NOT NULL,spec_json TEXT NOT NULL,state TEXT NOT NULL,blocker TEXT,accepted_evidence TEXT,attempt_count INTEGER NOT NULL DEFAULT 0,failed_attempts INTEGER NOT NULL DEFAULT 0,UNIQUE(run_id,task_key));
    CREATE TABLE goal_attempts(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,worker_id TEXT NOT NULL,worker_revision TEXT NOT NULL,number INTEGER NOT NULL,lease_token TEXT NOT NULL UNIQUE,lease_until INTEGER NOT NULL,state TEXT NOT NULL,stop_evidence TEXT,observation TEXT,effect_resolution TEXT,planned_stop INTEGER NOT NULL DEFAULT 0,checkpoint_id TEXT,started_at INTEGER NOT NULL,UNIQUE(task_id,number));
    CREATE TABLE goal_action_intents(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,action_key TEXT NOT NULL,operation_digest TEXT NOT NULL,state TEXT NOT NULL,evidence TEXT,UNIQUE(task_id,action_key));
    CREATE TABLE goal_verifications(subject TEXT NOT NULL,subject_id TEXT NOT NULL,run_id TEXT NOT NULL,attempt_id TEXT,state TEXT NOT NULL,token TEXT,lease_until INTEGER,next_at INTEGER,reason TEXT,PRIMARY KEY(subject,subject_id));
    CREATE TABLE goal_read_receipts(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,capability TEXT NOT NULL,binding_id TEXT NOT NULL,binding_version TEXT NOT NULL,target TEXT NOT NULL,result_text TEXT NOT NULL);
  `);
  const g=goalSpec(),ts=taskSpec('t1');
  raw.prepare('INSERT INTO goals VALUES(?,?,?,?)').run('g',1,JSON.stringify(g),'active');
  raw.prepare('INSERT INTO goal_revisions VALUES(?,?,?)').run('g',1,JSON.stringify(g));
  raw.prepare('INSERT INTO goal_runs VALUES(?,?,?,?,?,?,?,?,?,?)').run('r1','g',1,'once',JSON.stringify(g),'active','running',1,null,100);
  raw.prepare('INSERT INTO goal_tasks VALUES(?,?,?,?,?,?,?,?,?)').run('t1','r1','t1',JSON.stringify(ts),'verifying',null,null,1,0);
  raw.prepare('INSERT INTO goal_attempts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('a1','t1','w','v1',1,'tok',500,'ended','stopped','obs',null,0,null,100);
  raw.prepare('INSERT INTO goal_verifications VALUES(?,?,?,?,?,?,?,?,?)').run('task','t1','r1','a1','blocked',null,null,null,'legacy_reason');
  raw.prepare('INSERT INTO goal_read_receipts VALUES(?,?,?,?,?,?,?)').run('rr1','a1','fixture.read','b1','1','fixture://1','legacy body');
  raw.close();

  const db=new DatabaseSync(dbPath);
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask);
  const store=new SqliteGoalScheduling(db);
  const ev=new SqliteGoalEvidence(db,s=>s,()=>200);
  // Idempotent second construction on migrated DB.
  new SqliteGoalKernel(db,reduceGoalTask);
  new SqliteGoalScheduling(db);
  new SqliteGoalEvidence(db,s=>s,()=>200);

  const [task]=port.listTasks('r1');
  assert.equal(task.id,'t1');
  assert.equal(task.recoveryCount,0);
  assert.equal(task.recoveryMode,null);
  assert.equal(task.repairFeedback,null);
  assert.equal(task.repairCapabilities,null);
  assert.equal(task.repairIssues,null);
  assert.equal(task.progressFingerprint,null);
  assert.equal(task.lastRecoveryKey,null);
  assert.deepEqual(store.verificationStatus('r1'),[{subject:'task',id:'t1',state:'blocked',reason:'legacy_reason'}]);
  assert.deepEqual(store.verificationHistory('r1'),[]);
  assert.deepEqual(port.recoveryHistory('t1'),[]);
  const taskEv=ev.task('t1','a1');
  assert.ok(taskEv.facts.some(f=>f.ref==='read:rr1'&&f.text==='legacy body'));
  assert.equal(taskEv.timeZone.length>0,true);
  assert.match(taskEv.businessDate,/^\d{4}-\d{2}-\d{2}$/);
  assert.ok(taskEv.evidenceRequirements.some(r=>r.capability==='fixture.read'));
});

test('recordVerificationDecision keeps immutable history while requestTaskRecovery clears active blocked row for Attempt 2',t=>{
  const f=createFixture(t);
  f.kernel.createGoal(goalSpec());
  f.register();
  const run=f.kernel.trigger('g','once',[taskSpec('t1',{capabilities:['fixture.read','fixture.write'],outputs:['report']})],f.now++);
  const task=f.port.listTasks(run.id)[0];

  const a1=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(f.port.observe(a1.id,a1.leaseToken,JSON.stringify({answer:'draft',artifacts:{report:'v1'}}),f.now++),true);
  assert.equal(f.port.confirmStopped(a1.id,'stopped-1',f.now++),true);

  const v1=f.store.claimVerification('task',f.now++,1000);
  const d1=decision('rejected',[issue('missing_evidence')],'missing screenshot evidence');
  assert.equal(f.store.recordVerificationDecision(v1,d1,f.now++),true);
  // Stale token cannot re-settle.
  assert.equal(f.store.recordVerificationDecision(v1,d1,f.now++),false);

  const status1=f.store.verificationStatus(run.id);
  assert.equal(status1[0].state,'blocked');
  assert.equal(status1[0].attemptId,a1.id);
  assert.equal(status1[0].verdict,'rejected');
  assert.deepEqual(status1[0].decision,d1);
  assert.equal(f.store.verificationHistory(run.id).length,1);

  // Duplicate requestKey and concurrent calls produce exactly 1 dispatched recovery.
  const req={
    taskId:task.id,expectedAttemptId:a1.id,mode:'collect_evidence',requestKey:'rec-1',
    issues:d1.issues,reason:'collect missing evidence',allowedCapabilities:['fixture.read','fixture.write'],
    feedback:'gather fixture.read proof',source:'auto',
  };
  const r1=f.port.requestTaskRecovery(req,f.now++);
  const r2=f.port.requestTaskRecovery(req,f.now++);
  const r3=f.port.requestTaskRecovery({...req,requestKey:'rec-2'},f.now++);
  assert.equal(r1.admitted,true);
  assert.equal(r1.reason,'recovery_dispatched');
  assert.equal(r2.admitted,false);
  assert.equal(r2.reason,'duplicate_request');
  assert.equal(r2.record.id,r1.record.id);
  assert.equal(r3.admitted,false);
  assert.equal(r3.reason,'stale_or_invalid_task_state');

  // Active blocked row cleared while history remains permanently intact.
  assert.deepEqual(f.store.verificationStatus(run.id),[]);
  assert.equal(f.store.verificationHistory(run.id).length,1);
  const readyTask=f.port.listTasks(run.id)[0];
  assert.equal(readyTask.state,'ready');
  assert.equal(readyTask.recoveryCount,1);
  assert.equal(readyTask.recoveryMode,'collect_evidence');
  assert.deepEqual(readyTask.repairCapabilities,['fixture.read'],'write capability stripped');
  assert.equal(readyTask.lastRecoveryKey,'rec-1');

  // Attempt 2 links to recovery record and is independently verifiable.
  const a2=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(a2.number,2);
  assert.equal(f.port.recoveryHistory(task.id).length,1);
  assert.equal(f.port.recoveryHistory(task.id)[0].fromAttemptId,a1.id);
  assert.equal(f.port.recoveryHistory(task.id)[0].toAttemptId,a2.id);

  // Prior staged draft is readable for repair input while committedGoalArtifacts still requires Attempt 2.
  const prior=f.port.priorStagedArtifacts(task.id,a2.number);
  assert.equal(prior.length,1);
  assert.equal(prior[0].attemptId,a1.id);
  assert.equal(prior[0].content,'v1');
  assert.equal(f.port.hasCommittedOutputs(task.id,a1.id),false);

  // Observe Attempt 2 and verify cleanly.
  assert.equal(f.port.observe(a2.id,a2.leaseToken,JSON.stringify({answer:'final',artifacts:{report:'v2'}}),f.now++),true);
  assert.equal(f.port.confirmStopped(a2.id,'stopped-2',f.now++),true);
  const v2=f.store.claimVerification('task',f.now++,1000);
  assert.equal(v2.attemptId,a2.id);
  const d2=decision('accepted',[],'verified v2');
  assert.equal(f.store.recordVerificationDecision(v2,d2,f.now++),true);
  assert.equal(f.store.verificationHistory(run.id).length,2);
  // Attempting accept via re-claim token matches active 'checking' row when using settle/accept flow.
  assert.equal(f.store.wakeVerification('task',task.id,f.now++),false,'verified row not woken');
  assert.equal(f.port.priorStagedArtifacts(task.id,3)[0].content,'v2');
  assert.equal(f.port.hasCommittedOutputs(task.id,a2.id),true);
  // Resetting with manual revise_output verifies legacy accept path + discards staged artifacts only on permanent reject.
  f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a2.id,mode:'revise_output',requestKey:'rec-manual',issues:[],reason:'polish',source:'manual'},f.now++);
  const a3=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(f.port.observe(a3.id,a3.leaseToken,JSON.stringify({answer:'final-3',artifacts:{report:'v3'}}),f.now++),true);
  assert.equal(f.port.confirmStopped(a3.id,'stopped-3',f.now++),true);
  const v3=f.store.claimVerification('task',f.now++,1000);
  assert.equal(f.port.acceptTask(task.id,a3.id,'accepted v3',f.now++,v3.token),true);
  assert.equal(f.port.listTasks(run.id)[0].state,'succeeded');
  assert.equal(f.store.verificationHistory(run.id).length,2);
});

test('possible_write task with confirmed effect and maxAttempts=1 recovers via revise_output on same budget ledger',t=>{
  const budget={maxModelSteps:12,maxGeneratedTokens:49152,maxWallMs:60000};
  const f=createFixture(t,{budget});
  f.kernel.createGoal(goalSpec({authorizationRef:'root',budget}));
  f.register(['fixture.write']);
  const run=f.kernel.trigger('g','once',[taskSpec('w1',{capabilities:['fixture.write'],effectRisk:'possible_write',maxAttempts:1,outputs:['summary']})],f.now++);
  const task=f.port.listTasks(run.id)[0];
  const child=f.grant(task,run,['fixture.write']);

  const a1=f.port.claim(task.id,f.now++,1000).attempt;
  const op={adapterId:'fixture',capability:'fixture.write',target:'fixture://item/1',argumentDigest:'a'.repeat(64),risk:'high',effect:'write',verified:true,systemBoundary:'permitted'};
  const auth=f.authority.authorize({taskAuthorizationId:child,attemptId:a1.id,leaseToken:a1.leaseToken,logicalActionKey:'pub-1',operation:op,now:f.now++});
  assert.equal(auth.admitted,true);
  assert.equal(f.port.settleEffect(auth.actionId,a1.id,{state:'confirmed',evidenceRef:'remote-id-123'},f.now++),true);
  assert.equal(f.port.observe(a1.id,a1.leaseToken,JSON.stringify({answer:'partial',artifacts:{summary:'short draft'}}),f.now++),true);
  assert.equal(f.port.confirmStopped(a1.id,'stopped-1',f.now++),true);
  assert.equal(f.port.taskHasExternalEffects(task.id),true);
  assert.deepEqual(f.port.taskEffectSummary(task.id),{hasConfirmed:true,hasUnknown:false});

  // Remaining budget is 12-8=4 steps and 49152-32768=16384 tokens — enough for revise_output (4 steps, 16384 tokens), NOT collect_evidence (6 steps).
  const scope={goalId:'g',revision:1,key:'once',policy:budget};
  assert.equal(f.port.budgets.hasRemainingBudget(scope,4,16384,f.now),true);
  assert.equal(f.port.budgets.hasRemainingBudget(scope,6,24576,f.now),false);

  const v1=f.store.claimVerification('task',f.now++,1000);
  f.store.recordVerificationDecision(v1,decision('rejected',[issue('incomplete_output')],'summary too brief'),f.now++);
  const rec=f.port.requestTaskRecovery({
    taskId:task.id,expectedAttemptId:a1.id,mode:'revise_output',requestKey:'rev-1',
    issues:[issue('incomplete_output')],reason:'expand summary',allowedCapabilities:['fixture.write'],source:'auto',
  },f.now++);
  assert.equal(rec.admitted,true);
  assert.deepEqual(f.port.listTasks(run.id)[0].repairCapabilities,[]);

  // Claim Attempt 2 despite maxAttempts=1 and verify it charges the exact same budget ledger.
  const a2=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(a2.number,2);
  assert.equal(f.port.budgets.usage(scope).chargedSteps,12);
  assert.equal(f.port.budgets.usage(scope).chargedGeneratedTokens,49152);
  assert.equal(f.port.priorStagedArtifacts(task.id,a2.number)[0].content,'short draft');
  assert.equal(f.port.observe(a2.id,a2.leaseToken,JSON.stringify({answer:'done',artifacts:{summary:'complete summary'}}),f.now++),true);
  assert.equal(f.port.confirmStopped(a2.id,'stopped-2',f.now++),true);
  const v2=f.store.claimVerification('task',f.now++,1000);
  assert.equal(f.port.acceptTask(task.id,a2.id,'complete and confirmed',f.now++,v2.token),true);
  assert.equal(f.port.listTasks(run.id)[0].state,'succeeded');
});

test('unknown effect blocks collect_evidence/revise_output/reverify and forces reconcile_effect',t=>{
  const f=createFixture(t);
  f.kernel.createGoal(goalSpec({authorizationRef:'root'}));
  f.register(['fixture.read','fixture.write']);
  const run=f.kernel.trigger('g','once',[taskSpec('u1',{capabilities:['fixture.read','fixture.write'],effectRisk:'possible_write'})],f.now++);
  const task=f.port.listTasks(run.id)[0];
  const child=f.grant(task,run,['fixture.read','fixture.write']);

  const a1=f.port.claim(task.id,f.now++,1000).attempt;
  const op={adapterId:'fixture',capability:'fixture.write',target:'fixture://item/1',argumentDigest:'b'.repeat(64),risk:'high',effect:'write',verified:true,systemBoundary:'permitted'};
  const auth=f.authority.authorize({taskAuthorizationId:child,attemptId:a1.id,leaseToken:a1.leaseToken,logicalActionKey:'pub-u',operation:op,now:f.now++});
  assert.equal(auth.admitted,true);
  assert.equal(f.port.settleEffect(auth.actionId,a1.id,{state:'unknown',evidenceRef:'timeout'},f.now++),true);
  // Seed verifying state directly after stop to simulate an effect becoming unknown before recovery admission.
  f.db.prepare("UPDATE goal_attempts SET state='ended',observation='obs',stop_evidence='stopped' WHERE id=?").run(a1.id);
  f.db.prepare("UPDATE goal_tasks SET state='verifying' WHERE id=?").run(task.id);
  const v1=f.store.claimVerification('task',f.now++,1000);
  f.store.recordVerificationDecision(v1,decision('rejected',[issue('effect_unknown')],'unknown write'),f.now++);

  for(const mode of ['collect_evidence','revise_output','reverify']){
    const denied=f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode,requestKey:`deny-${mode}`,issues:[issue('effect_unknown')],reason:'bad'},f.now++);
    assert.equal(denied.admitted,false);
    assert.equal(denied.reason,'effect_unknown_requires_reconciliation');
  }
  const ok=f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'reconcile_effect',requestKey:'reconcile-1',issues:[issue('effect_unknown')],reason:'check remote'},f.now++);
  assert.equal(ok.admitted,true);
  assert.equal(ok.reason,'reconcile_requested');
  const waiting=f.port.listTasks(run.id)[0];
  assert.equal(waiting.state,'waiting');
  assert.equal(waiting.blocker,'effect_unverified');
  assert.deepEqual(f.store.verificationStatus(run.id),[]);
  assert.equal(f.store.verificationHistory(run.id).length,1);
});

test('budget_exhausted refuses recovery cleanly; pause/cancel/restart preserve history; resolveHumanReview handles all actions',t=>{
  const budget={maxModelSteps:10,maxGeneratedTokens:40960,maxWallMs:60000};
  const f=createFixture(t,{budget});
  f.kernel.createGoal(goalSpec({budget}));
  f.register(['fixture.read']);
  const run=f.kernel.trigger('g','once',[taskSpec('b1',{capabilities:['fixture.read'],outputs:['out']})],f.now++);
  const task=f.port.listTasks(run.id)[0];

  const a1=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(f.port.observe(a1.id,a1.leaseToken,JSON.stringify({answer:'obs',artifacts:{out:'draft-1'}}),f.now++),true);
  assert.equal(f.port.confirmStopped(a1.id,'stopped-1',f.now++),true);
  const v1=f.store.claimVerification('task',f.now++,1000);
  f.store.recordVerificationDecision(v1,decision('rejected',[issue('missing_evidence')],'need more'),f.now++);

  // Only 2 steps remain (10 - 8), so both revise_output (4) and collect_evidence (6) refuse cleanly.
  const noBudget=f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'revise_output',requestKey:'b-rev',issues:[issue('incomplete_output')],reason:'revise'},f.now++);
  assert.equal(noBudget.admitted,false);
  assert.equal(noBudget.reason,'budget_exhausted');
  assert.equal(f.port.listTasks(run.id)[0].state,'verifying');

  // Extend budget and test pause/restart fencing.
  const scope={goalId:'g',revision:1,key:'once',policy:budget};
  assert.equal(f.port.extendBudget(scope,1,{maxModelSteps:24,maxGeneratedTokens:98304,maxWallMs:120000},f.now++),true);
  assert.equal(f.port.controlRun(run.id,'paused',1,f.now++),true);
  f.reopen();
  const pausedDeny=f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'human_review',requestKey:'paused-hr',issues:[],reason:'pause check'},f.now++);
  assert.equal(pausedDeny.admitted,false);
  assert.equal(pausedDeny.reason,'stale_or_invalid_task_state');
  assert.equal(f.store.verificationHistory(run.id).length,1);

  assert.equal(f.port.controlRun(run.id,'running',2,f.now++),true);
  const hr=f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'human_review',requestKey:'hr-1',issues:[issue('missing_evidence')],reason:'No meaningful progress detected'},f.now++);
  assert.equal(hr.admitted,true);
  assert.equal(hr.record.state,'stopped_no_progress');
  assert.equal(f.port.listTasks(run.id)[0].blocker,'human_review');

  // resolveHumanReview('reverify') transitions back to verifying and queues retry_wait.
  assert.deepEqual(f.port.resolveHumanReview(task.id,'reverify','hr-rev',f.now++),{admitted:true,reason:'reverify_queued'});
  assert.deepEqual(f.port.resolveHumanReview(task.id,'reverify','hr-rev',f.now++),{admitted:false,reason:'duplicate_request'});
  assert.equal(f.port.listTasks(run.id)[0].state,'verifying');
  assert.equal(f.store.verificationStatus(run.id)[0].state,'retry_wait');

  // Re-enter human_review and resolve with 'collect_evidence'.
  const v2=f.store.claimVerification('task',f.now++,1000);
  f.store.settleVerification(v2,false,'verifier_unavailable',f.now++);
  assert.equal(f.store.verificationHistory(run.id).at(-1).verdict,'inconclusive');
  assert.equal(f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'human_review',requestKey:'hr-2',issues:[issue('missing_evidence')],reason:'manual check'},f.now++).admitted,true);
  assert.deepEqual(f.port.resolveHumanReview(task.id,'collect_evidence','hr-collect',f.now++),{admitted:true,reason:'recovery_dispatched'});
  const t2=f.port.listTasks(run.id)[0];
  assert.equal(t2.state,'ready');
  assert.equal(t2.recoveryMode,'collect_evidence');
  assert.deepEqual(f.store.verificationStatus(run.id),[]);

  // Permanent rejectTask discards staged drafts across both Attempt 1 and Attempt 2.
  const a2=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(f.port.observe(a2.id,a2.leaseToken,JSON.stringify({answer:'obs2',artifacts:{out:'draft-2'}}),f.now++),true);
  assert.equal(f.port.confirmStopped(a2.id,'stopped-2',f.now++),true);
  assert.equal(f.port.rejectTask(task.id,a2.id,'permanent fail',f.now++),true);
  assert.deepEqual(f.port.priorStagedArtifacts(task.id,3),[]);
  assert.equal(f.db.prepare("SELECT count(*) n FROM goal_artifacts WHERE task_id=? AND state='staged'").get(task.id).n,0);
});

test('resolveHumanReview cancel converges run and preserves recovery history after restart',t=>{
  const f=createFixture(t);
  f.kernel.createGoal(goalSpec());
  f.register(['fixture.read']);
  const run=f.kernel.trigger('g','once',[taskSpec('c1')],f.now++);
  const task=f.port.listTasks(run.id)[0];
  const a1=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(f.port.observe(a1.id,a1.leaseToken,'obs',f.now++),true);
  assert.equal(f.port.confirmStopped(a1.id,'stopped',f.now++),true);
  assert.equal(f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'human_review',requestKey:'c-hr',issues:[],reason:'stop?'},f.now++).admitted,true);
  assert.deepEqual(f.port.resolveHumanReview(task.id,'cancel','c-cancel',f.now++),{admitted:true,reason:'task_cancelled'});
  f.reopen();
  assert.equal(f.port.listTasks(run.id)[0].state,'cancelled');
  assert.equal(f.port.getRun(run.id).state,'failed');
  assert.equal(f.port.recoveryHistory(task.id).length,2);
  assert.equal(f.port.recoveryHistory(task.id)[1].state,'rejected');
});

test('SqliteGoalEvidence persists receipt metadata, preserves 16000-char historical reads with truncated flag, and attaches TZ/businessDate/requirements',t=>{
  const fixedNow=Date.UTC(2026,11,30,17,0,0); // 2026-12-31 01:00 in Asia/Shanghai
  const f=createFixture(t,{nowStart:fixedNow});
  f.kernel.createGoal(goalSpec({
    kind:'recurring',
    authorizationRef:'root',
    triggerSpec:[{id:'daily',kind:'daily',startAt:fixedNow,scheduleLocalTime:'09:00',scheduleTimeZone:'Asia/Shanghai',overlap:'skip'}],
  }));
  f.register(['fixture.read']);
  const run=f.kernel.trigger('g','daily-1',[taskSpec('e1',{capabilities:['fixture.read'],outputs:['summary']})],f.now);
  const task=f.port.listTasks(run.id)[0];
  const child=f.grant(task,run,['fixture.read']);

  const a1=f.port.claim(task.id,f.now,1000).attempt;
  const op={adapterId:'fixture',capability:'fixture.read',target:'fixture://item/1',argumentDigest:'c'.repeat(64),risk:'low',effect:'read',verified:true,systemBoundary:'permitted'};
  assert.equal(f.authority.authorize({taskAuthorizationId:child,attemptId:a1.id,leaseToken:a1.leaseToken,logicalActionKey:'r1',operation:op,now:f.now}).admitted,true);
  const longText='x'.repeat(18000);
  const rr1=f.evidence.recordRead({
    attemptId:a1.id,capability:'fixture.read',bindingId:'fixture',bindingVersion:'v1',
    target:'fixture://item/1',argumentDigest:op.argumentDigest,risk:'low',result:longText,
    observedAt:fixedNow-500,browserStatus:'CONTENT_READY',requirementIds:['req:cap:fixture.read'],
  });
  assert.ok(rr1);
  assert.equal(f.port.observe(a1.id,a1.leaseToken,JSON.stringify({answer:'done1',artifacts:{summary:'s1'}}),f.now+1),true);
  assert.equal(f.port.confirmStopped(a1.id,'stopped-1',f.now+2),true);

  const v1=f.store.claimVerification('task',f.now+3,1000);
  f.store.recordVerificationDecision(v1,decision('rejected',[issue('incomplete_output')],'expand'),f.now+4);
  f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'revise_output',requestKey:'ev-rec',issues:[issue('incomplete_output')],reason:'revise'},f.now+5);

  const a2=f.port.claim(task.id,f.now+6,1000).attempt;
  const prior=f.evidence.priorReads(task.id,a2.number);
  assert.equal(prior.length,1);
  assert.equal(prior[0].observedAt,fixedNow-500);
  assert.equal(prior[0].browserStatus,'CONTENT_READY');
  assert.equal(prior[0].contentDigest,sha256(longText));
  assert.equal(prior[0].truncated,false);
  assert.deepEqual(prior[0].requirementIds,['req:cap:fixture.read']);

  assert.equal(f.port.observe(a2.id,a2.leaseToken,JSON.stringify({answer:'done2',artifacts:{summary:'s2'}}),f.now+7),true);
  assert.equal(f.port.confirmStopped(a2.id,'stopped-2',f.now+8),true);

  const ev=f.evidence.task(task.id,a2.id);
  assert.equal(ev.timeZone,'Asia/Shanghai');
  assert.equal(ev.businessDate,'2026-12-31');
  assert.deepEqual(ev.evidenceRequirements.map(r=>r.id),['req:cap:fixture.read','req:out:summary']);
  const histFact=ev.facts.find(x=>x.ref==='read:'+rr1);
  assert.ok(histFact);
  assert.equal(histFact.browserStatus,'CONTENT_READY');
  assert.equal(histFact.contentDigest,sha256(longText));
  assert.equal(histFact.observedAt,fixedNow-500);
  assert.equal(histFact.truncated,true,'sliced from 18000 to 16000');
  assert.deepEqual(histFact.requirementIds,['req:cap:fixture.read']);
  assert.equal(histFact.text.includes('x'.repeat(16000)),true);
  assert.equal(histFact.text.includes('x'.repeat(16001)),false);

  // Auto-computed contentDigest when omitted, plus run() propagates metadata and requirements.
  assert.equal(f.store.recordVerificationDecision(
    f.store.claimVerification('task',f.now+9,1000),
    decision('rejected',[issue('missing_evidence')],'refresh'),
    f.now+10,
  ),true);
  assert.equal(f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a2.id,mode:'collect_evidence',requestKey:'ev-rec-2',issues:[issue('missing_evidence')],reason:'read again'},f.now+11).admitted,true);
  const a3=f.port.claim(task.id,f.now+12,1000).attempt;
  assert.equal(f.authority.authorize({taskAuthorizationId:child,attemptId:a3.id,leaseToken:a3.leaseToken,logicalActionKey:'r2',operation:op,now:f.now+12}).admitted,true);
  const rr2=f.evidence.recordRead({
    attemptId:a3.id,capability:'fixture.read',bindingId:'fixture',bindingVersion:'v1',
    target:'fixture://item/1',argumentDigest:op.argumentDigest,risk:'low',result:'short-ok',at:f.now+12,browserStatus:'PARTIAL_CONTENT',
  });
  assert.ok(rr2);
  assert.equal(f.port.observe(a3.id,a3.leaseToken,JSON.stringify({answer:'done3',artifacts:{summary:'s3'}}),f.now+13),true);
  assert.equal(f.port.confirmStopped(a3.id,'stopped-3',f.now+14),true);
  const curEv=f.evidence.task(task.id,a3.id);
  const curFact=curEv.facts.find(x=>x.ref==='read:'+rr2);
  assert.ok(curFact);
  assert.equal(curFact.contentDigest,sha256('short-ok'));
  assert.equal(curFact.browserStatus,'PARTIAL_CONTENT');
  assert.equal(curFact.observedAt,f.now+12);
  assert.equal(curFact.truncated,false);

  // priorStagedArtifacts returns newest attempt first per key and skips tampered digests / discarded rows.
  f.db.prepare("UPDATE goal_artifacts SET state='discarded' WHERE attempt_id=?").run(a1.id);
  const priorNewest=f.port.priorStagedArtifacts(task.id,a3.number);
  assert.equal(priorNewest.length,1);
  assert.equal(priorNewest[0].attemptId,a2.id);
  assert.equal(priorNewest[0].content,'s2');
  f.db.prepare("UPDATE goal_artifacts SET content='tampered' WHERE attempt_id=?").run(a2.id);
  assert.deepEqual(f.port.priorStagedArtifacts(task.id,a3.number),[]);

  const v3=f.store.claimVerification('task',f.now+15,1000);
  assert.equal(f.port.acceptTask(task.id,a3.id,'verified',f.now+16,v3.token),true);
  const runEv=f.evidence.run(run.id);
  assert.ok(runEv);
  assert.equal(runEv.timeZone,'Asia/Shanghai');
  assert.equal(runEv.businessDate,'2026-12-31');
  assert.deepEqual(runEv.evidenceRequirements.map(r=>r.id),['req:cap:fixture.read','req:out:summary']);
  const runRead=runEv.facts.find(x=>x.ref==='read:'+rr2);
  assert.ok(runRead);
  assert.equal(runRead.browserStatus,'PARTIAL_CONTENT');
  assert.equal(runRead.contentDigest,sha256('short-ok'));
});

test('resolveHumanReview retry_step allows safe retry with zero external effects and strictly blocks when any external effect exists',t=>{
  const f=createFixture(t);
  f.kernel.createGoal(goalSpec({authorizationRef:'root'}));
  f.register(['fixture.write']);
  const run=f.kernel.trigger('g','once',[taskSpec('w1',{capabilities:['fixture.write'],effectRisk:'possible_write',maxAttempts:1})],f.now++);
  const task=f.port.listTasks(run.id)[0];
  const child=f.grant(task,run,['fixture.write']);

  // Attempt 1 stops with 0 writes and enters human_review
  const a1=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(f.port.observe(a1.id,a1.leaseToken,JSON.stringify({answer:'blocked before write'}),f.now++),true);
  assert.equal(f.port.confirmStopped(a1.id,'stopped-1',f.now++),true);
  const v1=f.store.claimVerification('task',f.now++,1000);
  f.store.recordVerificationDecision(v1,decision('rejected',[issue('missing_evidence',{criterionId:'action_receipt'})],'缺少已核实的外部写入回执'),f.now++);
  assert.equal(f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a1.id,mode:'human_review',requestKey:'hr-w1',issues:[issue('missing_evidence',{criterionId:'action_receipt'})],reason:'missing action receipt'},f.now++).admitted,true);
  assert.equal(f.port.taskHasExternalEffects(task.id),false);

  // retry_step succeeds when 0 external effects exist, clears blocked verification, and enforces idempotency
  assert.deepEqual(f.port.resolveHumanReview(task.id,'retry_step','retry-w1-1',f.now++),{admitted:true,reason:'recovery_dispatched'});
  assert.deepEqual(f.port.resolveHumanReview(task.id,'retry_step','retry-w1-1',f.now++),{admitted:false,reason:'duplicate_request'});
  const afterRetry=f.port.listTasks(run.id)[0];
  assert.equal(afterRetry.state,'ready');
  assert.equal(afterRetry.blocker,null);
  assert.equal(afterRetry.recoveryMode,null);
  assert.deepEqual(f.store.verificationStatus(run.id),[]);

  // Attempt 2 is claimed, links to_attempt_id, executes a confirmed external write, then re-enters human_review
  const a2=f.port.claim(task.id,f.now++,1000).attempt;
  assert.equal(a2.number,2);
  const retryRec=f.port.recoveryHistory(task.id).find(r=>r.requestKey==='retry-w1-1');
  assert.equal(retryRec?.toAttemptId,a2.id);
  const writeOp={adapterId:'fixture',capability:'fixture.write',target:'fixture://item/1',argumentDigest:'a'.repeat(64),risk:'medium',effect:'write',verified:true,systemBoundary:'permitted'};
  const auth=f.authority.authorize({taskAuthorizationId:child,attemptId:a2.id,leaseToken:a2.leaseToken,logicalActionKey:'write-1',operation:writeOp,now:f.now++});
  assert.equal(auth.admitted,true);
  assert.equal(f.port.settleEffect(auth.actionId,a2.id,{state:'confirmed',evidenceRef:'written-1'},f.now++),true);
  assert.equal(f.port.observe(a2.id,a2.leaseToken,JSON.stringify({answer:'written'}),f.now++),true);
  assert.equal(f.port.confirmStopped(a2.id,'stopped-2',f.now++),true);
  assert.equal(f.port.requestTaskRecovery({taskId:task.id,expectedAttemptId:a2.id,mode:'human_review',requestKey:'hr-w2',issues:[],reason:'review'},f.now++).admitted,true);
  assert.equal(f.port.taskHasExternalEffects(task.id),true);

  // retry_step MUST refuse once any external effect is recorded
  assert.deepEqual(f.port.resolveHumanReview(task.id,'retry_step','retry-w1-2',f.now++),{admitted:false,reason:'external_effect_already_recorded'});
  assert.equal(f.port.listTasks(run.id)[0].blocker,'human_review');
});
