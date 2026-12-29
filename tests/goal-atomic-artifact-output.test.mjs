// Real SQLite, a temporary file reopened after the Attempt stops, and an inert synthetic write receipt.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {SqliteGoalEvidence} from '../dist/adapters/storage/sqlite-goal-evidence.js';
import {SqliteGoalScheduling} from '../dist/adapters/storage/sqlite-goal-scheduling.js';
import {GoalRuntimeScheduler} from '../dist/runtime/goal-runtime-scheduler.js';
for(const failure of ['lease','insert_failure','observe_failure','legacy_partial','legacy_full','valid','changed_member','legacy_accepted_task','legacy_finished_run'])test('confirmed action + '+failure+': whole observed artifact bundle or no promotion',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'goal-artifact-')),path=join(dir,'candidate.db');
 let db=new DatabaseSync(path),port=new SqliteGoalKernel(db,reduceGoalTask);
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 const kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);
 kernel.createGoal({id:'g',kind:'once',title:'fixture',objective:'fixture',acceptance:['verified'],constraints:[],authorizationRef:'root',triggerSpec:null});
 kernel.registerWorker({id:'worker',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:2,readOnly:false,bindings:{skills:[{id:'test-skill',version:'v1'}],mcp:[]}},{skills:[{id:'test-skill',version:'v1',enabled:true,provides:['fixture.write'],requiresMcp:[]}],mcp:[]},0);
 const r=kernel.trigger('g','once',[{key:'write',objective:'derive outputs after synthetic write',acceptance:['proof'],capabilities:['fixture.write'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2,outputs:['a','b']}],1),task=port.listTasks(r.id)[0];
 assert.ok(authority.installOwnerAuthorization({id:'root',revision:1,goalId:'g',goalRevision:1,validFrom:0,validUntil:1000,revokedAt:null,rules:[{id:'write',capability:'fixture.write',target:'fixture://account/one',maxRisk:'high',mode:'approve'}]}));
 assert.ok(authority.restrictToTask({id:'child',rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:r.id,taskId:task.id,ruleIds:['write'],maxRisk:'high',validUntil:900,revokedAt:null},2));
 const op={adapterId:'fixture',capability:'fixture.write',target:'fixture://account/one',argumentDigest:'a'.repeat(64),risk:'high',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:'synthetic write'};
 const req=(a,now)=>({taskAuthorizationId:'child',attemptId:a.id,leaseToken:a.leaseToken,logicalActionKey:'one-write',operation:op,now});
 const a=port.claim(task.id,3,100).attempt;
 const pending=authority.authorize(req(a,4));assert.ok(port.suspendApproval(a.id,a.leaseToken,pending.approvalId,'remaining',[],'physical stop',5));
 assert.ok(port.resolveApproval(pending.approvalId,port.approval(pending.approvalId).operationKey,true,6));assert.equal(port.reconcileApprovals(7),1);
 const b=port.claim(task.id,8,5).attempt, admitted=authority.authorize(req(b,9));assert.ok(admitted.admitted);
 assert.ok(port.settleEffect(admitted.actionId,b.id,{state:'confirmed',evidenceRef:'synthetic independent receipt'},10));
 const value={a:'first valid output',b:'second valid output'},text=JSON.stringify({answer:'ok',artifacts:value});
 const rows=()=>db.prepare('SELECT artifact_key,state FROM goal_artifacts ORDER BY artifact_key').all();
 const legacy=failure.startsWith('legacy'),happy=failure==='valid',committed=happy||failure==='changed_member';
 if(failure==='insert_failure')db.exec("CREATE TRIGGER trip BEFORE INSERT ON goal_artifacts WHEN NEW.artifact_key='b' BEGIN SELECT RAISE(IGNORE); END");
 if(failure==='observe_failure')db.exec("CREATE TRIGGER trip BEFORE UPDATE OF observation ON goal_attempts BEGIN SELECT RAISE(IGNORE); END");
 if(legacy){for(const k of (failure==='legacy_partial'?['a']:['a','b']))db.prepare("INSERT INTO goal_artifacts VALUES(?,?,?,?,?,?,'staged')").run('legacy-'+k,task.id,b.id,k,value[k],createHash('sha256').update(value[k]).digest('hex'));}
 if(committed){assert.equal(port.observe(b.id,b.leaseToken,text,11),true);assert.equal(rows().length,2);}
 else if(legacy||failure==='lease')assert.equal(port.observe(b.id,b.leaseToken,text,13),false);
 else assert.throws(()=>port.observe(b.id,b.leaseToken,text,11),/transaction incomplete/);
 if(!legacy&&!committed)assert.equal(rows().length,0,'no partial staging survives a failed SQL transaction');
 if(!committed)assert.ok(port.interrupt(b.id,b.leaseToken,14));
 assert.ok(port.confirmStopped(b.id,'synthetic transport physically stopped',15));
 if(failure==='legacy_accepted_task'||failure==='legacy_finished_run'){
   // Exact result shape produced by the old accepted task path, persisted before upgrading.
   db.prepare("UPDATE goal_artifacts SET state='accepted' WHERE attempt_id=?").run(b.id);
   db.prepare("UPDATE goal_tasks SET state='succeeded',accepted_evidence='old verifier' WHERE id=?").run(task.id);
   db.prepare("UPDATE goal_runs SET state=?,accepted_evidence=? WHERE id=?").run(failure==='legacy_finished_run'?'succeeded':'verifying',failure==='legacy_finished_run'?'old_run':null,r.id);
 }
 db.close();db=new DatabaseSync(path);port=new SqliteGoalKernel(db,reduceGoalTask);
 const evidence=new SqliteGoalEvidence(db,s=>s,()=>15);
 if(failure==='changed_member')db.prepare("UPDATE goal_artifacts SET content='mismatch' WHERE attempt_id=? AND artifact_key='b'").run(b.id);
 const after=evidence.task(task.id,b.id).facts;
 assert.equal(after.some(x=>x.kind==='action_receipt'),true,'write receipt remains separate after interruption');
 assert.equal(after.filter(x=>x.kind==='artifact').length,happy?2:0,'not even one stray member is offered to the verifier');
 assert.equal(port.hasCommittedOutputs(task.id,b.id),happy);
 if(failure==='legacy_accepted_task'||failure==='legacy_finished_run'){
   assert.equal(evidence.run(r.id),null);assert.equal(port.hasCommittedRunOutputs(r.id),false);
   assert.equal(port.acceptRun(r.id,'old task summary cannot reauthorize',16),false);
   if(failure==='legacy_accepted_task'){
     const store=new SqliteGoalScheduling(db),scheduler=new GoalRuntimeScheduler({port,store,now:()=>18,verify:async()=>assert.fail('invalid history reached model'),execute:async()=>assert.fail('replayed'),plan:async()=>assert.fail()});
     await scheduler.tick();await new Promise(r=>setImmediate(r));await scheduler.dispose();
     assert.equal(store.verificationStatus(r.id)[0].reason,'declared_output_uncommitted');
     assert.equal(port.getRun(r.id).state,'verifying');
   }else{assert.equal(port.getRun(r.id).state,'succeeded');assert.equal(port.getRun(r.id).acceptedEvidence,'old_run');}
   assert.equal(port.listTasks(r.id)[0].state,'succeeded','do not rewrite historical state');
   return;
 }
 assert.equal(port.acceptTask(task.id,b.id,'receipt + validated artifacts',16),happy);
 assert.equal(port.listTasks(r.id)[0].state,happy?'succeeded':'verifying');
 assert.equal(rows().filter(x=>x.state==='accepted').length,happy?2:0);
 assert.equal(port.claim(task.id,17,100),null,'already-confirmed write must never be replayed');
 if(!happy){
   const store=new SqliteGoalScheduling(db);let verifierCalls=0;
   const scheduler=new GoalRuntimeScheduler({port,store,execute:()=>assert.fail('write repeated'),plan:()=>assert.fail(),verify:async()=>{verifierCalls++;return 'wrong';},now:()=>18});
   await scheduler.tick();await new Promise(r=>setImmediate(r));
   assert.equal(verifierCalls,0);assert.equal(store.verificationStatus(r.id)[0].reason,'declared_output_uncommitted');
   await scheduler.dispose();
 }
});
