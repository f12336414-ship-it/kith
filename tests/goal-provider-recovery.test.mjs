import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalScheduling} from '../dist/adapters/storage/sqlite-goal-scheduling.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalRuntimeScheduler} from '../dist/runtime/goal-runtime-scheduler.js';
import {GoalModelCoordinator} from '../dist/runtime/goal-model-coordinator.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {NativeProviderUnavailableError,nativeProviderBlocker} from '../dist/contracts/goal-provider-health.js';
import {GoalNativeAcpProvider} from '../dist/adapters/engines/acp/goal-native-acp-provider.js';

const pin={connectionId:'fixture',version:1,name:'fixture',model:'test',source:'worker'};
const definition={id:'g',kind:'once',title:'fixture',objective:'compute',acceptance:['verified'],constraints:[],authorizationRef:null,triggerSpec:null};
const tasks=[{key:'one',objective:'compute',acceptance:['verified'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}];
const unavailable=()=>new NativeProviderUnavailableError('inner_namespace_unavailable');
test('native ACP end_turn becomes canonical successful completion; other terminal reasons are preserved',async()=>{
  for(const finish of ['end_turn','cancelled']){
    const enc=new TextEncoder(),dec=new TextDecoder(),mode='permission-profile:kith_native';
    let out,buffer='',stopped=false,prompts=0;
    const readable=new ReadableStream({start(c){out=c;}});
    const send=o=>out.enqueue(enc.encode(JSON.stringify(o)+'\n'));
    const writable=new WritableStream({write(bytes){
      buffer+=dec.decode(bytes,{stream:true});
      for(let end;(end=buffer.indexOf('\n'))!==-1;){
        const m=JSON.parse(buffer.slice(0,end));
        buffer=buffer.slice(end+1);
        if(m.id===undefined)continue;
        let result;
        if(m.method==='initialize')result={protocolVersion:1,agentCapabilities:{}};
        else if(m.method==='session/new')result={sessionId:'s',configOptions:[{id:'mode',name:'Mode',category:'mode',type:'select',currentValue:mode,options:[{value:mode,name:mode}]},{id:'model',name:'Model',category:'model',type:'select',currentValue:pin.model,options:[{value:pin.model,name:pin.model}]}]};
        else if(m.method==='session/prompt'){
          prompts++;
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"kind":"reply","text":"fixture"}'}}}});
          result={stopReason:finish};
        }else throw Error('Unexpected synthetic ACP method');
        send({jsonrpc:'2.0',id:m.id,result});
      }
    }});
    const provider=new GoalNativeAcpProvider(pin,'test',services=>({open:async()=>({readable,writable,exited:new Promise(()=>{}),requiredMode:mode,cwd:'/work',mcpServers:[],authMethod:'',diagnostic:()=>'',stop:async()=>{if(!stopped){stopped=true;try{out.close();}catch{}}}})}),()=>true);
    const result=await provider.prompt('fixture',[],{steps:1,outputTokens:100,toolCalls:0},new AbortController().signal);
    assert.equal(prompts,1);
    assert.equal(result.stopReason,finish==='end_turn'?'stop':finish);
    assert.equal((await provider.stop()).confirmed,true);
  }
});

test('fixed pre-prompt failure passes a trusted type; matching external exception text cannot become provider health proof',async()=>{
  assert.equal(nativeProviderBlocker(unavailable()),'inner_namespace_unavailable');
  assert.equal(nativeProviderBlocker(Error(unavailable().message)),null);
  const coordinator=new GoalModelCoordinator({model:()=>({pin,prompt:async()=>{throw unavailable();},stop:async()=>({confirmed:false,evidence:'unverified stop retained by host'})}),
    candidates:()=>[{capabilities:['goal.compute'],readOnly:true}],evidence:()=>null});
  await assert.rejects(coordinator.plan({definition,occurrence:{goalId:'g',goalRevision:1,key:'manual'},signal:new AbortController().signal}),e=>nativeProviderBlocker(e)==='inner_namespace_unavailable');
});

test('durable blocked planner and verifier recover after provider readiness; verified outcomes keep the identical Attempt',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),store=new SqliteGoalScheduling(db);
  kernel.createGoal(definition);
  const skill={id:'compute',version:'1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  assert.equal(kernel.registerWorker({id:'w',revision:'1',modelPin:pin,lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:skill.id,version:skill.version}],mcp:[]}},{skills:[skill],mcp:[]},0),true);
  assert.ok(port.enqueue('g','once','manual',1));
  let now=10,available=true,plans=0,workers=0,checks=0,checkedAttempt;
  const options={port,store,now:()=>now,canModel:()=>available,canExecute:()=>available,
    plan:async()=>{plans++;if(plans===1){available=false;throw unavailable();}return tasks;},
    execute:async c=>{
      workers++;
      assert.equal(port.observe(c.attempt.id,c.attempt.leaseToken,'accepted result',now),true);
      assert.equal(port.confirmStopped(c.attempt.id,'verified physical stop',now),true);
    },
    verify:async({claim,attempt})=>{
      if(claim.subject==='run')return 'verified goal';
      checks++;
      if(checks===1){checkedAttempt=attempt.id;available=false;throw unavailable();}
      assert.equal(attempt.id,checkedAttempt);return 'verified task';
    }};
  let scheduler=new GoalRuntimeScheduler(options);
  const tick=async()=>{await scheduler.tick();await setImmediate();};
  await tick();
  assert.equal(store.blockedPlans(5)[0].reason,'goal_provider_unavailable');
  assert.equal(plans,1);await tick();assert.equal(plans,1);
  await scheduler.dispose();
  // Reconstruct controller and storage port over the same durable records.
  scheduler=new GoalRuntimeScheduler({...options,store:new SqliteGoalScheduling(db)});
  available=true;now=20;await tick();await tick();await tick();
  const run=port.listRuns(10)[0],task=port.listTasks(run.id)[0];
  assert.equal(plans,2);assert.equal(workers,1);assert.equal(checks,1);
  assert.equal(store.verificationStatus(run.id).find(v=>v.subject==='task').reason,'goal_provider_unavailable');
  assert.equal(task.state,'verifying');assert.equal(task.failedAttempts,0);
  await tick();assert.equal(checks,1);
  available=true;now=30;await tick();await tick();await tick();
  assert.equal(workers,1);assert.equal(checks,2);
  assert.equal(port.attempts(task.id).length,1);assert.equal(port.attempts(task.id)[0].id,checkedAttempt);
  assert.equal(port.getRun(run.id).state,'succeeded');
  await scheduler.dispose();
});

test('ordinary malformed planner error is not automatically retried even if its message impersonates a provider blocker',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),store=new SqliteGoalScheduling(db);
  kernel.createGoal(definition);port.enqueue('g','once','manual',1);
  let calls=0;
  const scheduler=new GoalRuntimeScheduler({port,store,now:()=>10,plan:async()=>{calls++;throw Error(unavailable().message);},execute:async()=>{},verify:async()=>null});
  for(let n=0;n<3;n++){await scheduler.tick();await setImmediate();}
  assert.equal(calls,1);assert.equal(store.blockedPlans(5)[0].reason,'goal_plan_failed');
  await scheduler.dispose();
});

// A wire/schema failure is neither a missing provider nor an authorization failure. No automatic replays.
test('planner and verifier persist distinct format reasons and do not reprobe the provider',async t=>{
  const {GoalModelOutputError}=await import('../dist/contracts/goal-model-output.js');
  for(const stage of ['plan','verify']){
    const db=new DatabaseSync(':memory:');t.after(()=>db.close());
    const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),store=new SqliteGoalScheduling(db);
    kernel.createGoal(definition);port.enqueue('g','once','manual',1);
    const goalSpec={key:'g1',objective:'check',acceptance:['proof'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1};
    const skill={id:'s',version:'v',enabled:true,provides:['goal.compute'],requiresMcp:[]};
    kernel.registerWorker({id:'w',revision:'v',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:'s',version:'v'}],mcp:[]}},{skills:[skill],mcp:[]},0);
    let bad=0;
    const invalid=()=>{bad++;throw new GoalModelOutputError('Invalid synthetic wire response');};
    const scheduler=new GoalRuntimeScheduler({port,store,now:()=>10,plan:async()=>stage==='plan'?invalid():[goalSpec],
      execute:async({attempt:a})=>{assert.ok(port.observe(a.id,a.leaseToken,'ok',10));assert.ok(port.confirmStopped(a.id,'physical stop',10));},verify:async()=>invalid()});
    for(let n=0;n<5;n++){await scheduler.tick();await setImmediate();}
    assert.equal(bad,1);
    if(stage==='plan')assert.equal(store.blockedPlans(5)[0].reason,'goal_plan_output_invalid');
    else assert.equal(store.verificationStatus(port.listRuns(1)[0].id)[0].reason,'goal_verifier_output_invalid');
    await scheduler.dispose();
  }
});
