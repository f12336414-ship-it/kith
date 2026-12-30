import {decideTaskPermission} from '../dist/runtime/permissions/permission-policy.js';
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
    createWorkerRoutes({workers:h.env.store.workers,connections:()=>[connection],activeTaskIds:()=>h.env.taskLane.activeTaskIds(),schedulerStopped:()=>h.env.taskLane.isStopped(),onChanged:()=>h.env.taskLane.kick()}),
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
      for(const [id,scopeId,content] of [['synthetic-a','ws:x-feed','POOLQUERY OWN_CONTEXT_ONLY'],['synthetic-b','ws:email-ops','POOLQUERY FOREIGN_CONTEXT_SECRET'],['synthetic-main','main','POOLQUERY MAIN_PRIVATE_CONTEXT']])e.store.messages.append({id,scopeId,sessionId:'fixture',role:'user',content,createdAt:new Date().toISOString()},content);
      for(const arguments_ of [{query:'POOLQUERY',allScopes:true},{query:'POOLQUERY',scopeId:'ws:email-ops'}]){
        const deniedSearch=await client.callTool({name:'kith_context_search',arguments:arguments_});assert.equal(deniedSearch.isError,true);assert.doesNotMatch(JSON.stringify(deniedSearch),/FOREIGN_CONTEXT_SECRET|MAIN_PRIVATE_CONTEXT/);
      }
      const ownContext=await client.callTool({name:'kith_context_search',arguments:{query:'POOLQUERY'}});assert.equal(ownContext.isError??false,false);assert.match(JSON.stringify(ownContext),/OWN_CONTEXT_ONLY/);assert.doesNotMatch(JSON.stringify(ownContext),/FOREIGN_CONTEXT_SECRET|MAIN_PRIVATE_CONTEXT/);
      const forgedExpand=await client.callTool({name:'kith_context_expand',arguments:{messageId:'synthetic-b',scopeId:'ws:email-ops'}});assert.equal(forgedExpand.isError,true);
      const missExpand=await client.callTool({name:'kith_context_expand',arguments:{messageId:'synthetic-b'}});assert.match(JSON.stringify(missExpand),/found.*false/);assert.doesNotMatch(JSON.stringify(missExpand),/FOREIGN_CONTEXT_SECRET/);
      const ownExpand=await client.callTool({name:'kith_context_expand',arguments:{messageId:'synthetic-a',around:5}});assert.match(JSON.stringify(ownExpand),/OWN_CONTEXT_ONLY/);assert.doesNotMatch(JSON.stringify(ownExpand),/FOREIGN_CONTEXT_SECRET|MAIN_PRIVATE_CONTEXT/);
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

test('waiting for one exact approval keeps worker capacity occupied after release of ordinary locks',async()=>{
  await withTempWs(async ws=>{
    let prompts=0;
    const h=bootP0Harness(ws,{pinModel:()=>pin,engine:{name:'synthetic',async createSession(o){return {sessionId:o.taskId,async prompt(){
      if(++prompts===1)await o.onPermission({sessionId:o.taskId,toolName:'git_push',kind:'execute',title:'Synthetic approval',rawInput:{remote:'origin',branch:'fixture'},options:[{optionId:'a',kind:'allow_once',name:'Allow'},{optionId:'d',kind:'reject_once',name:'Reject'}]});
      return report();},async cancel(){},async close(){}}}}});
    try{
      const e=h.env,d=e.store.workers.get('default');e.store.workers.update('default',d.revision,{maxConcurrency:1});
      const a=e.tasks.dispatchTask({kind:'agent-job',title:'first',payload:{},resourceKeys:['shared-fixture'],sideEffect:true}).task;
      await until(()=>e.store.approvals.listPending().length===1);
      assert.equal(e.store.tasks.getById(a.id).status,'waiting_approval');assert.equal(e.store.locks.listActive().length,0);
      const b=e.tasks.dispatchTask({kind:'agent-job',title:'second',payload:{},resourceKeys:['shared-fixture']}).task;
      assert.equal(e.store.tasks.getById(b.id).status,'queued');assert.equal(e.taskLane.workerWaitReason(b.id),'worker_capacity');assert.equal(prompts,1);
      await e.taskLane.resolveApproval(e.store.approvals.listPending()[0].id,'denied');
      await until(()=>prompts===2&&e.taskLane.activeRunCount()===0);
      assert.equal(e.store.tasks.getById(b.id).workerAssignment.workerId,'default');assert.equal(e.store.workers.history('default').length,2);
    }finally{await h.close();}
  });
});

test('actual interrupted safe execution can change compatible worker on restart; started effect remains for review, never replayed',async()=>{
  for(const startedEffect of [false,true])await withTempWs(async ws=>{
    const release=Promise.withResolvers();let calls=0;
    const h=bootP0Harness(ws,{pinModel:()=>pin,onPrompt:async()=>{if(++calls===1)await release.promise;return report();}});
    try{
      let e=h.env;const task=e.tasks.dispatchTask({kind:'agent-job',title:'interruption fixture',payload:{},sideEffect:startedEffect}).task;
      await until(()=>calls===1);const old=e.store.tasks.getById(task.id).workerAssignment;
      if(startedEffect)e.store.tasks.markSideEffect(task.id);
      const d=e.store.workers.get('default');e.store.workers.update('default',d.revision,{enabled:false});
      const next=e.store.workers.create(profile('compatible replacement'));
      const reopened=h.reopen();release.resolve();await reopened;e=h.env;
      if(startedEffect){assert.equal(e.store.tasks.getById(task.id).status,'needs_human_check');assert.equal(calls,1);assert.equal(e.store.workers.history(next.id).length,0);}
      else{await until(()=>calls===2&&e.taskLane.activeRunCount()===0);const r=e.store.tasks.getById(task.id);assert.equal(r.status,'done');assert.equal(r.workerAssignment.workerId,next.id);assert.deepEqual(r.workerAssignment.model,pin);assert.equal(e.store.workers.history(old.workerId)[0].status,'interrupted');assert.equal(e.store.workers.history(next.id).length,1);}
    }finally{release.resolve();await h.close();}
  });
});


test('scoped task native reads and direct shell paths cannot open host-managed goal memory; source code remains distinct',()=>{
  const ctx={scopeId:'ws:alpha',planWorker:true,workspaceDir:'/fixture/workspace',cwd:'/fixture/workspace'};
  const read=p=>({toolName:'read_file',kind:'read',title:'Read',rawInput:{path:p},options:[]});
  assert.equal(decideTaskPermission(read('memory/projects/beta.md'),ctx).decision,'deny');
  assert.equal(decideTaskPermission({toolName:'run_command',kind:'execute',title:'cat',rawInput:{command:'cat memory/projects/beta.md'},options:[]},ctx).decision,'deny');
  assert.equal(decideTaskPermission(read('src/runtime/memory/implementation.ts'),ctx).decision,'allow');
  assert.equal(decideTaskPermission(read('sandbox/alias.md'),{...ctx,canonicalizePath:p=>p.endsWith('alias.md')?'/fixture/workspace/memory/projects/beta.md':p}).decision,'deny');
});
