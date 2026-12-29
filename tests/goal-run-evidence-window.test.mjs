import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {GoalModelCoordinator,selectGoalVerificationFacts} from '../dist/runtime/goal-model-coordinator.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalEvidence} from '../dist/adapters/storage/sqlite-goal-evidence.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';

test('fixed Run verifier window includes every accepted Task summary, each required actual receipt, and a confirmed write despite over 128 candidates',async()=>{
  const capabilities=Array.from({length:32},(_,i)=>'fixture.required.'+i);
  const summaries=Array.from({length:64},(_,i)=>({ref:'accepted:'+i,kind:'task_acceptance',text:'accepted task '+i}));
  const filler=Array.from({length:160},(_,i)=>({ref:'unrelated:'+i,kind:'observation',text:'observation '+i}));
  const needed=capabilities.map((capability,i)=>({ref:'read:'+i,kind:'read_receipt',capability,text:'verified read '+i}));
  const write={ref:'action:confirmed',kind:'action_receipt',text:'confirmed effect receipt',capability:'fixture.write'};
  const facts=[...summaries,...filler,{...needed[0],ref:'observation:spoof',kind:'observation'},...needed,write];
  const evidence={criteria:['verified goal'],facts,requiredCapabilities:capabilities,requiresWrite:true};
  const selected=selectGoalVerificationFacts(evidence),refs=new Set(selected.map(f=>f.ref));
  assert.equal(selected.length,128);assert.ok(summaries.every(f=>refs.has(f.ref)));assert.ok(needed.every(f=>refs.has(f.ref)));assert.ok(refs.has(write.ref));
  assert.deepEqual(selectGoalVerificationFacts(evidence),selected);
  let promptCalls=0;
  const coordinator=new GoalModelCoordinator({evidence:()=>evidence,candidates:()=>[],model:()=>({
    prompt:async prompt=>{
      promptCalls++;
      const body=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
      assert.equal(body.facts.length,128);
      assert.ok(summaries.every(f=>body.facts.some(x=>x.ref===f.ref)));
      return {stopReason:'stop',toolCalls:0,text:JSON.stringify({criteria:[{index:0,passed:true,refs:[...needed.map(f=>f.ref),write.ref],reason:'actual independent required receipts'}]})};
    },stop:async()=>({confirmed:true,evidence:'fixture stopped'})})});
  const run={id:'fixture-run',goalId:'fixture-goal',goalRevision:1,triggerKey:'once',definition:{}};
  assert.ok(await coordinator.verify({claim:{subject:'run'},run,signal:new AbortController().signal}));
  assert.equal(promptCalls,1);
});

test('real Run evidence interleaves details across accepted Workers rather than letting the first Worker flood the window',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port),evidence=new SqliteGoalEvidence(db,x=>x,()=>200);
  const regular='fixture.read',rare='fixture.late',caps=[regular,rare],target='fixture://account/one';
  kernel.createGoal({id:'g',kind:'once',title:'Many Workers',objective:'read verified records',acceptance:['verified'],constraints:[],requiredCapabilities:caps,authorizationRef:'root',triggerSpec:null});
  const rules=caps.map((capability,i)=>({id:'rule'+i,capability,target,maxRisk:'low',mode:'automatic'}));
  assert.equal(authority.installOwnerAuthorization({id:'root',revision:1,goalId:'g',goalRevision:1,validFrom:0,validUntil:1000,revokedAt:null,rules}),true);
  const skill={id:'read',version:'1',enabled:true,provides:caps,requiresMcp:[]};
  assert.equal(kernel.registerWorker({id:'w',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:skill.id,version:skill.version}],mcp:[]}},{skills:[skill],mcp:[]},0),true);
  const tasks=Array.from({length:7},(_,i)=>({key:'t'+i,objective:'read '+i,acceptance:['verified'],capabilities:[i===6?rare:regular],dependsOn:[],effectRisk:'read_only',maxAttempts:1}));
  const run=kernel.trigger('g','once',tasks,1);
  let now=2,lateReceipt;
  for(const [i,task] of port.listTasks(run.id).entries()){
    const capability=i===6?rare:regular,child='child:'+i;
    assert.equal(authority.restrictToTask({id:child,rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:run.id,taskId:task.id,ruleIds:[i===6?'rule1':'rule0'],maxRisk:'low',validUntil:1000,revokedAt:null},now),true);
    const a=port.claim(task.id,now++,100).attempt;
    const op={adapterId:'fixture-adapter',capability,target,argumentDigest:'a'.repeat(64),risk:'low',effect:'read',verified:true,systemBoundary:'permitted'};
    for(let n=0;n<(i===6?1:24);n++){
      assert.equal(authority.authorize({taskAuthorizationId:child,attemptId:a.id,leaseToken:a.leaseToken,logicalActionKey:'read:'+n,operation:op,now}).admitted,true);
      const ref=evidence.recordRead({attemptId:a.id,capability,bindingId:op.adapterId,bindingVersion:'1',target,argumentDigest:op.argumentDigest,risk:op.risk,result:'Worker '+i+' detail '+n,at:now});
      assert.ok(ref);
      if(i===6)lateReceipt='read:'+ref;
    }
    assert.equal(port.observe(a.id,a.leaseToken,'worker '+i+' done',now++),true);
    assert.equal(port.confirmStopped(a.id,'verified physical stop',now++),true);
    assert.equal(port.acceptTask(task.id,a.id,'verified accepted worker '+i,now++),true);
  }
  assert.equal(port.getRun(run.id).state,'verifying');
  const all=evidence.run(run.id);
  assert.ok(all.facts.length>128);
  const selected=selectGoalVerificationFacts(all);
  assert.equal(selected.length,128);
  assert.ok(selected.some(f=>f.ref===lateReceipt));
  assert.equal(selected.filter(f=>f.kind==='task_acceptance').length,7);
  // Round-robin gives each worker's first actual detail an opportunity before old details.
  for(let i=0;i<7;i++)assert.ok(selected.some(f=>f.kind==='read_receipt'&&f.text.startsWith('Worker '+i+' detail ')));
});
