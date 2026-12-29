import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalMemory} from '../dist/adapters/storage/sqlite-goal-memory.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalMainChat} from '../dist/runtime/goal-main-chat.js';
import {GoalMemoryBridge} from '../dist/runtime/goal-memory-bridge.js';
import {GoalMemoryOwner} from '../dist/runtime/goal-memory-owner.js';
import {MemoryHttpClient} from '../dist/adapters/memory/memory-http-client.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {createGoalRuntimeRoutes} from '../dist/adapters/channels/web-routes-goal-runtime.js';
import {resolveMemoryServiceDist} from './helpers/memory-service-root.mjs';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,msg,timeout=5000){
  const end=Date.now()+timeout;
  while(Date.now()<end){if(await fn())return;await wait(25);}
  throw Error(msg);
}

test('P0 #1: concurrent memory correction between source() and forget() returns conflict and preserves newer revision',async t=>{
  const {startMemoryDaemon}=await import(resolveMemoryServiceDist('daemon.js'));
  const dir=mkdtempSync(join(tmpdir(),'kith-cas-forget-')),db=new DatabaseSync(':memory:');
  const daemon=await startMemoryDaemon({dataDir:dir,port:0,pollIntervalMs:50});
  t.after(async()=>{await daemon.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  const ownerId='owner_cas_e2e',sourceId='goal_source';
  const sync=daemon.authStore.issueToken({ownerId,role:'sync-writer',sourceId},'sync');
  const sup=daemon.authStore.issueToken({ownerId,role:'supervisor-reader'},'sup');
  const mut=daemon.authStore.issueToken({ownerId,role:'mutator'},'mut');
  const realClient=new MemoryHttpClient({baseUrl:daemon.url,secrets:{get:k=>({MEMORY_SYNC_TOKEN:sync.token,MEMORY_SUPERVISOR_TOKEN:sup.token,MEMORY_MUTATOR_TOKEN:mut.token})[k]}});
  const chat=new SqliteGoalChat(db),store=new SqliteGoalMemory(db);
  const when=Date.now()-60000,m=chat.submit('c1','方案选择为 A',when);
  await new GoalMemoryBridge(store,()=>({identity:'cas',sourceId,client:realClient})).sync();
  const tl=await realClient.timeline({conversationId:'goal-main',limit:10},{role:'supervisor'});
  const ev=tl.events.find(e=>e.sourceEventId==='goal-chat:'+m.id);
  const created=daemon.store.createMemory(ownerId,{kind:'fact',subjectKey:'plan',subject:'方案',value:'A',appliesTo:'global',basis:'user_explicit',generatorVersion:'fixture',validFrom:new Date(when).toISOString(),sourceEventIds:[ev.eventId],sensitivity:'private'});

  let injected=false;
  const racingClient={
    health:(a,o)=>realClient.health(a,o),
    source:(i,a,o)=>realClient.source(i,a,o),
    forget:async(i,a,o)=>{
      if(!injected){
        injected=true;
        daemon.store.correctMemory(ownerId,{memoryId:created.memoryId,expectedRevision:created.revision,value:'C',basis:'user_explicit',effectiveFrom:new Date(when+1000).toISOString(),sourceEventIds:[ev.eventId]});
      }
      return realClient.forget(i,a,o);
    },
  };
  const owner=new GoalMemoryOwner(store,()=>({identity:'cas',sourceId,client:racingClient}));
  const res=await owner.forget(created.memoryId,created.revision,randomUUID());
  assert.equal(res.state,'conflict');
  assert.equal(res.reason,'memory_revision_changed');
  const after=daemon.store.getMemoryById(ownerId,created.memoryId);
  assert.equal(after.status,'active');
  assert.equal(after.value,'C');
  assert.ok(after.revision>created.revision);
});

test('P0 #3: post-proposal enqueue failure defers claim and recovers idempotently with one goal and one occurrence',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db);
  let failOnce=true,time=1000,modelCalls=0;
  const wrappedPort=new Proxy(port,{
    get(target,prop){
      if(prop==='enqueue')return(...args)=>{
        if(failOnce){failOnce=false;throw Error('transient enqueue failure');}
        return target.enqueue(...args);
      };
      const v=target[prop];return typeof v==='function'?v.bind(target):v;
    },
  });
  const model=()=>({pin:{connectionId:'c',version:1,model:'m',source:'default'},prompt:async()=>{
    modelCalls++;
    return {text:JSON.stringify({kind:'goal',title:'整理周报',goalKind:'once',acceptance:['完成'],capabilities:['goal.compute']}),stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:1,outputTokens:1,durationMs:1};
  },stop:async()=>({confirmed:true,evidence:'ok'})});
  const main=new GoalMainChat({chat,port:wrappedPort,model,createGoal:g=>kernel.createGoal(g),knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>time});
  t.after(()=>main.dispose());
  main.submit('req-once','不要每天跑，只整理这一次周报');
  main.start();
  await until(()=>port.listGoals().length===1,'goal was not created');
  await wait(100);
  // First attempt must NOT mark the chat request completed with goal_id=null.
  const midRow=db.prepare('SELECT state,goal_id FROM goal_chat_requests WHERE request_id=?').get('req-once');
  assert.equal(midRow.state,'running');
  assert.equal(midRow.goal_id,null);
  assert.equal(port.listOccurrences(10).length,0);

  time=2500;
  await until(()=>port.listOccurrences(10).length===1,'enqueue was not recovered on retry');
  await until(()=>db.prepare('SELECT state,goal_id FROM goal_chat_requests WHERE request_id=?').get('req-once').state==='completed','request did not finish');
  const finalRow=db.prepare('SELECT state,goal_id FROM goal_chat_requests WHERE request_id=?').get('req-once');
  assert.equal(port.listGoals().length,1);
  assert.equal(port.listOccurrences(10).length,1);
  assert.equal(finalRow.goal_id,port.listGoals()[0].definition.id);
  assert.equal(modelCalls,1,'reused saved proposal without calling model twice');
});

test('P1 #4: back-to-back messages preserve Q1->A1 turn order in recentBefore and second model prompt',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db);
  const prompts=[];
  let releaseFirst,firstStarted;
  const started=new Promise(r=>{firstStarted=r;});
  const gate=new Promise(r=>{releaseFirst=r;});
  const model=()=>({pin:{connectionId:'c',version:1,model:'m',source:'default'},prompt:async(p)=>{
    prompts.push(p);
    if(prompts.length===1){firstStarted();await gate;return {text:JSON.stringify({kind:'reply',text:'第一答_ALPHA'}),stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:1,outputTokens:1,durationMs:1};}
    return {text:JSON.stringify({kind:'reply',text:'第二答_BETA'}),stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:1,outputTokens:1,durationMs:1};
  },stop:async()=>({confirmed:true,evidence:'ok'})});
  const main=new GoalMainChat({chat,port,model,createGoal:g=>kernel.createGoal(g),knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>Date.now()});
  t.after(()=>main.dispose());
  const q1=main.submit('r1','第一问_ONE');
  main.start();
  await started;
  const q2=main.submit('r2','第二问_TWO');
  releaseFirst();
  await until(()=>prompts.length===2,'second prompt never ran');
  const seen=chat.recentBefore(q2.id,10);
  assert.deepEqual(seen.map(m=>m.text),['第一问_ONE','第一答_ALPHA']);
  assert.equal(seen[0].id,q1.id);
  assert.ok(prompts[1].includes('第一问_ONE'));
  assert.ok(prompts[1].includes('第一答_ALPHA'));
  await until(()=>chat.history(10).length===4,'history incomplete');
  assert.deepEqual(chat.history(10).map(m=>m.text),['第一问_ONE','第一答_ALPHA','第二问_TWO','第二答_BETA']);
});

test('P1 #5: GoalMemoryBridge recall ranks accepted goal run ahead of 6 same-topic chats',async t=>{
  const {startMemoryDaemon}=await import(resolveMemoryServiceDist('daemon.js'));
  const dir=mkdtempSync(join(tmpdir(),'kith-goal-rank-')),db=new DatabaseSync(':memory:');
  const daemon=await startMemoryDaemon({dataDir:dir,port:0,pollIntervalMs:50});
  t.after(async()=>{await daemon.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  const ownerId='owner_rank',sourceId='goal_source';
  const sync=daemon.authStore.issueToken({ownerId,role:'sync-writer',sourceId},'sync');
  const sup=daemon.authStore.issueToken({ownerId,role:'supervisor-reader'},'sup');
  const client=new MemoryHttpClient({baseUrl:daemon.url,secrets:{get:k=>({MEMORY_SYNC_TOKEN:sync.token,MEMORY_SUPERVISOR_TOKEN:sup.token})[k]}});
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db),store=new SqliteGoalMemory(db);
  const bridge=new GoalMemoryBridge(store,()=>({identity:'rank',sourceId,client}));
  const t0=Date.now()-600000;
  kernel.createGoal({id:'g-csdn',kind:'once',title:'CSDN运营周报',objective:'整理热点',acceptance:['完成'],constraints:[],authorizationRef:null,triggerSpec:null});
  const s={id:'compute',version:'1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  kernel.registerWorker({id:'w',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:s.id,version:s.version}],mcp:[]}},{skills:[s],mcp:[]},t0);
  const run=kernel.trigger('g-csdn','once',[{key:'t1',objective:'整理',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],t0);
  const task=port.listTasks(run.id)[0],a=port.claim(task.id,t0+1,60000).attempt;
  port.observe(a.id,a.leaseToken,'obs',t0+2);port.confirmStopped(a.id,'stopped',t0+3);
  port.acceptTask(task.id,a.id,'done',t0+4);port.acceptRun(run.id,'已交付 CSDN运营周报 草稿',t0+5);
  for(let i=1;i<=6;i++)chat.submit('ch-'+i,'随便聊聊 CSDN运营周报 闲聊 '+i,t0+i*10000);
  await bridge.sync();
  const recalled=await bridge.recall('CSDN运营周报',AbortSignal.timeout(5000));
  assert.ok(recalled.length>0);
  assert.ok(recalled.some(item=>item.text.includes(run.id)),'accepted goal run should keep a reserved recall slot');
});

test('P1 #6: short Chinese term search scans beyond 2048 historical messages',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const chat=new SqliteGoalChat(db);
  const early=chat.submit('m-0','目的地是北京',1);
  for(let i=1;i<=2100;i++)chat.submit('m-'+i,'无关填充消息编号 '+i,1+i);
  const last=chat.submit('m-last','最后一条询问',3000);
  assert.equal(chat.searchBefore(last.id,'北京',5)[0]?.id,early.id);
  assert.equal(chat.searchHistory('北京',5)[0]?.id,early.id);
});

test('P1 #7: explicit owner memory rebind validates generationId and recovers blocked binding',async t=>{
  const {startMemoryDaemon}=await import(resolveMemoryServiceDist('daemon.js'));
  const dir=mkdtempSync(join(tmpdir(),'kith-rebind-')),db=new DatabaseSync(':memory:');
  const daemon=await startMemoryDaemon({dataDir:dir,port:0,pollIntervalMs:50});
  t.after(async()=>{await daemon.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  const ownerId='owner_rebind',sourceId='goal_source';
  const sync=daemon.authStore.issueToken({ownerId,role:'sync-writer',sourceId},'sync');
  const sup=daemon.authStore.issueToken({ownerId,role:'supervisor-reader'},'sup');
  const client=new MemoryHttpClient({baseUrl:daemon.url,secrets:{get:k=>({MEMORY_SYNC_TOKEN:sync.token,MEMORY_SUPERVISOR_TOKEN:sup.token})[k]}});
  const chat=new SqliteGoalChat(db),store=new SqliteGoalMemory(db);
  const cfg=()=>({identity:'rebind-id',sourceId,client});
  const bridge=new GoalMemoryBridge(store,cfg);
  const owner=new GoalMemoryOwner(store,cfg);
  chat.submit('r1','初始历史记录',Date.now());
  await bridge.sync();
  assert.equal(store.health().counts.acked,1);
  const h=await client.health({role:'sync'});
  // Force mismatch with a different generationId.
  assert.equal(store.bind('rebind-id',{datasetId:h.datasetId,epoch:h.epoch,generationId:'stale-gen'}),false);
  assert.equal(store.health().blocked,'memory_dataset_or_endpoint_changed');
  assert.equal((await owner.rebind('wrong-gen')).state,'conflict');
  assert.equal(store.health().blocked,'memory_dataset_or_endpoint_changed');
  // Test route endpoint validation & recovery.
  const route=createGoalRuntimeRoutes({
    port:{listGoals:()=>[],listRuns:()=>[],listTasks:()=>[],attempts:()=>[],workers:()=>[],pendingApprovals:()=>[],listOccurrences:()=>[],isStopped:()=>false,emergencyStop:()=>true,controlRun:()=>true,retireWorker:()=>true,reconcileWorkers:()=>{},reconcileApprovals:()=>{},pauseGoal:()=>true,enqueue:()=>null,getGoal:()=>null},
    store:{cursor:()=>null,wakeVerification:()=>false},createGoal:()=>{},installRoot:()=>true,
    pendingApprovals:()=>[],resolveApproval:()=>false,memoryRebind:g=>owner.rebind(g),isStopped:()=>false,emergencyStop:()=>true,sanitize:x=>x,
  });
  let sent;
  const handled=await route.handle({
    method:'POST',url:new URL('http://127.0.0.1/api/goal-runtime/memory/rebind'),
    ownerSessionKey:'owner',authenticated:true,res:{setHeader:()=>{}},
    readJson:async()=>({expectedGenerationId:h.generationId}),
    sendJson:(status,data)=>{sent={status,data};},
  });
  assert.equal(handled,true);
  assert.equal(sent.status,200);
  assert.equal(sent.data.state,'confirmed');
  assert.equal(store.health().blocked,null);
  chat.submit('r2','恢复后新增记录',Date.now());
  await bridge.sync();
  assert.equal(store.health().counts.acked,2);
});

test('CSDN creator-center origin is admitted in default reviewed browser profiles under proxy',async()=>{
  const {DEFAULT_GOAL_BROWSER_PROFILES}=await import('../dist/wiring/goal-application.js');
  const {reviewGoalBrowserOrigin}=await import('../dist/wiring/goal-browser-origin-review.js');
  const csdnMp=DEFAULT_GOAL_BROWSER_PROFILES.find(p=>p.origin==='https://mp.csdn.net');
  assert.ok(csdnMp,'mp.csdn.net profile missing');
  assert.ok(csdnMp.subresourceOrigins.includes('https://csdnimg.cn'));
  assert.ok(csdnMp.subresourceOrigins.includes('https://g.csdnimg.cn'));
  assert.ok(csdnMp.subresourceOrigins.includes('https://bizapi.csdn.net'));
  await reviewGoalBrowserOrigin('https://mp.csdn.net',false,()=>'http://127.0.0.1:7890');
});
