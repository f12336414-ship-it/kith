import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {bootP0Harness,withTempWs} from './helpers/p0-harness.mjs';
import {until} from './wait-for.mjs';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {createTaskTimelineRoutes} from '../dist/adapters/channels/web-routes-task-timeline.js';
import {buildTaskTimeline} from '../dist/runtime/tasks/task-timeline.js';

const pin={connectionId:'synthetic',name:'Fixture',model:'model',version:1,source:'default'};
const done=()=>({text:'MODEL PRIVATE OUTPUT\n```kith-result\n'+JSON.stringify({status:'completed',summary:'PRIVATE_MODEL_REPORT'})+'\n```',stopReason:'end_turn',toolCalls:0,durationMs:1});
const profile=name=>({name,role:'General',mode:'general',enabled:true,maxConcurrency:1,model:{connectionId:pin.connectionId,model:pin.model}});
function projection(env,id){const d=env.store.taskTimeline.read(id);return d?buildTaskTimeline(d,{live:env.taskLane.activeTaskIds().has(id),waitingReason:env.taskLane.workerWaitReason(id),trace:env.activity.readTaskTrace(d.task),verifyArtifact:(r,o)=>env.store.artifacts.verifyOwnedArtifact(r,o)}):null;}
async function paired(h,ws){
  const sessions=new WebSessions(ws,path.join(ws,'timeline-sessions'));
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),[h.env.chatTaskRoutes,createTaskTimelineRoutes(id=>projection(h.env,id))],h.env.bus,{port:0,sessions,getHealthStatus:()=>({online:true})});await web.start();
  const origin=`http://127.0.0.1:${web.getPort()}`;
  const req=(method,url,body,headers={})=>fetch(origin+url,{method,headers:{Origin:origin,...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const pair=await req('POST','/api/session/pair',{code:sessions.issue()});assert.equal(pair.status,200);
  const owner={Cookie:pair.headers.get('set-cookie').split(';')[0]},token={Authorization:'Bearer '+web.getAuthToken()};
  const get=async(id,query='')=>{const r=await req('GET','/api/tasks/'+id+'/timeline'+query,undefined,owner);assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');return r.json();};
  return {web,req,owner,token,get};
}

test('real scheduled TaskLane approval and result are traceable via paired private HTTP; duplicate trigger is not a new run and free-form data never leaks',async()=>withTempWs(async ws=>{
  let calls=0;const h=bootP0Harness(ws,{pinModel:()=>pin,engine:{name:'synthetic',async createSession(o){return {sessionId:o.taskId,async prompt(){calls++;
    await o.onPermission({sessionId:o.taskId,toolName:'git_push',kind:'execute',title:'PRIVATE_APPROVAL_TITLE',rawInput:{remote:'origin',branch:'fixture',content:'PRIVATE_APPROVAL_BODY',bcc:['hidden@example.test']},options:[{optionId:'allow',kind:'allow_once',name:'Allow'},{optionId:'deny',kind:'reject_once',name:'Deny'}]});return done();},async cancel(){},async close(){}}}}});
  let ui;
  try{
    const e=h.env;ui=await paired(h,ws);
    e.workstreams.createWorkstream({slug:'timeline-goal',title:'Timeline goal',autonomy:'full',goal:'Synthetic evidence'});
    e.store.monitors.upsertPlan({id:'timeline-schedule',slug:'timeline-goal',name:'Daily',target:'Synthetic task',kind:'scheduled_task',eventType:'schedule.due',platform:'general',intervalSec:86400,scheduleLocalTime:'08:30',scheduleTimeZone:'Asia/Shanghai',nextRunAt:'2026-12-28T00:30:00.000Z'});
    assert.equal(await e.runtime.tickMonitors(Date.parse('2026-12-28T00:31:00Z')),1);
    await until(()=>e.store.approvals.listPending().length===1);
    const a=e.store.approvals.listPending()[0],id=a.taskId;
    assert.match(a.rawInputJson,/PRIVATE_APPROVAL_BODY/);
    assert.equal((await ui.req('GET','/api/tasks/'+id+'/timeline',undefined,ui.token)).status,403);
    const missing=await ui.req('GET','/api/tasks/not-retained/timeline',undefined,ui.owner);assert.equal(missing.status,404);
    const live=await ui.get(id,'?scopeId=ws:foreign');assert.equal(live.task.goalId,'ws:timeline-goal');assert.equal(live.task.scopeId,'ws:timeline-goal');assert.equal(live.task.live,true);assert.equal(live.task.status,'waiting_approval');assert.equal(live.task.worker.id,'default');
    assert.equal(live.task.result.verification,'pending');
    for(const kind of ['trigger','queued','assigned','approval','status'])assert.ok(live.entries.some(x=>x.kind===kind),kind);
    assert.equal(live.entries.find(x=>x.kind==='approval').at,new Date(a.createdAt).toISOString());
    assert.doesNotMatch(JSON.stringify(live),/PRIVATE_APPROVAL|hidden@example|PRIVATE_MODEL|rawInputJson|connectionId|credential/);
    assert.equal(await e.runtime.tickMonitors(Date.parse('2026-12-28T00:31:00Z')),0);
    const approve=await ui.req('POST','/api/approvals/'+a.id+'/resolve',{decision:'approved'},ui.owner);assert.equal(approve.status,200);
    await until(()=>e.store.tasks.getById(id).receipt&&e.taskLane.activeRunCount()===0);
    const finished=await ui.get(id);assert.equal(calls,1);assert.equal(finished.task.live,false);assert.equal(finished.task.status,'done');assert.equal(finished.task.result.verification,'receipt_only');
    assert.equal(finished.entries.filter(x=>x.kind==='trigger').length,1);assert.ok(finished.entries.some(x=>x.kind==='approval'&&x.status==='approved'));
    assert.ok(finished.entries.some(x=>x.kind==='result'&&x.at));assert.equal(finished.task.result.finishedAt,e.store.tasks.getById(id).receipt.finishedAt);
    assert.doesNotMatch(JSON.stringify(finished),/PRIVATE_APPROVAL|hidden@example|PRIVATE_MODEL|rawInputJson|connectionId|credential/);
    await h.reopen();const reopened=await ui.get(id);assert.deepEqual(reopened.entries,finished.entries);assert.equal(reopened.task.live,false);assert.equal(calls,1);
    // Even a corrupted/cross-scope ledger binding cannot expose or establish evidence for this task.
    h.env.store.actions.reserve({id:'mismatch-fixture',taskId:id,scopeId:'ws:foreign',platform:'x',account:'foreign-secret@example.test',actionType:'reply',contentHash:'foreign hash',title:'FOREIGN_PRIVATE_LEDGER'});
    const corrupted=await ui.get(id);assert.equal(corrupted.task.result.verification,'needs_review');assert.doesNotMatch(JSON.stringify(corrupted),/foreign-secret|FOREIGN_PRIVATE_LEDGER/);
  }finally{await ui?.web.stop();await h.close();}
}));

test('actual safe interrupted task reclaims a different Worker on reopen; historic executor identity and interrupted record survive',async()=>withTempWs(async ws=>{
  const release=Promise.withResolvers();let calls=0;
  const h=bootP0Harness(ws,{pinModel:()=>pin,onPrompt:async()=>{if(++calls===1)await release.promise;return done();}});let ui;
  try{
    let e=h.env;ui=await paired(h,ws);const first=e.tasks.dispatchTask({kind:'agent-job',title:'Recoverable',payload:{},sideEffect:false}).task;
    await until(()=>calls===1);const before=await ui.get(first.id);assert.equal(before.task.worker.id,'default');
    const d=e.store.workers.get('default');e.store.workers.update(d.id,d.revision,{enabled:false});const second=e.store.workers.create(profile('Replacement'));
    const restart=h.reopen();release.resolve();e=await restart;
    await until(()=>calls===2&&e.taskLane.activeRunCount()===0);
    const after=await ui.get(first.id);assert.equal(after.task.worker.id,second.id);assert.equal(after.task.result.verification,'receipt_only');
    assert.deepEqual(new Set(after.entries.filter(x=>x.kind==='assigned').map(x=>x.worker.id)),new Set([d.id,second.id]));
    assert.ok(after.entries.some(x=>x.status==='interrupted'&&x.worker.id===d.id&&x.at));
    assert.equal(after.entries.filter(x=>x.kind==='queued').length,1);
    e=await h.reopen();assert.deepEqual((await ui.get(first.id)).entries,after.entries);assert.equal(calls,2);
  }finally{release.resolve();await ui?.web.stop();await h.close();}
}));

test('legacy task without real worker or completion receipt preserves unknown times and never fabricates success',async()=>withTempWs(async ws=>{
  const h=bootP0Harness(ws,{recoverOnBoot:false});let ui;
  try{ui=await paired(h,ws);const e=h.env,t={id:'legacy_no_receipt',scopeId:'main',kind:'agent-job',title:'Legacy',queueProfile:'fast',status:'done',idempotencyKey:'legacy-fixture',sideEffect:false,payloadJson:'{}',createdAt:'2026-01-01T01:00:00.000Z',updatedAt:'2026-01-01T02:00:00.000Z'};e.store.tasks.create(t);
    const v=await ui.get(t.id);assert.equal(v.task.result.verification,'needs_review');assert.equal(v.task.worker,undefined);assert.ok(!v.entries.some(x=>x.kind==='assigned'||x.kind==='started'));
    assert.equal(v.entries.find(x=>x.kind==='trigger').at,undefined);assert.equal(v.entries.find(x=>x.kind==='result').at,undefined);
    assert.equal(v.entries.find(x=>x.kind==='queued').at,t.createdAt);
  }finally{await ui?.web.stop();await h.close();}
}));
