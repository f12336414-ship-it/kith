import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {bootP0Harness,withTempWs} from './helpers/p0-harness.mjs';
import {until} from './wait-for.mjs';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {createKnowledgeRoutes} from '../dist/adapters/channels/web-routes-knowledge.js';
import {createTaskTimelineRoutes} from '../dist/adapters/channels/web-routes-task-timeline.js';
import {buildTaskTimeline} from '../dist/runtime/tasks/task-timeline.js';

const pin={connectionId:'synthetic',name:'Fixture',model:'model',version:1,source:'default'};
const done=()=>({text:'MODEL PRIVATE OUTPUT\n```kith-result\n'+JSON.stringify({status:'completed',summary:'PRIVATE_MODEL_REPORT'})+'\n```',stopReason:'end_turn',toolCalls:0,durationMs:1});
const profile=name=>({name,role:'General',mode:'general',enabled:true,maxConcurrency:1,model:{connectionId:pin.connectionId,model:pin.model}});
function projection(env,id){const d=env.store.taskTimeline.read(id);return d?buildTaskTimeline(d,{live:env.taskLane.activeTaskIds().has(id),waitingReason:env.taskLane.workerWaitReason(id),trace:env.activity.readTaskTrace(d.task),verifyArtifact:(r,o)=>env.store.artifacts.verifyOwnedArtifact(r,o)}):null;}
async function paired(h,ws){
  const sessions=new WebSessions(ws,path.join(ws,'timeline-sessions'));
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),[h.env.chatTaskRoutes,createTaskTimelineRoutes(id=>projection(h.env,id)),createKnowledgeRoutes({memory:h.env.mem,skills:{listSkills:()=>[]},artifacts:h.env.store.artifacts,workstreams:h.env.workstreams})],h.env.bus,{port:0,sessions,getHealthStatus:()=>({online:true})});await web.start();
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

test('real terminal trace cannot leak through public artifact text/binary/range, aliases, listing, or live task events',async()=>withTempWs(async ws=>{
  const marker='SYNTHETIC_PRIVATE_TRACE_THOUGHT_REVIEW_ONLY';
  const toolMarker='SYNTHETIC_PRIVATE_TOOL_DETAIL_ONLY';
  const h=bootP0Harness(ws,{pinModel:()=>pin,engine:{name:'synthetic',async createSession(o){
    return {sessionId:o.taskId,async prompt(_text,cb){cb.onThoughtDelta(marker);cb.onToolUpdate('fixture',toolMarker,'completed');return done();},async cancel(){},async close(){}};
  }}});let ui,reader;
  try {
    const e=h.env;ui=await paired(h,ws);
    e.workstreams.createWorkstream({slug:'private-trace',title:'Trace protection',autonomy:'full',goal:'Synthetic local check'});
    e.store.monitors.upsertPlan({id:'private-trace-schedule',slug:'private-trace',name:'Scheduled',target:'Synthetic local check',kind:'scheduled_task',eventType:'schedule.due',platform:'general',intervalSec:86400,scheduleLocalTime:'08:30',scheduleTimeZone:'Asia/Shanghai',nextRunAt:'2026-12-28T00:30:00.000Z'});
    const sse=await ui.req('GET','/api/events',undefined,ui.token);assert.equal(sse.status,200);reader=sse.body.getReader();
    const events=(async()=>{let buf='';for(let i=0;i<100&&!buf.includes('event: task.completed');i++){const {done,value}=await reader.read();if(done)break;buf+=Buffer.from(value).toString('utf8');}return buf;})();
    await e.runtime.tickMonitors(Date.parse('2026-12-28T00:31:00Z'));
    const wire=await Promise.race([events,new Promise((_,reject)=>setTimeout(()=>reject(Error('SSE receipt timeout')),5000).unref())]);
    const id=e.store.tasks.list(10).find(t=>t.scopeId==='ws:private-trace').id;
    await until(()=>e.store.tasks.getById(id).receipt&&e.taskLane.activeRunCount()===0);
    assert.match(wire,/event: task.progress/);assert.ok(!wire.includes(marker));assert.ok(!wire.includes(toolMarker));
    assert.ok(!JSON.stringify(e.activity.listForSlug('private-trace')).includes(marker));assert.ok(!JSON.stringify(e.activity.listForSlug('private-trace')).includes(toolMarker));
    const month=e.store.tasks.getById(id).updatedAt.slice(0,7),dir='artifacts/'+month+'/'+id,trace=dir+'/trace.json';
    assert.match(e.store.artifacts.readArtifact(trace,{includeDiagnostics:true}),new RegExp(marker));
    assert.equal(e.store.artifacts.readArtifact(trace),null);assert.equal(e.store.artifacts.readArtifactBinary(trace),null);
    assert.equal(e.store.artifacts.hashArtifact(trace),null);assert.equal(e.store.artifacts.inspectArtifact(trace),null);
    assert.equal(e.store.artifacts.verifyOwnedArtifact(trace,{taskId:id}),false);
    const report=e.store.artifacts.offloadArtifact(id,'report.md','Ordinary deliverable');
    fs.symlinkSync(path.join(ws,trace),path.join(ws,dir,'trace-copy.md'));
    fs.symlinkSync(path.join(ws,dir),path.join(ws,'artifacts','trace-directory-alias'),'dir');
    const requested=[trace,'/'+trace,dir+'/../'+id+'/trace.json',dir+'/./trace.json',trace.replaceAll('/','\\'),dir+'/trace-copy.md','artifacts/trace-directory-alias/trace.json'];
    const query=(p,suffix='')=>'/api/artifacts?path='+encodeURIComponent(p)+suffix;
    for(const p of requested)for(const suffix of ['','&raw=1','&raw=1&includeDiagnostics=true']){
      const r=await ui.req('GET',query(p,suffix),undefined,{...ui.token,Range:'bytes=0-500'});
      assert.equal(r.status,404,p+suffix);const body=await r.text();assert.ok(!body.includes(marker));assert.ok(!body.includes(toolMarker));
    }
    // A worker-created link with a benign extension must not be served even to a paired user.
    assert.equal((await ui.req('GET',query(dir+'/trace-copy.md'),undefined,ui.owner)).status,404);
    assert.equal((await ui.req('GET',query('artifacts/trace-directory-alias/trace.json','&raw=1'),undefined,ui.owner)).status,404);
    const legit=await ui.req('GET',query(report),undefined,ui.token);assert.equal(legit.status,200);assert.equal((await legit.json()).content,'Ordinary deliverable');
    const raw=await ui.req('GET',query(report,'&raw=1'),undefined,{...ui.token,Range:'bytes=0-7'});assert.equal(raw.status,206);assert.equal(await raw.text(),'Ordinary');
    const owner=await ui.req('GET',query(trace),undefined,ui.owner);assert.equal(owner.status,200);assert.equal(owner.headers.get('cache-control'),'no-store');assert.match((await owner.json()).content,new RegExp(marker));
    const ownerRaw=await ui.req('GET',query(trace,'&raw=1'),undefined,ui.owner);assert.equal(ownerRaw.status,200);assert.match(await ownerRaw.text(),new RegExp(marker));
    // Even the store-level raw view refuses hard-linked files (whether requested by owner or program).
    const hard=path.join(ws,dir,'hard-copy.txt');fs.linkSync(path.join(ws,trace),hard);
    try{for(const p of [trace,dir+'/hard-copy.txt'])assert.equal((await ui.req('GET',query(p,'&raw=1'),undefined,ui.owner)).status,404);}finally{fs.unlinkSync(hard);}
    const listing=e.store.artifacts.listScopedArtifacts({explicitDir:dir,extraRelPaths:[trace,dir+'/trace-copy.md','artifacts/trace-directory-alias/trace.json']});
    assert.ok(listing.some(x=>x.name==='report.md'));assert.ok(listing.every(x=>!x.name.includes('trace')&&!x.name.includes('copy')));
    assert.ok(!e.store.artifacts.listScopedArtifacts({explicitDir:'artifacts/trace-directory-alias'}).length);
    assert.ok(!JSON.stringify(await ui.get(id)).includes(marker));
  } finally {await reader?.cancel().catch(()=>{});await ui?.web.stop();await h.close();}
}));
