import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalModelSlots} from '../dist/adapters/storage/sqlite-goal-model-slots.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
const pin={connectionId:'p',name:'p',version:1,model:'p',source:'worker'};
function setup(t,budget){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),slots=new SqliteGoalModelSlots(db);
  kernel.createGoal({id:'g',kind:'once',title:'g',objective:'g',acceptance:['proof'],constraints:[],authorizationRef:null,triggerSpec:null,budget});
  kernel.registerWorker({id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,modelPin:pin,
    bindings:{skills:[{id:'s',version:'1'}],mcp:[]}},{skills:[{id:'s',version:'1',enabled:true,provides:['compute'],requiresMcp:[]}],mcp:[]},0);
  assert.equal(port.syncModelCapacity(1,[{connectionId:'p',connectionVersion:1,capacity:1}]),true);
  const run=kernel.trigger('g','once',[{key:'task',objective:'goal',acceptance:['proof'],capabilities:['compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:3}],1);
  return {db,port,slots,task:port.listTasks(run.id)[0],run,scope:{goalId:'g',revision:1,key:'once',policy:budget}};
}
test('Main/planning/verifier and Worker use the same persisted connection slot, release only after stop',t=>{
  const {port,slots,task}=setup(t);
  const main=slots.reserve(pin,'main',2);
  assert.ok(main);assert.equal(port.claim(task.id,2,100),null);assert.equal(slots.reserve(pin,'planner',2),null);
  assert.equal(slots.release(main),true);
  const claim=port.claim(task.id,3,100);
  assert.ok(claim);assert.equal(slots.reserve(pin,'verifier',3),null);
  port.interrupt(claim.attempt.id,claim.attempt.leaseToken,4);
  assert.equal(slots.reserve(pin,'main',4),null);assert.equal(port.confirmStopped(claim.attempt.id,'actual stop',5),true);
  assert.ok(slots.reserve(pin,'verifier',6));
});
test('unknown usage consumes reservation; exhausted task waits without fake failure/attempt; versioned extension resumes; measured usage settles',t=>{
  const policy={maxModelSteps:8,maxGeneratedTokens:32768,maxWallMs:10000};
  const {port,task,scope}=setup(t,policy);
  const a=port.claim(task.id,2,100).attempt;
  port.interrupt(a.id,a.leaseToken,3);port.confirmStopped(a.id,'actual stop',4);
  assert.equal(port.claim(task.id,5,100),null);
  const blocked=port.listTasks(task.runId)[0];
  assert.equal(blocked.blocker,'budget');assert.equal(blocked.attemptCount,1);assert.equal(blocked.failedAttempts,1);
  assert.equal(port.budgets.usage(scope).unknownUsage,1);
  assert.equal(port.extendBudget(scope,0,{...policy,maxModelSteps:16,maxGeneratedTokens:65536},6),false);
  assert.equal(port.extendBudget(scope,1,{...policy,maxModelSteps:16,maxGeneratedTokens:65536},6),true);
  assert.equal(port.listTasks(task.runId)[0].state,'ready');
  const b=port.claim(task.id,7,100).attempt;
  assert.equal(port.budgets.settle(b.id,{text:'done',stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:20,outputTokens:4,durationMs:10}),true);
  assert.equal(port.budgets.settle(b.id,{modelSteps:0,outputTokens:0,inputTokens:0}),false);
  assert.equal(port.budgets.usage(scope).chargedSteps,9);assert.equal(port.budgets.usage(scope).chargedGeneratedTokens,32772);
  assert.equal(port.budgets.usage(scope).knownInputTokens,20);
});
test('planner and verifier reservations share occurrence budget including wall deadline and unknown consumption',t=>{
  const policy={maxModelSteps:3,maxGeneratedTokens:30000,maxWallMs:1000};
  const {port,scope}=setup(t,policy);
  assert.equal(port.budgets.reserve(scope,'plan','planner',1,8192,10),true);
  assert.equal(port.budgets.reserve(scope,'verify','verifier',1,8192,999),true);
  assert.equal(port.budgets.reserve(scope,'too-late','verifier',1,8192,1010),false);
  assert.equal(port.budgets.usage(scope).chargedGeneratedTokens,16384);
});
