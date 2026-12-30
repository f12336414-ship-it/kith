import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {LATEST_SCHEMA_VERSION,runSqliteMigrations} from '../dist/adapters/storage/sqlite-migrations.js';
import {workerMatchesTask,workerTaskModelPin} from '../dist/contracts/worker-types.js';
import {createWorkerRoutes} from '../dist/adapters/channels/web-routes-workers.js';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {EventBus} from '../dist/kernel/event-bus.js';
import {TaskLifecycleService} from '../dist/runtime/tasks/task-lifecycle-service.js';

const pin={connectionId:'synthetic',name:'Synthetic model',version:1,source:'default',model:'mock'};
const profile=(extra={})=>({name:'Research worker',role:'reader',enabled:true,maxConcurrency:2,mode:'general',...extra});
function task(id,{scopeId='main',kind='agent-job',sideEffect=false,ceiling,model=pin}={}){
  const now=new Date().toISOString();
  return {id,scopeId,title:'Synthetic '+id,kind,queueProfile:'workspace',idempotencyKey:id,status:'queued',
    sideEffect,payloadJson:JSON.stringify(model===undefined?{}:{_model:model}),capabilityCeiling:ceiling,createdAt:now,updatedAt:now};
}
function assignment(w,t,slot){return {workerId:w.id,workerName:w.name,workerRole:w.role,workerRevision:w.revision,slot,
  assignedAt:new Date().toISOString(),model:workerTaskModelPin(t)};}
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-worker-db-')), dbPath=path.join(dir,'state.db');
  const store=createSqliteStorage(dbPath,dir);t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});return {store,dir,dbPath};
}
function acquire(store,t,w,slot){return store.locks.acquireBatch(t.id,[`worker:${w.id}:${slot}`],60_000).acquired;}

test('V30 migration creates one default worker without inventing historic assignment; owner edits survive restart',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-worker-upgrade-')), file=path.join(dir,'state.db');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(file);runSqliteMigrations(db,{projectSlug:String},30);
  db.prepare("INSERT INTO tasks(id,kind,title,queue_profile,status,idempotency_key,side_effect,payload_json,created_at,updated_at,scope_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run('old','agent-job','Old','workspace','done','legacy',0,'{}','2025-01-01','2025-01-01','main');
  db.close();
  let s=createSqliteStorage(file,dir);
  try {
    assert.equal(s.getSchemaVersion(),LATEST_SCHEMA_VERSION);
    assert.ok(LATEST_SCHEMA_VERSION>=33);
    const [w]=s.workers.list();assert.equal(w.id,'default');assert.equal(w.maxConcurrency,7);
    assert.equal(s.tasks.getById('old').workerAssignment,undefined);assert.deepEqual(s.workers.history('default'),[]);
    assert.equal(s.workers.update('default',w.revision,{enabled:false}).enabled,false);
    s.close();s=createSqliteStorage(file,dir);
    assert.equal(s.workers.list().length,1);assert.equal(s.workers.get('default').enabled,false);
  }finally{s.close();}
});

test('atomic assignment claim checks worker revision, capacity, real slot lock, pin and preserved task lineage; history survives retries',t=>{
  const {store:s}=fixture(t), lifecycle=new TaskLifecycleService(s.tasks);let w=s.workers.create(profile({maxConcurrency:6,model:{connectionId:pin.connectionId,model:pin.model}}));
  const a=task('one',{scopeId:'ws:some'}),b=task('two'),c=task('three');
  s.tasks.create(a);s.tasks.create(b);s.tasks.create(c);
  assert.equal(lifecycle.claim(a).claimed,false,'no model path bypass');
  assert.equal(lifecycle.claim(a,{assignment:assignment(w,a,4)}).claimed,false,'requires slot lock');
  assert.ok(acquire(s,a,w,4));const bad={...assignment(w,a,4),workerRevision:999};
  assert.equal(lifecycle.claim(a,{assignment:bad}).claimed,false,'stale revision');
  assert.equal(lifecycle.claim(a,{assignment:{...assignment(w,a,4),model:{...pin,model:'wrong'}}}).claimed,false,'model mismatch');
  const aClaim=lifecycle.claim(a,{assignment:assignment(w,a,4)});
  assert.equal(aClaim.claimed,true);
  assert.equal(s.tasks.getById(a.id).workerAssignment.workerId,w.id);assert.equal(s.tasks.getById(a.id).scopeId,'ws:some');
  assert.equal(lifecycle.claim(a,{assignment:assignment(w,a,4)}).claimed,false,'queued CAS');assert.equal(s.workers.history(w.id).length,1);
  w=s.workers.update(w.id,w.revision,{maxConcurrency:1});assert.ok(w);
  assert.ok(acquire(s,b,w,0));assert.equal(lifecycle.claim(b,{assignment:assignment(w,b,0)}).claimed,false,'shrunk cap includes occupied slot 4');
  lifecycle.requestApproval(a.id,aClaim.attempt.id);s.locks.releaseTaskLocks(a.id);
  assert.equal(lifecycle.claim(b,{assignment:assignment(w,b,0)}).claimed,false,'waiting approval still consumes capacity');
  lifecycle.resumeFromApproval(a.id,aClaim.attempt.id);
  lifecycle.requeueAfterCrash(a.id);assert.equal(s.workers.history(w.id)[0].status,'interrupted');
  const bClaim=lifecycle.claim(b,{assignment:assignment(w,b,0)});
  assert.equal(bClaim.claimed,true);assert.equal(s.workers.openRuns(w.id).length,1);
  const receipt={taskId:b.id,scopeId:'main',status:'done',summary:'Synthetic',finishedAt:new Date().toISOString()};
  lifecycle.complete(b.id,bClaim.attempt.id,receipt);s.locks.releaseTaskLocks(b.id);
  assert.equal(s.workers.history(w.id)[0].status,'done');assert.ok(s.workers.history(w.id)[0].finishedAt);
  assert.ok(acquire(s,a,w,0));assert.equal(lifecycle.claim(a,{assignment:assignment(w,a,0)}).claimed,true);
  assert.equal(s.workers.history(w.id).filter(r=>r.taskId===a.id).length,2);
  w=s.workers.update(w.id,w.revision,{enabled:false});assert.ok(acquire(s,c,w,0)===false);
  assert.equal(lifecycle.claim(c,{assignment:assignment(w,c,0)}).claimed,false);assert.equal(s.workers.openRuns(w.id)[0].taskId,a.id);
  assert.equal(s.workers.update(w.id,w.revision-1,{enabled:true}),null);
  const malformed=task('malformed',{model:{connectionId:'synthetic'}});s.tasks.create(malformed);assert.equal(lifecycle.claim(malformed).claimed,false);
});

test('worker mode matches trusted frozen task metadata only; never supplies privilege',t=>{
  const {store:s}=fixture(t), ro=s.workers.create(profile({mode:'read_only'})), spec=s.workers.create(profile({mode:'specialist'}));
  const general=task('general',{ceiling:{origin:'system',autonomy:'manual'}});
  assert.equal(workerMatchesTask(ro,general),false);
  const read=task('read',{ceiling:{origin:'system',autonomy:'manual',readOnly:true}});assert.equal(workerMatchesTask(ro,read),true);
  assert.equal(workerMatchesTask(ro,{...read,sideEffect:true}),false);
  assert.equal(workerMatchesTask(spec,{...general,payloadJson:JSON.stringify({_model:pin,ephemeralWorker:true,tempRole:'reader'})}),false);
  const specialist=task('specialist',{kind:'temp-worker',ceiling:{origin:'mission',autonomy:'manual',ephemeralWorker:true,denyPlatformWrites:true,tempRole:'reader'}});
  assert.equal(workerMatchesTask(spec,specialist),true);
  assert.equal(workerMatchesTask(spec,{...specialist,capabilityCeiling:{...specialist.capabilityCeiling,tempRole:'writer'}}),false);
});

test('real paired HTTP worker settings and history are owner-only and expose no secrets',async t=>{
  const {store:s,dir}=fixture(t),sessions=new WebSessions(dir,path.join(dir,'sessions')),live=new Set();let changed=0,stopped=false;
  const routes=[createWorkerRoutes({workers:s.workers,connections:()=>[{id:'synthetic',name:'Synthetic',kind:'api',models:['mock'],maxTasks:2,secretName:'secret-hidden'}],activeTaskIds:()=>live,schedulerStopped:()=>stopped,onChanged:()=>changed++})];
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),routes,new EventBus(),{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();t.after(()=>web.stop());const origin='http://127.0.0.1:'+web.getPort();
  const call=(p,method='GET',body,auth={})=>fetch(origin+p,{method,headers:{...auth,...(body===undefined?{}:{Origin:origin,'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const bearer={Authorization:'Bearer '+web.getAuthToken()};
  assert.equal((await call('/api/workers')).status,401);assert.equal((await call('/api/workers','GET',undefined,bearer)).status,403);
  const pair=await call('/api/session/pair','POST',{code:sessions.issue()});assert.equal(pair.status,200);
  const owner={Cookie:pair.headers.get('set-cookie').split(';')[0]};
  const post=(body,auth=owner)=>call('/api/workers','POST',body,auth);
  assert.equal((await post(profile(),bearer)).status,403);assert.equal((await post({...profile(),role:'reader',admin:true})).status,400);
  assert.equal((await post(profile({model:{connectionId:'unknown',model:'mock'}}))).status,400);
  const created=await post(profile({maxConcurrency:1,model:{connectionId:'synthetic',model:'mock'}}));assert.equal(created.status,201);
  const {worker:w}=await created.json(),url='/api/workers/'+w.id;
  assert.equal((await call(url,'PATCH',{expectedRevision:99,enabled:false},owner)).status,409);
  const updated=await call(url,'PATCH',{expectedRevision:w.revision,model:null},owner);assert.equal(updated.status,200);
  assert.equal((await updated.json()).worker.model,undefined);assert.equal(changed,2);
  assert.equal((await call(url+'/runs','GET',undefined,bearer)).status,403);
  const overview=await (await call('/api/workers','GET',undefined,owner)).json();
  assert.doesNotMatch(JSON.stringify(overview),/secret-hidden/);assert.equal(overview.workers.find(p=>p.id===w.id).activeCount,0);
  const worker=s.workers.get(w.id),a=task('live');s.tasks.create(a);assert.ok(acquire(s,a,worker,0));assert.equal(new TaskLifecycleService(s.tasks).claim(a,{assignment:assignment(worker,a,0)}).claimed,true);
  stopped=true;
  let result=await(await call('/api/workers','GET',undefined,owner)).json();
  const unmounted=result.workers.find(p=>p.id===w.id);
  assert.equal(result.schedulerState,'stopped');
  assert.equal(unmounted.activeCount,0,'unmounted DB rows not online');
  assert.equal(unmounted.occupiedCount,1,'durable slot is still occupied');
  assert.equal(unmounted.state,'busy','claim would reject another assignment while this durable slot remains occupied');
  assert.equal(unmounted.unreconciledRuns[0].taskId,a.id);
  assert.equal(unmounted.recentRuns.length,0,'unfinished attempt is not historical completion');
  const unresolved=await (await call(url+'/runs','GET',undefined,owner)).json();
  assert.deepEqual(unresolved.liveRunIds,[]);
  stopped=false;
  live.add(a.id);result=await(await call('/api/workers','GET',undefined,owner)).json();assert.equal(result.workers.find(p=>p.id===w.id).activeCount,1);assert.equal(result.workers.find(p=>p.id===w.id).occupiedCount,1);assert.equal(result.workers.find(p=>p.id===w.id).unreconciledRuns.length,0);assert.equal(result.schedulerState,'running');
  const history=await(await call(url+'/runs','GET',undefined,owner)).json();assert.equal(history.runs[0].taskId,a.id);assert.deepEqual(history.liveRunIds,[history.runs[0].runId]);
});
