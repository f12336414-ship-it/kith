import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bootP0Harness, withTempWs } from './helpers/p0-harness.mjs';
import { until } from './wait-for.mjs';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { createWorkerRoutes } from '../dist/adapters/channels/web-routes-workers.js';
import { createGoalRoutes } from '../dist/adapters/channels/web-routes-goals.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { buildGoalOverview } from '../dist/runtime/workstreams/goal-overview.js';
import { modelAdmission } from '../dist/runtime/model-routing.js';

const pin={connectionId:'synthetic',name:'Synthetic',model:'fixture',version:1,source:'default'};
const connection={id:pin.connectionId,name:pin.name,kind:'acp',models:[pin.model],maxTasks:4,version:1,httpMcp:true};
const report=(summary='completed local fixture')=>({text:summary+'\n```kith-result\n'+JSON.stringify({status:'completed',summary})+'\n```',stopReason:'end_turn',toolCalls:0,durationMs:1});
const profile=(name,mode='general',role='general')=>({name,mode,role,enabled:true,maxConcurrency:1,model:{connectionId:pin.connectionId,model:pin.model}});

async function uiFor(h,ws){
  const sessions=new WebSessions(ws,path.join(ws,'worker-test-sessions'));
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),[
    createWorkerRoutes({workers:h.env.store.workers,connections:()=>[connection],activeTaskIds:()=>h.env.taskLane.activeTaskIds(),onChanged:()=>h.env.taskLane.kick()}),
    createGoalRoutes(()=>buildGoalOverview(h.env.workstreams.listWorkstreams(),[],{task:id=>h.env.store.tasks.getById(id),waitingReason:id=>h.env.taskLane.workerWaitReason(id)})),
    createKnowledgeRoutes({memory:{},skills:{},artifacts:{},workstreams:{listWorkstreams:()=>h.env.workstreams.listWorkstreams(),getWorkstreamDetail:s=>h.env.workstreams.getWorkstreamDetail(s),createWorkstream:i=>h.env.workstreams.createWorkstream(i),triggerWorkstream:(s,n,a)=>h.env.runtime.triggerStep(s,{source:'user',actor:'user',summary:n??'',autonomyLimit:a})}}),
  ],h.env.bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();const origin='http://127.0.0.1:'+web.getPort();
  const request=(method,url,body,headers={})=>fetch(origin+url,{method,headers:{Origin:origin,...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const pair=await request('POST','/api/session/pair',{code:sessions.issue()});assert.equal(pair.status,200);
  const cookie={Cookie:pair.headers.get('set-cookie').split(';')[0]};
  async function call(method,url,body){const r=await request(method,url,body,cookie);const json=await r.json();assert.ok(r.ok,r.status+' '+JSON.stringify(json));return json;}
  return {web,call,request,bearer:{Authorization:'Bearer '+web.getAuthToken()},workers:async()=> (await call('GET','/api/workers')).workers,goals:async()=> (await call('GET','/api/goals')).goals};
}

// Real paired HTTP, SQLite, TaskLane, goal trigger and per-task MCP. Only model responses are synthetic.
test('two independent long-lived goals share a capacity-limited worker, never scope or history; later run can use another worker',async()=>{
  await withTempWs(async ws=>{
    const prompts=[], releaseA=Promise.withResolvers(), releaseB=Promise.withResolvers();
    const h=bootP0Harness(ws,{pinModel:()=>pin,admission:(t,a)=>modelAdmission({connections:[connection]},t,a),onPrompt:async({taskId,scopeId,text})=>{
      prompts.push({taskId,scopeId,text});if(prompts.length===1)await releaseA.promise;if(prompts.length===2)await releaseB.promise;return report('Verified local deliverable '+scopeId);
    }});let ui,mcp,client;
    try{
      const e=h.env;ui=await uiFor(h,ws);
      assert.equal((await ui.request('POST','/api/workers',profile('Unauthorized'),ui.bearer)).status,403);
      const original=(await ui.workers()).find(x=>x.id==='default');
      await ui.call('PATCH','/api/workers/default',{expectedRevision:original.revision,enabled:false});
      const {worker:w1}=await ui.call('POST','/api/workers',profile('Reusable A'));
      for(const [slug,goal] of [['x-feed','PRIVATE_X_GOAL'],['email-ops','PRIVATE_EMAIL_GOAL']])await ui.call('POST','/api/workstreams',{slug,title:slug,goal,nextStep:'Read and report '+slug,autonomy:'draft'});
      await ui.call('POST','/api/workstreams/x-feed/trigger',{note:'Read and report x-feed'});await until(()=>prompts.length===1);
      const a=prompts[0].taskId;
      await ui.call('POST','/api/workstreams/email-ops/trigger',{note:'Read and report email-ops'});
      const b=e.store.tasks.listActive().find(t=>t.scopeId==='ws:email-ops');assert.equal(b.status,'queued');assert.equal(b.workerAssignment,undefined);
      assert.equal(e.taskLane.workerWaitReason(b.id),'worker_capacity');
      const work=(await ui.workers()).find(x=>x.id===w1.id);assert.equal(work.activeCount,1);assert.equal(work.state,'busy');assert.equal(work.runs[0].taskId,a);
      const goals=await ui.goals();assert.equal(goals.find(g=>g.id==='ws:x-feed').current.worker.id,w1.id);assert.equal(goals.find(g=>g.id==='ws:email-ops').current.waitingReason,'worker_capacity');
      // Ledger entries of another goal remain private even if the same reusable worker could later execute it.
      const reserved=e.actionGuard.reserve({taskId:b.id,scopeId:b.scopeId,platform:'csdn',account:'fixture',actionType:'draft',targetKey:'fixture-private',content:'PRIVATE_OTHER_LEDGER'});
      assert.equal(reserved.allowed,true);e.actionGuard.finish({actionId:reserved.actionId,status:'confirmed',externalId:'fixture-draft'}, {taskId:b.id,scopeId:b.scopeId},'reserved','adapter');
      mcp=new KithMcpServer(e.specs);await mcp.start();const conf=mcp.getMcpServerConfig('task',{taskId:a});client=new Client({name:'pool-test',version:'1'});
      await client.connect(new StreamableHTTPClientTransport(new URL(conf.url),{requestInit:{headers:{Authorization:conf.headers[0].value}}}));
      const denied=await client.callTool({name:'kith_inspect_task',arguments:{taskId:b.id}});assert.equal(denied.isError,true);assert.match(JSON.stringify(denied),/本目标|自身/);
      const own=await client.callTool({name:'kith_inspect_task',arguments:{taskId:a}});assert.equal(own.isError??false,false);
      e.mem.upsertLesson({scope:'ws:email-ops',summary:'POOLTEST other secret',detail:'OTHER_GOAL_PRIVATE_LESSON'});
      e.mem.upsertLesson({scope:'ws:x-feed',summary:'POOLTEST own unit',detail:'OWN_GOAL_VISIBLE_LESSON'});
      const memory=await client.callTool({name:'kith_memory_search',arguments:{query:'POOLTEST',limit:8}});
      assert.equal(memory.isError??false,false);assert.match(JSON.stringify(memory),/OWN_GOAL_VISIBLE_LESSON/);assert.doesNotMatch(JSON.stringify(memory),/OTHER_GOAL_PRIVATE_LESSON/);
      for(const tool of ['kith_mission_status','kith_monitor_plan_list','kith_subscription_list'])assert.ok(!(await client.listTools()).tools.some(t=>t.name===tool));
      const ledger=await client.callTool({name:'kith_action_list',arguments:{limit:20}});assert.equal(ledger.isError??false,false);assert.doesNotMatch(JSON.stringify(ledger),/fixture-draft|fixture-private|PRIVATE_OTHER_LEDGER/);
      releaseA.resolve();await until(()=>prompts.length===2);assert.equal(e.store.tasks.getById(b.id).workerAssignment.workerId,w1.id);
      assert.equal(e.store.tasks.getById(a).scopeId,'ws:x-feed');assert.equal(e.store.tasks.getById(b.id).scopeId,'ws:email-ops');
      assert.doesNotMatch(prompts[0].text,/PRIVATE_EMAIL_GOAL|Read and report email-ops/);assert.doesNotMatch(prompts[1].text,/PRIVATE_X_GOAL|Read and report x-feed/);
      releaseB.resolve();await until(()=>e.taskLane.activeRunCount()===0);
      const recent=(await ui.workers()).find(x=>x.id===w1.id);assert.equal(recent.activeCount,0);assert.equal(recent.state,'available');assert.equal(recent.recentRuns.length,2);
      await ui.call('PATCH','/api/workers/'+w1.id,{expectedRevision:w1.revision,enabled:false});
      const {worker:w2}=await ui.call('POST','/api/workers',profile('Replacement A'));
      await ui.call('POST','/api/workstreams/x-feed/trigger',{note:'Read and report x-feed'});await until(()=>prompts.length===3&&e.taskLane.activeRunCount()===0);
      const c=e.store.tasks.getById(prompts[2].taskId);assert.equal(c.workerAssignment.workerId,w2.id);assert.equal(c.scopeId,'ws:x-feed');
      assert.equal(e.workstreams.getWorkstream('x-feed').goalReceiptCount,2);
      assert.equal(e.store.tasks.getById(a).workerAssignment.workerId,w1.id);
    }finally{releaseA.resolve();releaseB.resolve();await client?.close();await mcp?.stop();await ui?.web.stop();await h.close();}
  });
});

test('incompatible workers do not claim, queued task survives restart, profile activation drains existing queue with frozen model and scope',async()=>{
  await withTempWs(async ws=>{
    const prompts=[];const h=bootP0Harness(ws,{pinModel:()=>pin,onPrompt:({taskId,scopeId})=>{prompts.push({taskId,scopeId});return report();}});
    try{
      let e=h.env;const d=e.store.workers.get('default');e.store.workers.update('default',d.revision,{enabled:false});
      e.store.workers.create(profile('read-only only','read_only'));
      e.store.workers.create({...profile('different connection'),model:{connectionId:'another',model:'fixture'}});
      e.workstreams.createWorkstream({slug:'csdn-job',title:'CSDN',nextStep:'Prepare fixture',autonomy:'draft'});
      const task=e.runtime.triggerStep('csdn-job',{source:'user',actor:'user',summary:'Prepare fixture'}).task;
      assert.equal(e.store.tasks.getById(task.id).status,'queued');assert.equal(e.taskLane.workerWaitReason(task.id),'worker_unconfigured');assert.equal(prompts.length,0);
      await h.reopen();e=h.env;assert.equal(e.store.tasks.getById(task.id).status,'queued');assert.equal(e.taskLane.workerWaitReason(task.id),'worker_unconfigured');
      const worker=e.store.workers.create(profile('matching'));e.taskLane.kick();await until(()=>prompts.length===1&&e.taskLane.activeRunCount()===0);
      const settled=e.store.tasks.getById(task.id);assert.equal(settled.workerAssignment.workerId,worker.id);assert.deepEqual(settled.workerAssignment.model,pin);assert.equal(settled.scopeId,'ws:csdn-job');
      assert.equal(e.store.workers.history(worker.id).length,1);assert.equal(e.workstreams.getWorkstream('csdn-job').goalReceiptCount,1);
    }finally{await h.close();}
  });
});
