import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalEvidence} from '../dist/adapters/storage/sqlite-goal-evidence.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {GoalModelCoordinator} from '../dist/runtime/goal-model-coordinator.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';

test('persisted first-attempt read and confirmed write survive approval/restart and independently verify alongside the approved second write',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kith-cross-attempt-evidence-')),path=join(dir,'fixture.db');
  let db,port,kernel,authority,evidence,now=1;
  const reopen=()=>{
    db?.close();
    db=new DatabaseSync(path);port=new SqliteGoalKernel(db,reduceGoalTask);
    kernel=new GoalKernel(port);authority=new GoalAuthorityService(port);evidence=new SqliteGoalEvidence(db,x=>x,()=>now);
  };
  reopen();t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const read='fixture.read',firstWrite='fixture.write.first',secondWrite='fixture.write.second',capabilities=[read,firstWrite,secondWrite];
  const target='fixture://account/one',otherTarget='fixture://account/two';
  kernel.createGoal({id:'g',kind:'once',title:'fixture',objective:'read then two writes',acceptance:['verified'],constraints:[],authorizationRef:'root',triggerSpec:null});
  const root={id:'root',revision:1,goalId:'g',goalRevision:1,validFrom:0,validUntil:1000,revokedAt:null,rules:[
    {id:'read',capability:read,target,maxRisk:'low',mode:'automatic'},
    {id:'other-read',capability:read,target:otherTarget,maxRisk:'low',mode:'automatic'},
    {id:'first',capability:firstWrite,target,maxRisk:'high',mode:'automatic'},
    {id:'second',capability:secondWrite,target,maxRisk:'high',mode:'approve'}]};
  assert.equal(authority.installOwnerAuthorization(root),true);
  const skill={id:'fixture',version:'v1',enabled:true,provides:capabilities,requiresMcp:[]};
  assert.equal(kernel.registerWorker({id:'w',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:2,readOnly:false,bindings:{skills:[{id:skill.id,version:skill.version}],mcp:[]}},{skills:[skill],mcp:[]},0),true);
  const spec=(key,caps,effectRisk)=>({key,objective:key,acceptance:['verified'],capabilities:caps,dependsOn:[],effectRisk,maxAttempts:2});
  const run=kernel.trigger('g','once',[spec('combined',capabilities,'possible_write'),spec('other',[read],'read_only')],1),[task,other]=port.listTasks(run.id);
  const grant=(id,taskId,ruleIds)=>authority.restrictToTask({id,rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:run.id,taskId,ruleIds,maxRisk:'high',validUntil:900,revokedAt:null},2);
  assert.equal(grant('child',task.id,['read','other-read','first','second']),true);
  assert.equal(grant('other-child',other.id,['read','other-read']),true);
  const op=(capability,effect,key,targetId=target)=>({adapterId:'fixture-adapter',capability,target:targetId,argumentDigest:key.repeat(64),risk:effect==='read'?'low':'high',effect,verified:true,systemBoundary:'permitted',reviewPreview:'synthetic fixture'});
  const readOp=op(read,'read','a'),firstOp=op(firstWrite,'write','b'),secondOp=op(secondWrite,'write','c');
  const request=(a,operation,key,n,child='child')=>({taskAuthorizationId:child,attemptId:a.id,leaseToken:a.leaseToken,logicalActionKey:key,operation,now:n});
  const receipt=(a,operation,result,n)=>evidence.recordRead({attemptId:a.id,capability:operation.capability,bindingId:operation.adapterId,bindingVersion:'v1',target:operation.target,argumentDigest:operation.argumentDigest,risk:operation.risk,result,at:n});
  const a=port.claim(task.id,3,100).attempt;
  assert.equal(authority.authorize(request(a,readOp,'read',4)).admitted,true);
  const readId=receipt(a,readOp,'first observed value',4);
  const otherPriorOp=op(read,'read','d',otherTarget);
  assert.equal(authority.authorize(request(a,otherPriorOp,'other-target',4)).admitted,true);
  const restrictedId=receipt(a,otherPriorOp,'different target prior value',4);
  const first=authority.authorize(request(a,firstOp,'first',5));
  assert.equal(first.admitted,true);assert.equal(port.settleEffect(first.actionId,a.id,{state:'confirmed',evidenceRef:'real synthetic first receipt'},6),true);
  const pending=authority.authorize(request(a,secondOp,'second',7));
  assert.equal(pending.reason,'approval_pending');
  assert.equal(port.suspendApproval(a.id,a.leaseToken,pending.approvalId,'second only',evidence.completedRefs(a.id),'verified stop',8),true);
  const outside=port.claim(other.id,9,100).attempt;
  assert.equal(authority.authorize(request(outside,readOp,'read',10,'other-child')).admitted,true);
  const outsideId=receipt(outside,readOp,'unrelated task private value',10);
  assert.ok(outsideId);
  assert.equal(port.observe(outside.id,outside.leaseToken,'other',11),true);assert.equal(port.confirmStopped(outside.id,'verified stop',12),true);
  reopen();now=13;
  const approval=port.approval(pending.approvalId);
  assert.equal(approval.state,'pending');assert.equal(port.resolveApproval(approval.id,approval.operationKey,true,13),true);
  assert.equal(port.reconcileApprovals(14),1);
  const b=port.claim(task.id,15,100).attempt;
  assert.equal(b.number,2);assert.notEqual(b.id,a.id);
  assert.equal(authority.authorize(request(b,firstOp,'first',16)).reason,'effect_already_confirmed');
  const second=authority.authorize(request(b,secondOp,'second',16));
  assert.equal(second.admitted,true);assert.equal(port.settleEffect(second.actionId,b.id,{state:'confirmed',evidenceRef:'real synthetic second receipt'},17),true);
  assert.equal(port.observe(b.id,b.leaseToken,'all done',18),true);assert.equal(port.confirmStopped(b.id,'verified stop',19),true);
  now=20;
  const facts=evidence.task(task.id,b.id).facts;
  assert.ok(facts.some(f=>f.ref==='read:'+readId&&/Historical verified read.*observed at 4/.test(f.text)));
  assert.ok(facts.some(f=>f.ref==='action:'+first.actionId&&/Historical independently confirmed action/.test(f.text)));
  assert.ok(facts.some(f=>f.ref==='action:'+second.actionId&&f.text==='real synthetic second receipt'));
  assert.ok(!facts.some(f=>f.ref==='read:'+outsideId));
  assert.doesNotMatch(JSON.stringify(facts),/unrelated task private value/);
  const coordinator=new GoalModelCoordinator({model:()=>({pin:{},prompt:async prompt=>{
    const p=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
    assert.ok(capabilities.every(c=>p.facts.some(f=>f.capability===c)));
    return {stopReason:'stop',toolCalls:0,text:JSON.stringify({criteria:[{index:0,passed:true,refs:p.facts.filter(f=>['read_receipt','action_receipt'].includes(f.kind)).map(f=>f.ref),reason:'read and both distinct receipts'}]})};
  },stop:async()=>({confirmed:true,evidence:'stopped'})}),candidates:()=>[],evidence:()=>evidence.task(task.id,b.id)});
  const accepted=await coordinator.verify({claim:{subject:'task',id:task.id,attemptId:b.id},run:port.getRun(run.id),task:port.listTasks(run.id)[0],attempt:b,signal:new AbortController().signal});
  assert.ok(accepted);
  // Narrow authorization after the fact: only the allowed previous target remains visible.
  assert.equal(authority.installOwnerAuthorization({...root,revision:2,rules:root.rules.filter(r=>r.id!=='other-read')}),true);
  const narrowed=evidence.task(task.id,b.id).facts;
  assert.ok(narrowed.some(f=>f.ref==='read:'+readId));assert.ok(!narrowed.some(f=>f.ref==='read:'+restrictedId));
  assert.equal(authority.installOwnerAuthorization({...root,revision:3,revokedAt:21}),true);
  now=22;
  const revoked=evidence.task(task.id,b.id).facts;
  assert.ok(!revoked.some(f=>f.kind==='read_receipt'));
  assert.ok(revoked.some(f=>f.ref==='action:'+first.actionId));
  assert.ok(revoked.some(f=>f.ref==='action:'+second.actionId));
});

test('host execution_attestation reports exact zero tool counts without satisfying external receipts, and verifyDetailed persists rejection reason',async t=>{
  const {SqliteGoalScheduling}=await import('../dist/adapters/storage/sqlite-goal-scheduling.js');
  const {GoalRuntimeScheduler}=await import('../dist/runtime/goal-runtime-scheduler.js');
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),store=new SqliteGoalScheduling(db),evidence=new SqliteGoalEvidence(db,x=>x,()=>10);
  t.after(()=>db.close());
  const skill={id:'goal-compute',version:'v1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  kernel.registerWorker({id:'goal-compute',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:skill.id,version:skill.version}],mcp:[]}},{skills:[skill],mcp:[]},0);
  kernel.createGoal({id:'g-compute',kind:'once',title:'compute',objective:'summarize facts',acceptance:['four rows','no external access'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null});
  const run=kernel.trigger('g-compute','initial',[{key:'t1',objective:'summarize',acceptance:['four rows','no external access'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],1);
  const task=port.listTasks(run.id)[0],attempt=port.claim(task.id,2,100).attempt;
  assert.equal(port.observe(attempt.id,attempt.leaseToken,'4 rows summarized',3),true);
  assert.equal(port.confirmStopped(attempt.id,'native_acp_and_managed_calls_stopped',4),true);

  const ev=evidence.task(task.id,attempt.id);
  const att=ev.facts.find(f=>f.ref==='host-execution:'+attempt.id);
  assert.ok(att);
  assert.equal(att.kind,'execution_attestation');
  const parsed=JSON.parse(att.text);
  assert.equal(parsed.hostReadReceipts,0);
  assert.equal(parsed.hostActionAttempts,0);
  assert.equal(parsed.isolatedContainer,false);
  assert.equal(parsed.stopEvidence,'native_acp_and_managed_calls_stopped');

  // External requiredCapabilities / requiresWrite must NOT be satisfied by execution_attestation alone
  const strictCoordinator=new GoalModelCoordinator({
    model:()=>{throw Error('should not call model without required receipts');},
    candidates:()=>[],
    evidence:()=>({criteria:['done'],facts:[att],requiredCapabilities:['browser.read'],requiresWrite:false}),
  });
  const missingCap=await strictCoordinator.verifyDetailed({claim:{subject:'task',id:task.id,attemptId:attempt.id},run:port.getRun(run.id),task,attempt,signal:new AbortController().signal});
  assert.equal(missingCap.evidence,null);

  // verifyDetailed preserves exact per-criterion rejection reasons and scheduler persists them
  const rejectCoordinator=new GoalModelCoordinator({
    model:()=>({
      pin:{},
      prompt:async()=>({stopReason:'stop',toolCalls:0,text:JSON.stringify({criteria:[
        {index:0,passed:true,refs:['observation:'+attempt.id],reason:'table ok'},
        {index:1,passed:false,refs:[att.ref],reason:'missing isolation proof'},
      ]})}),
      stop:async()=>({confirmed:true,evidence:'stopped'}),
    }),
    candidates:()=>[],
    evidence:()=>evidence.task(task.id,attempt.id),
  });
  const detailed=await rejectCoordinator.verifyDetailed({claim:{subject:'task',id:task.id,attemptId:attempt.id},run:port.getRun(run.id),task,attempt,signal:new AbortController().signal});
  assert.equal(detailed.evidence,null);
  assert.equal(detailed.reason,'acceptance_not_verified: [#1] missing isolation proof');

  const scheduler=new GoalRuntimeScheduler({
    port,store,plan:async()=>null,execute:async()=>{},verify:i=>rejectCoordinator.verifyDetailed(i),now:()=>20,
  });
  await scheduler.tick();
  await scheduler.dispose();
  const status=store.verificationStatus(run.id);
  assert.equal(status.length,1);
  assert.equal(status[0].subject,'task');
  assert.equal(status[0].id,task.id);
  assert.equal(status[0].state,'blocked');
  assert.equal(status[0].reason,'acceptance_not_verified: [#1] missing isolation proof');
  assert.equal(status[0].attemptId,attempt.id);
  assert.equal(status[0].verdict,'rejected');
  assert.equal(status[0].decision.verdict,'rejected');
  assert.equal(status[0].decision.issues[0].code,'quality_insufficient');
});

test('task evidence includes host-verified action metadata and declared accepted upstream inputs',async t=>{
  const {SqliteGoalScheduling}=await import('../dist/adapters/storage/sqlite-goal-scheduling.js');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port),evidence=new SqliteGoalEvidence(db,s=>s,()=>50);
  const def={id:'g-act',kind:'once',title:'Write with upstream',objective:'draft and save',acceptance:['saved'],constraints:[],authorizationRef:'root-act',requiredCapabilities:['goal.compute','svc.write'],triggerSpec:null};
  kernel.createGoal(def);
  assert.ok(authority.installOwnerAuthorization({id:'root-act',goalId:'g-act',goalRevision:1,revision:1,validFrom:0,validUntil:1000,revokedAt:null,rules:[{id:'rw',capability:'svc.write',target:'svc:acct-1',maxRisk:'medium',mode:'automatic'}]}));
  const skillC={id:'sc',version:'v1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  const mcpW={id:'mw',version:'v1',health:'available',tools:[{name:'write',provides:['svc.write']}]};
  kernel.registerWorker({id:'wc',revision:'r1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:'sc',version:'v1'}],mcp:[]}},{skills:[skillC],mcp:[]},1);
  kernel.registerWorker({id:'ww',revision:'r1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:false,bindings:{skills:[],mcp:[{id:'mw',version:'v1'}]}},{skills:[],mcp:[mcpW]},1);
  port.enqueue('g-act','k1','manual',1);
  const run=port.startRun('g-act','k1',[
    {key:'draft',objective:'write draft',acceptance:['draft ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1,outputs:['pkg']},
    {key:'save',objective:'save draft',acceptance:['saved matches pkg'],capabilities:['svc.write'],dependsOn:['draft'],inputs:[{taskKey:'draft',artifactKey:'pkg'}],effectRisk:'possible_write',maxAttempts:1,outputs:['receipt']},
  ],2);
  const [draftTask,saveTask]=port.listTasks(run.id);
  const c1=port.claim(draftTask.id,3,30000);
  assert.ok(port.observe(c1.attempt.id,c1.attempt.leaseToken,JSON.stringify({answer:'drafted',artifacts:{pkg:'{"title":"Hello Kith"}'}}),4));
  assert.ok(port.confirmStopped(c1.attempt.id,'stopped',5));
  const store=new SqliteGoalScheduling(db);
  const v1=store.claimVerification('task',6,30000);
  assert.ok(port.acceptTask(draftTask.id,c1.attempt.id,'accepted draft',7,v1.token));

  const c2=port.claim(saveTask.id,8,30000);
  assert.ok(authority.restrictToTask({id:'g-save',rootId:'root-act',rootRevision:1,goalId:'g-act',goalRevision:1,runId:run.id,taskId:saveTask.id,ruleIds:['rw'],maxRisk:'medium',validUntil:1000,revokedAt:null},8));
  const op={adapterId:'mw',capability:'svc.write',target:'svc:acct-1',argumentDigest:'a'.repeat(64),risk:'medium',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:'Save Hello Kith'};
  const auth=authority.authorize({taskAuthorizationId:'g-save',attemptId:c2.attempt.id,leaseToken:c2.attempt.leaseToken,logicalActionKey:'save-1',operation:op,now:9});
  assert.equal(auth.admitted,true);
  assert.ok(port.settleEffect(auth.actionId,c2.attempt.id,{state:'confirmed',evidenceRef:'remote:42'},10));
  assert.ok(port.observe(c2.attempt.id,c2.attempt.leaseToken,JSON.stringify({answer:'saved',artifacts:{receipt:'id=42'}}),11));
  assert.ok(port.confirmStopped(c2.attempt.id,'stopped',12));

  const ev=evidence.task(saveTask.id,c2.attempt.id);
  const actionFact=ev.facts.find(f=>f.kind==='action_receipt');
  assert.ok(actionFact);
  assert.equal(actionFact.capability,'svc.write');
  assert.equal(actionFact.target,'svc:acct-1');
  assert.equal(actionFact.actionPreview,'Save Hello Kith');
  assert.equal(actionFact.effectState,'confirmed');
  assert.equal(actionFact.observedAt,10);
  assert.equal(actionFact.observedAtIso,new Date(10).toISOString());
  assert.equal(actionFact.text,'remote:42');
  const attestationFact=ev.facts.find(f=>f.kind==='execution_attestation');
  assert.ok(attestationFact);
  const attJson=JSON.parse(attestationFact.text);
  assert.equal(attJson.startedAt,8);
  assert.equal(attJson.startedAtIso,new Date(8).toISOString());
  assert.equal(attJson.verifiedAt,50);
  // Pre-migration legacy rows with NULL settled_at still expose truthful current-attempt host timestamp.
  db.prepare('UPDATE goal_action_intents SET settled_at=NULL WHERE id=?').run(auth.actionId);
  db.prepare('UPDATE goal_action_attempts SET settled_at=NULL WHERE action_id=?').run(auth.actionId);
  const legacyActionFact=evidence.task(saveTask.id,c2.attempt.id).facts.find(f=>f.kind==='action_receipt');
  assert.equal(legacyActionFact.observedAt,8);
  assert.equal(legacyActionFact.observedAtIso,new Date(8).toISOString());
  const upstreamFact=ev.facts.find(f=>f.ref==='input:draft:pkg');
  assert.ok(upstreamFact);
  assert.match(upstreamFact.text,/Hello Kith/);
});
