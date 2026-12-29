import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {GoalSandboxBackends} from '../dist/runtime/goal-sandbox-backends.js';
import {SqliteGoalSandboxRoutes} from '../dist/adapters/storage/sqlite-goal-sandbox-routes.js';
import {GoalDockerSandboxBackend,dockerSandboxProfileRef} from '../dist/adapters/sandbox/goal-docker-sandbox-backend.js';
import {SqliteGoalAcpResources} from '../dist/adapters/storage/sqlite-goal-acp-resources.js';
import {SqliteGoalAuxAcpResources} from '../dist/adapters/storage/sqlite-goal-aux-acp-resources.js';
import {SqliteGoalModelSlots} from '../dist/adapters/storage/sqlite-goal-model-slots.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
const hash=x=>x.repeat(64),ref={backendId:'test-backend',profileId:hash('a')};
const owner=(id='owner')=>({scope:'attempt',id,taskId:'task:'+id,leaseToken:'lease:'+id});
const services={active:()=>true,model:async()=>({}),mcp:async()=>({})};
const options=o=>({lane:'task',taskId:o.taskId,cwd:'/work',mcpServers:[],onPermission:async()=>({outcome:'cancelled'})});
const raw=stop=>({readable:new ReadableStream(),writable:new WritableStream(),exited:new Promise(()=>{}),cwd:'/work',mcpServers:[],authMethod:'',diagnostic:()=>'',stop});
const descriptor={ref,isolation:'container',location:'owner-local',executionKinds:['acp-api'],features:['managed-gateway','verified-stop-recovery']};
const ready={state:'ready',reason:'verified',stage:'preflight',instanceId:'instance-A',proofRevision:'review-A'};
function fake(){
  const state={active:new Set(),opens:0,stops:0,sweeps:0,gate:null,entered:null,wrongDescriptor:false,ready};
  const b={id:ref.backendId,describe:r=>r.profileId===ref.profileId?descriptor:null,availability:async()=>state.ready,
    transport:(_r,o,_s,expected)=>({open:async()=>{
      state.opens++;state.entered?.();
      if(state.gate)await state.gate;
      assert.deepEqual(expected,{instanceId:'instance-A',proofRevision:'review-A'});
      state.active.add(o.id);
      return {...raw(async()=>{state.active.delete(o.id);state.stops++;}),sandboxAttestation:{descriptor:state.wrongDescriptor?{...descriptor,features:[]}:descriptor,availability:{...ready,stage:'enforced'}}};
    }}),ownerActive:o=>state.active.has(o.id),recoverOwner:async o=>{
      state.active.delete(o.id);return {confirmed:true,evidence:'verified'};
    },sweep:async()=>{state.sweeps++;}};
  return {state,b};
}
test('strict profile routing, attestation and durable one-launch admission; no recovery races an admitted in-flight launch',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const journal=new SqliteGoalSandboxRoutes(db),{state,b}=fake(),router=new GoalSandboxBackends([b],journal),o=owner();
  assert.throws(()=>new GoalSandboxBackends([b,b],journal),/duplicate/);
  assert.equal((await router.availability({...ref,backendId:'missing'})).state,'unavailable');
  assert.throws(()=>router.transport({...ref,backendId:'missing'},o,services),/Unverified sandbox selection/);
  await assert.rejects(router.transport(ref,o,services).open({...options(o),extraEnv:{SECRET:'not allowed'}}),/Invalid sandbox execution context/);
  assert.equal(journal.get(o),null);
  await assert.rejects(router.transport(ref,o,services,{instanceId:'wrong',proofRevision:'review-A'}).open(options(o)),/placement changed/);
  assert.equal(journal.get(o),null);
  let enter,release;
  state.entered=()=>enter();state.gate=new Promise(r=>{release=r;});
  const begun=new Promise(r=>{enter=r;});
  const first=router.transport(ref,o,services).open(options(o));await begun;
  assert.equal(router.ownerActive(o),true);
  assert.equal((await router.recoverOwner(o)).confirmed,false);
  await assert.rejects(router.transport(ref,o,services).open(options(o)),/already placed/);
  assert.equal(state.opens,1);assert.equal(state.stops,0);
  release();
  const transport=await first;assert.equal(transport.sandboxAttestation.availability.stage,'enforced');
  assert.deepEqual(journal.get(o).ref,ref);
  assert.deepEqual(router.placement(o).placement,{instanceId:'instance-A',proofRevision:'review-A'});assert.equal(router.placement(o).enforcementVerified,true);
  await transport.stop();assert.equal(journal.get(o).state,'stopped');assert.equal(router.ownerActive(o),false);
  await assert.rejects(router.transport(ref,o,services).open(options(o)),/already placed/);
});
test('missing original backend is fail-closed across SQLite reopen, but registered legacy owners without a route are recovered',async t=>{
  const dir=fs.mkdtempSync(path.join(tmpdir(),'goal-sandbox-routes-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'state.db'),o=owner('previous');
  let db=new DatabaseSync(file),journal=new SqliteGoalSandboxRoutes(db);
  assert.ok(journal.pin(o,ref,{instanceId:'instance-A',proofRevision:'review-A'}));db.close();
  db=new DatabaseSync(file);t.after(()=>db.close());journal=new SqliteGoalSandboxRoutes(db);
  const missing=new GoalSandboxBackends([],journal);
  assert.equal(missing.ownerActive(o),true);assert.equal((await missing.recoverOwner(o)).confirmed,false);
  await assert.rejects(missing.sweep(),/original backend/);
  const {state,b}=fake(),router=new GoalSandboxBackends([b],journal);
  state.active.add(o.id);
  assert.equal((await router.recoverOwner(o)).confirmed,true);
  assert.equal(journal.get(o).state,'stopped');
  const legacy=owner('legacy-without-route');state.active.add(legacy.id);
  assert.equal(journal.get(legacy),null);
  assert.ok((await router.recoverOwner(legacy)).confirmed);assert.equal(state.active.has(legacy.id),false);
  assert.equal(new GoalSandboxBackends([],journal).ownerActive(o),false);
});
test('unready or inconsistent selected backend cannot substitute a transport or report enforced proof',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const journal=new SqliteGoalSandboxRoutes(db),{state,b}=fake(),router=new GoalSandboxBackends([b],journal),o=owner();
  state.ready={...ready,state:'unverified'};
  await assert.rejects(router.transport(ref,o,services).open(options(o)),/unavailable/);
  assert.equal(state.opens,0);assert.equal(journal.get(o),null);
  state.ready=ready;state.wrongDescriptor=true;
  await assert.rejects(router.transport(ref,o,services).open(options(o)),/enforcement unverified/);
  assert.equal(state.stops,1);assert.equal(journal.get(o).state,'stopped');assert.equal(router.placement(o).enforcementVerified,false);
});
function docker(t,profile={kind:'acp-api',imageId:hash('a')},dbFile=':memory:'){
  const db=new DatabaseSync(dbFile);t.after(()=>{try{db.close();}catch{}});
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  new SqliteGoalResources(db);
  const worker=new SqliteGoalAcpResources(db,(a,n)=>port.attemptActive(a.id,a.leaseToken,n)),auxiliary=new SqliteGoalAuxAcpResources(db);
  kernel.createGoal({id:'g',kind:'once',title:'g',objective:'g',acceptance:['proof'],constraints:[],authorizationRef:null,triggerSpec:null});
  kernel.registerWorker({id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:'s',version:'1'}],mcp:[]}},
    {skills:[{id:'s',version:'1',enabled:true,provides:['goal.compute'],requiresMcp:[]}],mcp:[]},0);
  const run=kernel.trigger('g','once',[{key:'task',objective:'goal',acceptance:['proof'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],1);
  const task=port.listTasks(run.id)[0],attempt=port.claim(task.id,2,100000).attempt,o={...attempt,scope:'attempt'};
  const s={profiles:[profile],daemon:'daemon-A',imageOK:true,exists:false,owned:true,volumeOK:true,created:0,attached:0,removed:0,swapOnCreate:false};
  const container=hash('b');
  const cli={daemon:async()=>s.daemon,checkImage:async()=>{if(!s.imageOK)throw Error('image not available');},checkAuthVolume:async()=>{if(!s.volumeOK)throw Error('credential binding unavailable');},
    create:async(_name,_id,_image,_owner,volume)=>{s.lastVolume=volume;s.exists=true;s.created++;if(s.swapOnCreate)s.daemon='daemon-B';return container;},
    find:async()=>s.exists?container:null,owned:async(_id,_resource,_attempt,_image,_name,volume)=>{s.ownedVolume=volume;return s.owned;},absent:async()=>!s.exists,
    command:async()=>{s.exists=false;s.removed++;},attach:(_id,stop)=>{s.attached++;return raw(stop);}};
  const backend=new GoalDockerSandboxBackend({profiles:()=>s.profiles,worker,auxiliary,now:()=>3,cli}),journal=new SqliteGoalSandboxRoutes(db),router=new GoalSandboxBackends([backend],journal);
  return {db,port,worker,auxiliary,router,backend,journal,o,s,cli,profile,ref:dockerSandboxProfileRef(profile)};
}
test('Docker trusted immutable profile is selected only after current checks and exact container ownership; never exposes raw image/volume',async t=>{
  const f=docker(t),d=f.backend.describe(f.ref);
  assert.deepEqual(Object.keys(f.ref).sort(),['backendId','profileId']);
  assert.equal(f.ref.backendId,'docker');assert.equal(d.isolation,'container');
  assert.ok(!JSON.stringify(d).includes(f.profile.imageId));
  assert.equal((await f.router.availability(f.ref)).state,'ready');
  assert.equal((await f.router.availability(f.ref)).stage,'preflight');
  f.s.imageOK=false;
  assert.equal((await f.router.availability(f.ref)).state,'unavailable');
  await assert.rejects(f.router.transport(f.ref,f.o,services).open(options(f.o)),/unavailable/);
  assert.equal(f.journal.get(f.o),null);assert.equal(f.s.created,0);
  f.s.imageOK=true;
  const transport=await f.router.transport(f.ref,f.o,services).open(options(f.o));
  assert.equal(transport.sandboxAttestation.availability.stage,'enforced');assert.equal(f.s.attached,1);
  assert.equal(f.worker.activeForAttempt(f.o.id),true);assert.equal(f.worker.outstanding()[0].startAdmitted,true);
  f.s.profiles=[];assert.equal(f.router.describe(f.ref),null);
  await transport.stop();
  assert.equal(f.worker.activeForAttempt(f.o.id),false);assert.equal(f.worker.outstanding().length,0);
  assert.equal(f.journal.get(f.o).state,'stopped');assert.equal(f.s.removed,1);
});
test('Docker daemon change during create never admits start; original backend recovers exact journal after configuration removal',async t=>{
  const f=docker(t),before=await f.router.availability(f.ref);
  assert.ok(before.instanceId&&before.proofRevision);
  f.s.swapOnCreate=true;
  await assert.rejects(f.router.transport(f.ref,f.o,services,{instanceId:before.instanceId,proofRevision:before.proofRevision}).open(options(f.o)),/daemon changed/i);
  assert.equal(f.s.attached,0);assert.equal(f.worker.outstanding()[0].startAdmitted,false);
  assert.equal(f.journal.get(f.o).state,'active');assert.equal(f.router.placement(f.o).enforcementVerified,false);
  assert.deepEqual(f.router.placement(f.o).placement,{instanceId:before.instanceId,proofRevision:before.proofRevision});assert.equal((await f.router.recoverOwner(f.o)).confirmed,false);
  f.port.interrupt(f.o.id,f.o.leaseToken,4);f.s.profiles=[];f.s.daemon='daemon-A';
  assert.equal((await f.router.recoverOwner(f.o)).confirmed,true);
  assert.equal(f.worker.outstanding().length,0);assert.equal(f.journal.get(f.o).state,'stopped');
});
test('native credential binding and egress policy are part of the Docker profile ref, never native-inner proof from preflight',async t=>{
  const native={kind:'native-codex',config:{imageId:hash('c'),volume:{name:'kith-native-auth-'+'d'.repeat(32),profile:hash('d')},
    requiredMode:'permission-profile:kith_native',hosts:['chatgpt.com','auth.openai.com']}};
  const f=docker(t,native);
  assert.equal(dockerSandboxProfileRef({...native,config:{...native.config,hosts:[...native.config.hosts].reverse()}}).profileId,f.ref.profileId);
  assert.notEqual(dockerSandboxProfileRef({...native,config:{...native.config,hosts:['chatgpt.com']}}).profileId,f.ref.profileId);
  assert.notEqual(dockerSandboxProfileRef({...native,config:{...native.config,proxyUrl:'http://localhost:3128'}}).profileId,f.ref.profileId);
  assert.equal((await f.router.availability(f.ref)).state,'ready');
  assert.equal(f.backend.describe(f.ref).features.includes('native-inner-isolation'),false);
  assert.ok(!JSON.stringify(f.backend.describe(f.ref)).includes(native.config.volume.name));
  f.s.volumeOK=false;assert.equal((await f.router.availability(f.ref)).state,'unavailable');
  f.s.volumeOK=true;f.s.profiles=[{...native,config:{...native.config,hosts:['chatgpt.com']}}];
  assert.equal(f.router.describe(f.ref),null,'old immutable launch pin is not silently remapped');
});

test('explicit ACP API auxiliary session uses existing slot-owned Docker journal without a credential volume; native requires its exact volume',async t=>{
  const native={kind:'native-codex',config:{imageId:hash('c'),volume:{name:'kith-native-auth-'+'d'.repeat(32),profile:hash('d')},
    requiredMode:'permission-profile:kith_native',hosts:['chatgpt.com','auth.openai.com']}};
  for(const profile of [{kind:'acp-api',imageId:hash('a')},native]){
    const f=docker(t,profile),pin={connectionId:'aux-model',version:1,model:'synthetic',source:'native'};
    assert.ok(f.port.syncModelCapacity(2,[{connectionId:pin.connectionId,connectionVersion:pin.version,capacity:2}]));
    const slots=new SqliteGoalModelSlots(f.db),id=slots.reserve(pin,'planner',2);
    assert.ok(id);
    const owner={scope:'auxiliary',id,taskId:'aux:'+id,leaseToken:id};
    assert.equal(f.auxiliary.reserve({...owner,leaseToken:'wrong'},'daemon-A',hash('a'),3),null);
    const live={...services,active:()=>slots.active(id,pin)};
    const transport=await f.router.transport(f.ref,owner,live).open(options(owner));
    assert.equal(f.auxiliary.activeForSlot(id),true);
    const row=f.auxiliary.outstanding().find(r=>r.attemptId===id);
    assert.ok(row?.startAdmitted);
    assert.deepEqual(row.authVolume,profile.kind==='native-codex'?profile.config.volume:null);
    assert.deepEqual(f.s.lastVolume,profile.kind==='native-codex'?profile.config.volume:undefined);
    assert.equal(transport.requiredMode,profile.kind==='native-codex'?profile.config.requiredMode:undefined);
    assert.equal(f.worker.outstanding().length,0,'auxiliary cannot impersonate a Worker Attempt');
    await transport.stop();
    assert.equal(f.auxiliary.activeForSlot(id),false);
    assert.equal(f.auxiliary.outstanding().length,0);
    assert.ok(slots.release(id));
    assert.equal(f.journal.get(owner).state,'stopped');
  }
});

test('legacy route table upgrades nullable placement without inventing enforcement or allowing re-launch',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec("CREATE TABLE goal_sandbox_owner_routes(owner_scope TEXT NOT NULL,owner_id TEXT NOT NULL,backend_id TEXT NOT NULL,profile_id TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(owner_scope,owner_id))");
  const o=owner('old-owner');
  db.prepare("INSERT INTO goal_sandbox_owner_routes VALUES(?,?,?,?,'active')").run(o.scope,o.id,ref.backendId,ref.profileId);
  const journal=new SqliteGoalSandboxRoutes(db),{state,b}=fake(),router=new GoalSandboxBackends([b],journal);
  assert.equal(router.placement(o).placement,null);assert.equal(router.placement(o).enforcementVerified,false);
  const p={instanceId:'instance-A',proofRevision:'review-A'};
  assert.equal(journal.pin(o,ref,p),false);assert.equal(journal.markEnforced(o,ref,p),false);
  state.active.add(o.id);
  assert.equal((await router.recoverOwner(o)).confirmed,true);
  assert.equal(router.placement(o).state,'stopped');assert.equal(router.placement(o).placement,null);assert.equal(router.placement(o).enforcementVerified,false);
  await assert.rejects(router.transport(ref,o,services).open(options(o)),/already placed/);
});
test('recovery never applies a persisted placement from one daemon to an inconsistent physical journal on another',async t=>{
  const f=docker(t),a=await f.router.availability(f.ref),p={instanceId:a.instanceId,proofRevision:a.proofRevision};
  assert.ok(f.journal.pin(f.o,f.ref,p));
  assert.equal(f.journal.markEnforced(f.o,f.ref,{...p,instanceId:'other-instance'}),false);
  f.s.daemon='daemon-B';f.s.exists=true;
  const r=f.worker.reserve(f.o,'daemon-B',f.profile.imageId,3);
  assert.ok(r);assert.ok(f.worker.bind(r.id,hash('b')));assert.ok(f.worker.admitStart(r.id,f.o,3));
  const stop=await f.router.recoverOwner(f.o);
  assert.equal(stop.confirmed,false);assert.equal(f.s.removed,0);assert.equal(f.worker.activeForAttempt(f.o.id),true);
  assert.deepEqual(f.router.placement(f.o).placement,p);
  assert.equal(f.router.placement(f.o).enforcementVerified,false);
});


const genericPolicy={providerId:'fixture-reviewed',adapterRevision:hash('e'),requiredMode:'fixture-mode',gatewayEncodings:['mcp_single_underscore']};
const genericVolume={name:'kith-native-auth-'+'d'.repeat(32),profile:hash('d'),providerId:genericPolicy.providerId,mountTarget:'/home/kith/native-auth'};
const genericNative={kind:'native-acp',config:{imageId:hash('c'),volume:genericVolume,policy:genericPolicy,hosts:['api.example.com']}};
const legacyNative={kind:'native-codex',config:{imageId:hash('c'),volume:{name:'kith-native-auth-'+'d'.repeat(32),profile:hash('d')},requiredMode:'permission-profile:kith_native',hosts:['auth.openai.com']}};
test('native credential volume exclusivity crosses worker and auxiliary journals, retains dirty tombstone and rejects invalid mount',async t=>{
  const f=docker(t,genericNative),pin={connectionId:'other-connection',version:1,model:'fixture',source:'worker'};
  assert.ok(f.port.syncModelCapacity(2,[{connectionId:pin.connectionId,connectionVersion:1,capacity:1}]));
  const slots=new SqliteGoalModelSlots(f.db),id=slots.reserve(pin,'main',2);
  assert.ok(id);
  const aux={scope:'auxiliary',id,taskId:'aux:'+id,leaseToken:id};
  const v=genericVolume;
  const worker=f.worker.reserve(f.o,'daemon-A',hash('c'),3,v);
  assert.ok(worker);
  assert.equal(f.auxiliary.reserve(aux,'daemon-A',hash('c'),3,v),null);
  assert.equal(f.auxiliary.reserve(aux,'daemon-A',hash('c'),3,legacyNative.config.volume),null,'same durable volume name across old and new identities');
  assert.ok(f.worker.markStopped(worker.id,'start-never-admitted',false));
  assert.equal(f.auxiliary.reserve(aux,'daemon-A',hash('c'),3,v),null,'dirty tombstone keeps the credential lock');
  assert.ok(f.worker.markStopped(worker.id,'physical absence',true));
  assert.equal(f.auxiliary.reserve(aux,'daemon-A',hash('c'),3,{...v,mountTarget:'/etc'}),null);
  const a=f.auxiliary.reserve(aux,'daemon-A',hash('c'),3,v);
  assert.ok(a);
  assert.equal(f.worker.reserve(f.o,'daemon-A',hash('c'),3,v),null);
  assert.ok(f.auxiliary.markStopped(a.id,'verified absence',true));
  const resumed=f.worker.reserve(f.o,'daemon-A',hash('c'),3,v);
  assert.ok(resumed);assert.deepEqual(resumed.authVolume,v);
});
test('reviewed generic Docker profile supplies exact mode and policy and the durable mount, never inner readiness from preflight',async t=>{
  const f=docker(t,genericNative);
  const d=f.router.describe(f.ref);
  assert.deepEqual(d.nativePolicy,genericPolicy);
  assert.deepEqual(d.executionKinds,['native-acp']);
  assert.equal(d.features.includes('native-inner-isolation'),false);
  const transport=await f.router.transport(f.ref,f.o,services).open(options(f.o));
  assert.deepEqual(transport.sandboxAttestation.descriptor.nativePolicy,genericPolicy);
  assert.equal(transport.requiredMode,genericPolicy.requiredMode);
  assert.deepEqual(f.worker.outstanding()[0].authVolume,genericVolume);
  await transport.stop();assert.equal(f.worker.outstanding().length,0);
});
test('old and generic native journals recover exact persisted volume after real SQLite reopen without current profile',async t=>{
  for(const profile of [legacyNative,genericNative]){
    const dir=fs.mkdtempSync(path.join(tmpdir(),'goal-native-volume-reopen-'));
    const file=path.join(dir,'db.sqlite'),f=docker(t,profile,file);
    const a=await f.router.availability(f.ref),proof={instanceId:a.instanceId,proofRevision:a.proofRevision};
    assert.ok(f.journal.pin(f.o,f.ref,proof));
    const r=f.worker.reserve(f.o,'daemon-A',profile.config.imageId,3,profile.config.volume);
    assert.ok(r);assert.ok(f.worker.bind(r.id,hash('b')));assert.ok(f.worker.admitStart(r.id,f.o,3));
    assert.ok(f.journal.markEnforced(f.o,f.ref,proof));
    f.s.exists=true;f.db.close();
    const db=new DatabaseSync(file);
    try{
      const worker=new SqliteGoalAcpResources(db,()=>false),auxiliary=new SqliteGoalAuxAcpResources(db);
      const journal=new SqliteGoalSandboxRoutes(db),backend=new GoalDockerSandboxBackend({profiles:()=>[],worker,auxiliary,cli:f.cli});
      const router=new GoalSandboxBackends([backend],journal);
      assert.equal(router.describe(f.ref),null);
      assert.deepEqual(worker.outstanding()[0].authVolume,profile.config.volume);
      f.s.owned=false;assert.equal((await router.recoverOwner(f.o)).confirmed,false);
      assert.equal(worker.activeForAttempt(f.o.id),true);assert.equal(journal.get(f.o).state,'active');
      f.s.owned=true;assert.equal((await router.recoverOwner(f.o)).confirmed,true);
      assert.deepEqual(f.s.ownedVolume,profile.config.volume);
      assert.deepEqual(journal.get(f.o).placement,proof);assert.deepEqual(journal.get(f.o).ref,f.ref);
      assert.equal(journal.get(f.o).state,'stopped');assert.equal(worker.outstanding().length,0);
    }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
  }
});
