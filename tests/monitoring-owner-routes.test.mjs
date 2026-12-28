import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {createMonitoringRoutes} from '../dist/adapters/channels/web-routes-monitoring.js';
import {createKnowledgeRoutes} from '../dist/adapters/channels/web-routes-knowledge.js';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {EventBus} from '../dist/kernel/event-bus.js';

test('Real paired owner alone can mutate monitor plans, subscriptions and manual event settlements; bearer keeps reads and event ingestion',async t=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-monitor-owner-'));
  const store=createSqliteStorage(path.join(ws,'state.sqlite'),ws);
  const bus=new EventBus(),sessions=new WebSessions(ws,path.join(ws,'sessions'));
  let runCount=0,ingestCount=0;const requeues=[];
  const monitoring=createMonitoringRoutes({monitors:store.monitors,subscriptions:store.subscriptions,events:store.events,
    getDetail:slug=>({workstream:{slug,businessHealth:[]}}),runPlanNow:async id=>{runCount++;return {plan:store.monitors.getPlan(id),inserted:0,deduplicated:0};},
    onEventRequeued:slug=>requeues.push(slug)});
  const knowledge=createKnowledgeRoutes({memory:{},skills:{},artifacts:{},workstreams:{
    ingestWorkstreamEvent:(slug,event)=>{ingestCount++;return {accepted:true,deduplicated:false};},
  }});
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),[monitoring,knowledge],bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();t.after(async()=>{await web.stop();store.close();fs.rmSync(ws,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+web.getPort();
  async function call(method,url,headers={},body) {
    const r=await fetch(origin+url,{method,headers:{...headers,...(method==='GET'?{}:{Origin:origin,'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:r.status,body:await r.json(),cookie:r.headers.get('set-cookie')};
  }
  const pair=await call('POST','/api/session/pair',{}, {code:sessions.issue()});assert.equal(pair.status,200);
  const owner={Cookie:pair.cookie.split(';')[0]},program={Authorization:'Bearer '+web.getAuthToken()};
  const planPath='/api/workstreams/blog/plans',subPath='/api/workstreams/blog/subscriptions';
  const inPlan={name:'Synthetic monitor',platform:'csdn',kind:'l2_script',target:'monitors/example.mjs',eventType:'comment.new',intervalSec:300};
  const inSub={source:'email',eventType:'comment.new',platform:'csdn'};
  const plan=store.monitors.upsertPlan({...inPlan,slug:'blog'});
  const sub=store.subscriptions.upsertSubscription({...inSub,targetSlug:'blog'});
  const ev=store.events.ingest({source:'monitor',sourceAccount:'synthetic',eventType:'comment.new',rawEventId:'fixture',targetSlug:'blog',title:'Fixture',summary:'Synthetic',priority:1,payload:{}}).record;
  store.events.markDispatched([ev.id],'task_fixture');store.events.resolveByIds([ev.id],'needs_check','verify first');
  const resolve='/api/workstreams/blog/events/'+ev.id+'/resolve';
  const denied=[
    ['POST',planPath,inPlan],['POST',planPath+'/'+plan.id+'/run',{}],['PATCH',planPath+'/'+plan.id,{status:'paused'}],
    ['DELETE',planPath+'/'+plan.id,undefined],['POST',subPath,{...inSub,enabled:false,id:sub.id}],
    ['DELETE',subPath+'/'+sub.id,undefined],['POST',resolve,{decision:'verified'}],
  ];
  for(const [method,url,body] of denied) assert.equal((await call(method,url,program,body)).status,403,method+' '+url);
  assert.equal(runCount,0);assert.equal(store.monitors.getPlan(plan.id).status,'active');assert.equal(store.monitors.listPlans('blog').length,1);
  assert.equal(store.subscriptions.listSubscriptions('blog')[0].enabled,true);
  assert.equal(store.events.listBySlug('blog')[0].status,'needs_check');assert.equal(requeues.length,0);
  assert.equal((await call('GET','/api/workstreams/blog/monitoring',program)).status,200);
  assert.equal((await call('GET','/api/monitoring/audit?slug=blog',program)).status,200);
  assert.equal((await call('POST','/api/workstreams/blog/events',program,{summary:'synthetic event'})).status,200);assert.equal(ingestCount,1);
  // Real paired browser owner retains every management operation and existing validation.
  assert.equal((await call('POST',planPath,owner,{...inPlan,kind:'invalid'})).status,400);
  const added=await call('POST',planPath,owner,{...inPlan,name:'Another monitor'});assert.equal(added.status,200);
  assert.equal((await call('POST',planPath+'/'+plan.id+'/run',owner,{})).status,200);assert.equal(runCount,1);
  assert.equal((await call('PATCH',planPath+'/'+plan.id,owner,{status:'paused'})).status,200);assert.equal(store.monitors.getPlan(plan.id).status,'paused');
  assert.equal((await call('DELETE',planPath+'/'+plan.id,owner)).status,200);assert.equal(store.monitors.getPlan(plan.id),null);
  const edited=await call('POST',subPath,owner,{...inSub,id:sub.id,enabled:false});assert.equal(edited.status,200);assert.equal(edited.body.subscription.enabled,false);
  assert.equal((await call('DELETE','/api/workstreams/other/subscriptions/'+sub.id,owner)).body.deleted,false);
  assert.equal(store.subscriptions.listSubscriptions('blog').length,1);
  assert.equal((await call('DELETE',subPath+'/'+sub.id,owner)).body.deleted,true);
  assert.equal((await call('POST',resolve,owner,{decision:'queued'})).status,200);assert.deepEqual(requeues,['blog']);
  assert.equal(store.events.listBySlug('blog')[0].status,'queued');
});
