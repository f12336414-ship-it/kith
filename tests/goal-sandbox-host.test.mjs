import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
import {GoalSandboxBackends} from '../dist/runtime/goal-sandbox-backends.js';
import {SqliteGoalSandboxRoutes} from '../dist/adapters/storage/sqlite-goal-sandbox-routes.js';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(predicate,why,ms=7000){
  const end=Date.now()+ms;
  while(Date.now()<end){const r=predicate();if(r)return r;await sleep(20);}
  assert.fail(why());
}
const sha=c=>c.repeat(64);
const refA={backendId:'synthetic-a',profileId:sha('a')},refB={backendId:'synthetic-b',profileId:sha('b')};
const features=['filesystem-isolation','network-egress-control','process-isolation','credential-isolation','managed-gateway','verified-stop-recovery'];
const pin={connectionId:'synthetic-model',version:1,name:'Synthetic',model:'fixture',source:'worker'};
const planTask={key:'work',objective:'synthetic task compute 42',acceptance:['proof 42'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1};
const goal=id=>({id,kind:'once',title:'synthetic task',objective:'compute and verify 42',acceptance:['proof 42'],constraints:['no writes'],authorizationRef:null,triggerSpec:null,requiredCapabilities:['goal.compute']});
function syntheticAnswer(text){
  if(text.includes('You are the Goal planner'))return JSON.stringify({tasks:[planTask]});
  if(text.includes('Independently verify')){
    const e=JSON.parse(text.slice(text.lastIndexOf('\n')+1));
    return JSON.stringify({criteria:e.criteria.map((_,index)=>({index,passed:true,refs:[e.facts[0].ref],reason:'synthetic evidence'}))});
  }
  if(text.includes('You are Kith Main'))return JSON.stringify({kind:'reply',text:'Synthetic Main reply'});
  return 'synthetic verified proof 42';
}
const fixturePolicy={providerId:'fixture-reviewed',adapterRevision:sha('c'),requiredMode:'fixture-restricted',gatewayEncodings:['mcp_single_underscore']};
const nativeKind=kind=>kind==='native-codex'||kind==='native-acp';
function backend(ref,kind,state){
  const desc={ref,isolation:'container',location:'owner-local',executionKinds:[kind],features,...(kind==='native-acp'?{nativePolicy:fixturePolicy}:{})};
  const proof={instanceId:ref.backendId+'-instance',proofRevision:ref.profileId};
  const ownerKey=o=>o.scope+':'+o.id;
  return {id:ref.backendId,describe:r=>r.profileId===ref.profileId&&state.configured?desc:null,
    async availability(){
      state.preflights++;
      state.onAvailability?.();
      return {stage:'preflight',state:state.readiness,reason:'synthetic '+state.readiness,...proof};
    },
    transport(r,o,services,p){
      return {async open(options){
        assert.deepEqual(r,ref);
        assert.equal(options.taskId,o.taskId);
        assert.deepEqual(p,proof);
        assert.ok(state.configured&&state.readiness==='ready'&&services.active());
        state.opens.push({scope:o.scope,id:o.id,ref:{...r}});
        state.active.add(ownerKey(o));
        if(o.scope==='attempt'&&state.loseWorkerOpen)throw Error('synthetic resource started but launch acknowledgement lost');
        const enc=new TextEncoder(),dec=new TextDecoder(),requiredMode=kind==='native-acp'?fixturePolicy.requiredMode:'permission-profile:kith_native',sessionId='fixture:'+o.id;
        let output,buffer='',closed=false;
        const readable=new ReadableStream({start(c){output=c;}});
        const send=m=>output.enqueue(enc.encode(JSON.stringify(m)+'\n'));
        const writable=new WritableStream({write(bytes){
          buffer+=dec.decode(bytes,{stream:true});
          for(let end;(end=buffer.indexOf('\n'))!==-1;){
            const m=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
            if(m.id===undefined)continue;
            let result;
            if(m.method==='initialize')result={protocolVersion:1,agentCapabilities:{}};
            else if(m.method==='session/new'){
              result={sessionId,configOptions:[{id:'model',name:'Model',category:'model',type:'select',currentValue:pin.model,options:[{value:pin.model,name:pin.model}]}]};
              if(nativeKind(kind))result.configOptions.push({id:'mode',name:'Mode',category:'mode',type:'select',currentValue:requiredMode,options:[{value:requiredMode,name:requiredMode}]});
            }else if(m.method==='session/prompt'){
              assert.ok(services.active());
              const text=m.params.prompt.filter(p=>p.type==='text').map(p=>p.text).join('\n');
              state.prompts.push({owner:{scope:o.scope,id:o.id},text});
              send({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:syntheticAnswer(text)}}}});
              result={stopReason:'end_turn',usage:{inputTokens:20,outputTokens:15}};
            }else throw Error('Unexpected synthetic ACP request '+m.method);
            send({jsonrpc:'2.0',id:m.id,result});
          }
        }});
        const stop=async()=>{if(!closed){closed=true;state.active.delete(ownerKey(o));state.stops++;try{output.close();}catch{}}};
        return {readable,writable,exited:new Promise(()=>{}),cwd:'/work',mcpServers:[],authMethod:'',...(nativeKind(kind)?{requiredMode}:{}),diagnostic:()=>'',stop,
          sandboxAttestation:{descriptor:desc,availability:{state:'ready',stage:'enforced',reason:'synthetic enforcement',...proof}}};
      }};
    },
    ownerActive:o=>state.active.has(ownerKey(o)),
    recoverOwner:async (o,route)=>{
      state.recoveryChecks++;
      if(state.active.has(ownerKey(o))&&!state.physicalProof)return {confirmed:false,evidence:'synthetic physical absence unverified'};
      if(state.active.delete(ownerKey(o)))state.recovered.push({scope:o.scope,id:o.id,route});
      return {confirmed:true,evidence:'synthetic physical stop'};
    },
    sweep:async()=>{}
  };
}
const fakeState=()=>({configured:true,readiness:'ready',preflights:0,opens:[],prompts:[],active:new Set(),stops:0,recovered:[],onAvailability:null,loseWorkerOpen:false,physicalProof:true,recoveryChecks:0});
function fixture(t,kind='acp-api',opts={}){
  const workspace=opts.workspace??fs.mkdtempSync(path.join(tmpdir(),'kith-host-sandbox-'));

  const a=opts.a??fakeState(),b=opts.b??fakeState();
  const state={kind,selected:refA,apiCalls:0,incorrectApiProof:false,errors:[],timeOffset:0};
  const runtime=createGoalRuntimeHost({workspace,intervalMs:20,now:()=>Date.now()+state.timeOffset,model:()=>({pin,catalogRevision:1,capacity:4,executionKind:state.kind,
    ...(state.kind==='api'&&!state.incorrectApiProof?{}:{sandboxProfile:state.selected,sandboxRequirement:'isolated_environment'})}),
    sandboxBackends:({db})=>new GoalSandboxBackends([backend(refA,kind,a),backend(refB,kind,b)],new SqliteGoalSandboxRoutes(db)),
    acpConnection:()=>({baseUrl:'http://127.0.0.1:1/v1',key:'synthetic-unused'}),
    openModel:()=>{state.apiCalls++;return {pin,prompt:async text=>({text:syntheticAnswer(text),stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:20,outputTokens:15,durationMs:1}),stop:async()=>({confirmed:true,evidence:'synthetic API stop'})};},
    onError:code=>state.errors.push(code)});
  // Close before directory cleanup, even when assertions fail.
  t.after(async()=>{await runtime.close();if(!opts.workspace)fs.rmSync(workspace,{recursive:true,force:true});});
  const readRoutes=()=>{const db=new DatabaseSync(path.join(workspace,'kith.db'),{readOnly:true});try{return db.prepare('SELECT * FROM goal_sandbox_owner_routes ORDER BY rowid').all().map(r=>({...r}));}finally{db.close();}};
  const summary=()=>JSON.stringify({errors:state.errors,apiCalls:state.apiCalls,runs:runtime.port.listRuns(10),blocked:runtime.store.blockedPlans(10),prompts:a.prompts.map(p=>p.text.slice(0,90)),opens:a.opens});
  return {runtime,state,a,b,workspace,readRoutes,summary};
}
for(const kind of ['acp-api','native-codex','native-acp'])test('real host routes '+kind+' Main, planner, Worker and verifier through the exact selected backend', {timeout:15000},async t=>{
  const f=fixture(t,kind),h=f.runtime;
  h.kernel.createGoal(goal('g'));assert.ok(h.port.enqueue('g','manual','manual',Date.now()));
  h.start();
  h.chat.submit('chat-1','hello fixture');
  await until(()=>h.chatStore.history(10).some(m=>m.role==='assistant'&&m.text.includes('Synthetic Main reply')),f.summary);
  await until(()=>h.port.listRuns(5).some(r=>r.state==='succeeded'),f.summary);
  assert.equal(f.state.apiCalls,0);
  assert.equal(f.b.opens.length,0);
  const run=h.port.listRuns(5)[0],task=h.port.listTasks(run.id)[0],attempt=h.port.attempts(task.id)[0];
  assert.ok(attempt.stopEvidence);
  const worker=h.port.workerVersion(attempt.workerId,attempt.workerRevision);
  assert.deepEqual(worker.sandboxProfile,refA);assert.equal(worker.executionKind,kind);
  assert.equal(f.a.opens.filter(o=>o.scope==='attempt').length,1);
  assert.ok(f.a.opens.filter(o=>o.scope==='auxiliary').length>=4,'Main, planner and both verifiers are actual ACP auxiliary owners');
  assert.equal(f.a.active.size,0);
  assert.ok(f.readRoutes().every(r=>r.backend_id===refA.backendId&&r.profile_id===refA.profileId&&r.state==='stopped'&&r.enforcement_verified===1&&r.instance_id===refA.backendId+'-instance'&&r.proof_revision===refA.profileId));
});

test('unverified selected profile never falls back to direct API or another ready backend; recovery preserves same queued occurrence', {timeout:12000},async t=>{
  const f=fixture(t),h=f.runtime;f.a.readiness='unverified';
  h.kernel.createGoal(goal('g'));h.port.enqueue('g','manual','manual',Date.now());h.start();
  await until(()=>h.store.blockedPlans(10).some(o=>o.reason==='goal_provider_unavailable'),f.summary);
  assert.equal(f.state.apiCalls,0);assert.equal(f.a.opens.length,0);assert.equal(f.b.opens.length,0);
  assert.deepEqual(f.readRoutes(),[]);
  f.a.readiness='ready';assert.ok(h.retryProvider('task'));
  await until(()=>h.port.listRuns(5).some(r=>r.state==='succeeded'),f.summary);
  assert.equal(h.port.listRuns(5)[0].triggerKey,'manual');
  assert.equal(f.state.apiCalls,0);assert.equal(f.b.opens.length,0);
});

test('profile revoked between admission and factory transport cannot open any backend or API fallback', {timeout:9000},async t=>{
  const f=fixture(t),h=f.runtime;
  f.a.onAvailability=()=>{if(f.a.preflights===1)f.a.configured=false;};
  h.kernel.createGoal(goal('g'));h.port.enqueue('g','manual','manual',Date.now());h.start();
  await until(()=>h.store.blockedPlans(10).length>0,f.summary);
  assert.equal(f.a.opens.length,0);assert.equal(f.b.opens.length,0);assert.equal(f.state.apiCalls,0);
  assert.deepEqual(f.readRoutes(),[]);assert.equal(h.port.listRuns(5).length,0);
});

test('Worker configuration changed after exact claim is fenced before transport startup', {timeout:9000},async t=>{
  const f=fixture(t),h=f.runtime;
  h.kernel.createGoal(goal('g'));
  const run=h.kernel.trigger('g','manual',[planTask],Date.now()),task=h.port.listTasks(run.id)[0];
  const actualClaim=h.port.claim.bind(h.port);let claimed;
  h.port.claim=(...args)=>{const c=actualClaim(...args);if(c&&!claimed){claimed=c;f.state.selected=refB;}return c;};
  h.start();
  await until(()=>h.port.attempts(task.id).some(a=>a.stopEvidence),f.summary);
  assert.ok(claimed);
  assert.deepEqual(claimed.worker.sandboxProfile,refA);
  assert.ok(f.a.opens.every(o=>o.id!==claimed.attempt.id));assert.ok(f.b.opens.every(o=>o.id!==claimed.attempt.id));
  assert.equal(f.state.apiCalls,0);
  assert.ok(f.readRoutes().every(r=>r.owner_id!==claimed.attempt.id));
});

test('controlled API result is not an isolation proof and a contradictory claimed sandbox profile prevents any additional API call', {timeout:10000},async t=>{
  const f=fixture(t,'api'),h=f.runtime;
  h.kernel.createGoal(goal('api-g'));h.port.enqueue('api-g','manual','manual',Date.now());h.start();
  await until(()=>h.port.listRuns(5).some(r=>r.state==='succeeded'),f.summary);
  assert.ok(f.state.apiCalls>=3);assert.equal(f.a.opens.length,0);assert.equal(f.b.opens.length,0);assert.deepEqual(f.readRoutes(),[]);
  const before=f.state.apiCalls;
  f.state.incorrectApiProof=true;h.refresh();h.kernel.createGoal(goal('invalid-g'));h.port.enqueue('invalid-g','manual','manual',Date.now());
  await sleep(200);assert.equal(f.state.apiCalls,before);assert.equal(h.port.listRuns(10).some(r=>r.goalId==='invalid-g'),false);
  assert.deepEqual(f.readRoutes(),[]);
});

test('real host restart acts on the original backend and exact old placement even after owner chooses another backend', {timeout:10000},async t=>{
  const workspace=fs.mkdtempSync(path.join(tmpdir(),'kith-host-sandbox-recovery-')),a=fakeState(),b=fakeState();
  let previous,current;
  t.after(async()=>{await previous?.runtime.close();await current?.runtime.close();fs.rmSync(workspace,{recursive:true,force:true});});
  previous=fixture(t,'native-codex',{workspace,a,b});
  const old=previous.runtime;
  old.kernel.createGoal(goal('old'));
  const run=old.kernel.trigger('old','manual',[planTask],Date.now()),task=old.port.listTasks(run.id)[0];
  const claim=old.port.claim(task.id,Date.now(),30000);
  assert.ok(claim);const attempt=claim.attempt,owner={scope:'attempt',id:attempt.id},proof={instanceId:refA.backendId+'-instance',proofRevision:refA.profileId};
  const db=new DatabaseSync(path.join(workspace,'kith.db'));
  const journal=new SqliteGoalSandboxRoutes(db);
  assert.ok(journal.pin(owner,refA,proof));assert.ok(journal.markEnforced(owner,refA,proof));db.close();
  a.active.add('attempt:'+attempt.id);
  assert.ok(old.port.interrupt(attempt.id,attempt.leaseToken,Date.now()));
  await old.close();
  assert.equal(a.active.has('attempt:'+attempt.id),true,'physical backend resource survives old host close in this synthetic crash fixture');
  current=fixture(t,'native-codex',{workspace,a,b});
  current.state.selected=refB;current.runtime.refresh();current.runtime.start();
  const restored=await until(()=>current.runtime.port.attempts(task.id).find(x=>x.id===attempt.id&&x.stopEvidence),current.summary);
  assert.ok(restored);
  const recovered=a.recovered.find(r=>r.id===attempt.id);
  assert.ok(recovered);assert.deepEqual(recovered.route.ref,refA);assert.deepEqual(recovered.route.placement,proof);assert.equal(recovered.route.enforcementVerified,true);
  assert.equal(a.active.has('attempt:'+attempt.id),false);
  assert.ok(b.opens.every(o=>o.id!==attempt.id));
  const row=current.readRoutes().find(r=>r.owner_id===attempt.id);
  assert.equal(row.state,'stopped');assert.equal(row.backend_id,refA.backendId);assert.equal(row.instance_id,proof.instanceId);
});

test('durable owner lane minimum survives real host close/reopen and blocks a raw API downgrade without losing pending work', {timeout:12000},async t=>{
  const workspace=fs.mkdtempSync(path.join(tmpdir(),'kith-host-sandbox-minimum-')),a=fakeState(),b=fakeState();
  let previous,current,resumed;
  t.after(async()=>{await previous?.runtime.close();await current?.runtime.close();await resumed?.runtime.close();fs.rmSync(workspace,{recursive:true,force:true});});
  previous=fixture(t,'acp-api',{workspace,a,b});
  const old=previous.runtime;
  old.kernel.createGoal(goal('proof'));
  assert.ok(old.port.enqueue('proof','manual','manual',Date.now()));old.start();
  await until(()=>old.port.listRuns(5).some(r=>r.goalId==='proof'&&r.state==='succeeded'),previous.summary);
  assert.equal(previous.state.apiCalls,0);assert.ok(previous.readRoutes().some(r=>r.enforcement_verified===1));
  await old.scheduler.dispose();
  old.kernel.createGoal(goal('pending'));
  const pendingRun=old.kernel.trigger('pending','manual',[planTask],Date.now()),pendingTask=old.port.listTasks(pendingRun.id)[0];
  assert.equal(pendingTask.state,'ready');assert.equal(old.port.attempts(pendingTask.id).length,0);
  await old.close();

  current=fixture(t,'api',{workspace,a,b});current.runtime.start();
  assert.deepEqual(current.runtime.policyBlocked('task'),{reason:'sandbox_minimum_incompatible',required:'isolated_environment'});
  await sleep(180);
  assert.equal(current.state.apiCalls,0,'persistent owner isolation floor must not silently become direct API');
  assert.equal(current.runtime.port.getRun(pendingRun.id).state,'active');
  const preserved=current.runtime.port.listTasks(pendingRun.id).find(x=>x.id===pendingTask.id);
  assert.ok(preserved);assert.ok(['ready','waiting'].includes(preserved.state));
  assert.equal(current.runtime.port.attempts(pendingTask.id).length,0);
  await current.runtime.close();

  resumed=fixture(t,'acp-api',{workspace,a,b});resumed.state.selected=refB;resumed.runtime.refresh();resumed.runtime.start();
  assert.equal(resumed.runtime.policyBlocked('task'),null,'an owner-selected replacement backend preserving the isolation minimum is legal');
  await until(()=>resumed.runtime.port.getRun(pendingRun.id).state==='succeeded',resumed.summary);
  assert.equal(resumed.state.apiCalls,0);
  const finalTask=resumed.runtime.port.listTasks(pendingRun.id).find(x=>x.id===pendingTask.id),attempt=resumed.runtime.port.attempts(finalTask.id)[0];
  assert.ok(attempt?.stopEvidence);
  assert.equal(resumed.readRoutes().find(r=>r.owner_id===attempt.id).backend_id,refB.backendId);
});

test('lost generic backend launch acknowledgement retains Attempt and slots until independent physical stop, never retrying into another backend early', {timeout:12000},async t=>{
  const f=fixture(t,'acp-api'),h=f.runtime;
  f.a.loseWorkerOpen=true;f.a.physicalProof=false;
  h.kernel.createGoal(goal('lost'));
  const run=h.kernel.trigger('lost','manual',[{...planTask,maxAttempts:2}],Date.now()),task=h.port.listTasks(run.id)[0];
  h.start();
  const first=await until(()=>h.port.attempts(task.id).find(r=>r.state==='interrupted'&&!r.stopEvidence),f.summary);
  assert.ok(first);
  assert.equal(f.a.active.has('attempt:'+first.id),true);
  assert.ok(f.a.recoveryChecks>0);
  assert.equal(h.port.listTasks(run.id)[0].blocker,'execution_stopping');
  const ownerWorker=h.port.workers().find(w=>w.registration.id===first.workerId);
  assert.equal(ownerWorker?.occupied,1,'worker slot is still occupied without physical proof');
  const route=f.readRoutes().find(r=>r.owner_id===first.id);
  assert.equal(route.state,'active');assert.equal(route.enforcement_verified,0,'lost acknowledgement cannot become enforced placement');
  // This fixture deliberately injects only generic fake backends; no Docker-specific journal is required.
  const db=new DatabaseSync(path.join(f.workspace,'kith.db'),{readOnly:true});
  try{assert.equal(db.prepare("SELECT execution_state FROM goal_execution_resources WHERE attempt_id=? AND kind='api_process'").get(first.id)?.execution_state,'active');}
  finally{db.close();}
  f.state.selected=refB;h.refresh();
  f.state.timeOffset=12000;
  await sleep(120);
  assert.equal(h.port.attempts(task.id).length,1);
  assert.equal(h.port.attempts(task.id)[0].stopEvidence,null);
  assert.ok(f.b.opens.every(o=>o.scope!=='attempt'));
  // A later host/provider retry is still not evidence. Only now can the original backend establish absence.
  f.a.physicalProof=true;f.state.timeOffset=24000;
  await until(()=>h.port.getRun(run.id).state==='succeeded',f.summary);
  const attempts=h.port.attempts(task.id);assert.equal(attempts.length,2);
  assert.ok(attempts[0].stopEvidence);assert.ok(attempts[1].stopEvidence);
  assert.equal(f.a.active.has('attempt:'+first.id),false);
  assert.equal(f.b.opens.filter(o=>o.scope==='attempt').length,1);
  assert.equal(f.readRoutes().find(r=>r.owner_id===first.id).state,'stopped');
  assert.equal(f.readRoutes().find(r=>r.owner_id===attempts[1].id).backend_id,refB.backendId);
  assert.equal(f.state.apiCalls,0);
});
