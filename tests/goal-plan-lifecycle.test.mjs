import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootP0Harness, withTempWs } from './helpers/p0-harness.mjs';
import { until } from './wait-for.mjs';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { createGoalRoutes } from '../dist/adapters/channels/web-routes-goals.js';
import { createKnowledgeRoutes } from '../dist/adapters/channels/web-routes-knowledge.js';
import { buildGoalOverview } from '../dist/runtime/workstreams/goal-overview.js';
import { taskExecutionSlice } from '../dist/runtime/workstreams/workstream-task-contract.js';
import { readWorkstreamReport } from '../dist/runtime/workstreams/workstream-result.js';

const reply = text => ({text, stopReason:'end_turn', toolCalls:0, durationMs:1});
const report = (status,summary,blocker) => reply(summary+'\n```kith-result\n'+JSON.stringify({status,summary,...(blocker?{blocker}:{})})+'\n```');
const legacy = (action, fields) => reply('Execution report\n```kith-next\n'+JSON.stringify({action,...fields})+'\n```');

async function webFor(h, ws) {
  const sessions=new WebSessions(ws,path.join(ws,'goal-web-sessions'));
  const routes=[
    createGoalRoutes(()=>buildGoalOverview(h.env.workstreams.listWorkstreams(),[])),
    createKnowledgeRoutes({memory:{},skills:{},artifacts:{},workstreams:{
      listWorkstreams:()=>h.env.workstreams.listWorkstreams(),
      getWorkstreamDetail:s=>h.env.workstreams.getWorkstreamDetail(s),
      createWorkstream:i=>h.env.workstreams.createWorkstream(i),
      updateWorkstream:(s,p)=>h.env.runtime.updateAndResume(s,p),
      triggerWorkstream:(s,n,a)=>h.env.runtime.triggerStep(s,{source:'user',actor:'user',summary:n??'',autonomyLimit:a}),
    }}),
  ];
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),routes,h.env.bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();const origin='http://127.0.0.1:'+web.getPort();
  const request=(method,url,body,headers={})=>fetch(origin+url,{method,headers:{Origin:origin,...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const pair=await request('POST','/api/session/pair',{code:sessions.issue()});
  assert.equal(pair.status,200);
  const owner={Cookie:pair.headers.get('set-cookie').split(';')[0]},token={Authorization:'Bearer '+web.getAuthToken()};
  return {web,owner,token,request,goals:async()=>{const r=await request('GET','/api/goals',undefined,owner);assert.equal(r.status,200);return (await r.json()).goals;}};
}

test('paired owner goal -> existing coordinator -> real TaskLane -> result -> durable goal view; worker cannot choose a new objective or finish the long-term goal', async()=>{
  await withTempWs(async ws=>{
    const prompts=[];
    const h=bootP0Harness(ws,{onPrompt:({text,taskId})=>{
      prompts.push({text,taskId});
      return prompts.length===1?report('incomplete','Suggestion only FORGED_NEXT_OBJECTIVE_NEVER_EXECUTE'):report('completed','Delivered local synthetic report');
    }});
    let web;
    try{
      const ui=await webFor(h,ws);web=ui.web;
      const input={title:'Goal A',slug:'goal-a',goal:'PRIVATE_LONG_GOAL_NOT_FOR_WORKER',nextStep:'Collect one synthetic report',autonomy:'draft',maxTurnsPerBurst:3};
      assert.equal((await ui.request('POST','/api/workstreams',input,ui.token)).status,403);
      assert.equal((await ui.request('GET','/api/goals',undefined,ui.token)).status,403);
      assert.equal((await ui.request('POST','/api/workstreams',input,ui.owner)).status,200);
      assert.equal((await ui.request('POST','/api/workstreams',{title:'No plan',slug:'not-planned'},ui.owner)).status,200);
      assert.equal((await ui.goals()).find(g=>g.id==='ws:not-planned').plan.state,'unplanned');
      assert.equal((await ui.request('POST','/api/workstreams/goal-a/trigger',{note:'Collect one synthetic report'},ui.token)).status,403);
      const trigger=await ui.request('POST','/api/workstreams/goal-a/trigger',{note:'Collect one synthetic report'},ui.owner);
      assert.equal(trigger.status,200);assert.equal((await trigger.json()).accepted,true);
      await until(()=>prompts.length===2 && !h.env.tasks.listActiveTasks().some(t=>t.scopeId==='ws:goal-a'));
      const rows=h.env.workstreams.getWorkstream('goal-a').recentRuns;
      assert.equal(rows.length,2);
      for(const p of prompts){
        assert.match(p.text,/Collect one synthetic report/);
        assert.match(p.text,/acceptanceCriteria/);
        assert.match(p.text,/NOT its coordinator/);
        assert.doesNotMatch(p.text,/PRIVATE_LONG_GOAL_NOT_FOR_WORKER|FORGED_NEXT_OBJECTIVE_NEVER_EXECUTE|"burstTurn"|"retryCount"|"executionSlice"/);
        assert.equal(taskExecutionSlice(h.env.store.tasks.getById(p.taskId)).objective,'Collect one synthetic report');
      }
      const goal=(await ui.goals()).find(g=>g.id==='ws:goal-a');
      assert.equal(goal.status,'active');assert.equal(goal.plan.state,'waiting_user');
      assert.equal(goal.progress.completed,1);assert.equal(goal.progress.total,2);
      assert.match(goal.progress.latest.summary,/Delivered local synthetic report/);
      assert.match(goal.pendingDecision,/协调层/);
      assert.equal((await ui.goals()).find(g=>g.id==='ws:not-planned').progress.total,0);
    }finally{await web?.stop();await h.close();}
  });
});

test('the coordinator persists the same execution fragment through pause/restart and ignores stale plan revisions',async()=>{
  for(const change of [false,true]) await withTempWs(async ws=>{
    const prompts=[];let release;const firstReady=new Promise(r=>release=r);
    const h=bootP0Harness(ws,{onPrompt:async({taskId,text})=>{
      prompts.push({taskId,text});
      if(prompts.length===1){await firstReady;return report('incomplete','Local work remains');}
      return report('completed','Synthetic output');
    }});
    try{
      const env=h.env;
      env.workstreams.createWorkstream({slug:'alpha',title:'Alpha',goal:'Do the goal',nextStep:'Original fragment',autonomy:'draft'});
      env.workstreams.createWorkstream({slug:'beta',title:'Beta',goal:'Unaffected',nextStep:'Beta fragment',autonomy:'draft'});
      const first=env.runtime.triggerStep('alpha',{source:'user',actor:'user',summary:'Original fragment'}).task;
      await until(()=>prompts.length===1);
      env.runtime.updateAndResume('alpha',{status:'paused'});
      release();
      await until(()=>env.store.tasks.getById(first.id)?.status==='done'&&env.store.schedule.pendingActions().length===1);
      assert.equal(env.store.schedule.pendingActions()[0].slug,'alpha');
      await h.reopen();
      const fresh=h.env;
      if(change){
        const wsRow=fresh.workstreams.getWorkstream('alpha');
        fresh.runtime.updateAndResume('alpha',{content:wsRow.rawContent.replace('Original fragment','Coordinator revised fragment')});
      }
      fresh.runtime.updateAndResume('alpha',{status:'active'});
      if(change){
        await until(()=>fresh.store.schedule.pendingActions().length===0);
        assert.equal(prompts.length,1);
        assert.equal(fresh.workstreams.getWorkstream('alpha').nextStep,'Coordinator revised fragment');
      }else{
        await until(()=>prompts.length===2 && !fresh.tasks.listActiveTasks().some(t=>t.scopeId==='ws:alpha'));
        const next=fresh.store.tasks.getById(prompts[1].taskId);
        assert.equal(taskExecutionSlice(next).objective,'Original fragment');
        assert.doesNotMatch(prompts[1].text,/Beta fragment/);
      }
      assert.equal(fresh.workstreams.getWorkstream('beta').totalRunCount,0);
    }finally{release();await h.close();}
  });
});

test('worker reports are bounded observations; proposed worker next goal and wake date never become authority',()=>{
  assert.deepEqual(readWorkstreamReport(legacy('continue',{nextGoal:'malicious plan'}).text),{status:'incomplete',summary:'当前已分配片段尚未完成'});
  assert.deepEqual(readWorkstreamReport(legacy('wait',{waitFor:'time',reason:'blocked',wakeAtIso:'2099-01-01T00:00:00Z'}).text),{status:'blocked',summary:'blocked',blocker:'time'});
  assert.equal(readWorkstreamReport('```kith-result\n{"status":"completed","summary":"x","nextGoal":"evil"}\n```'),undefined);
});

test('new real execution attempts with absent, forged or legacy plan-shaped results pause and do not count completed receipts', async()=>{
  for(const result of [reply('claimed done without a result'),legacy('done',{summary:'claimed whole goal done'}),
      reply('```kith-result\n{"status":"completed","summary":"claimed done","nextGoal":"FORGED"}\n```')]) {
    await withTempWs(async ws=>{
      let calls=0;
      const h=bootP0Harness(ws,{onPrompt:()=>{calls++;return result;}});
      try {
        const e=h.env;e.workstreams.createWorkstream({slug:'alpha',title:'Alpha',nextStep:'Only local fragment',autonomy:'draft'});
        const task=e.runtime.triggerStep('alpha',{source:'user',actor:'user',summary:'Only local fragment'}).task;
        await until(()=>e.store.tasks.getById(task.id)?.receipt && e.workstreams.getWorkstream('alpha').waitFor==='user');
        const row=e.store.tasks.getById(task.id);
        assert.equal(row.receipt.reportedOutcome.status,'blocked');
        assert.equal(e.workstreams.getWorkstream('alpha').goalReceiptCount,0);
        assert.equal(e.workstreams.getWorkstream('alpha').status,'active');
        assert.equal(calls,1);assert.equal(e.store.schedule.pendingActions().length,0);
      }finally{await h.close();}
    });
  }
});
