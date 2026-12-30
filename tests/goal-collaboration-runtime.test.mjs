import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
test('actual Runtime managed collaboration tool suspends and delivers the accepted child artifact without manual worker selection',{timeout:20000},async t=>{
  const workspace=mkdtempSync(join(tmpdir(),'kith-collab-host-'));
  const calls=[],pin={connectionId:'fixture',version:1,name:'fixture',model:'fixture',source:'worker'};
  const h=createGoalRuntimeHost({workspace,model:()=>({pin,catalogRevision:1,capacity:3}),intervalMs:50,openModel:()=>({
    pin,stop:async()=>({confirmed:true,evidence:'fixture provider stopped'}),
    prompt:async(text,tools,_limits,signal)=>{
      let answer;
      if(text.includes('Independently verify')){
        const data=JSON.parse(text.slice(text.lastIndexOf('\n')+1));
        answer=JSON.stringify({criteria:data.criteria.map((_,index)=>({index,passed:true,refs:[data.facts[0].ref],reason:'fixture evidence'}))});
      }else if(text.includes('\nMain fixture work\n')){
        if(!text.includes('Declared upstream evidence')){
          calls.push('request');
          const tool=tools.find(t=>t.name==='request_collaboration');assert.ok(tool);
          const result=await tool.invoke({objective:'Child fixture check',acceptance:['fixture child proof'],capabilities:['goal.compute'],remaining:'Use the child proof and complete'},signal);
          assert.equal(result.status,'suspending');
          await sleep(1);signal.throwIfAborted();
          answer='not a final result';
        }else{
          calls.push('resume');
          const match=text.match(/"taskKey":"(collab:[a-f0-9]+)"/);assert.ok(match);
          const result=await tools.find(t=>t.name==='read_goal_input').invoke({taskKey:match[1],artifactKey:'collaboration_result'},signal);
          assert.equal(result.content,'synthetic verified data');
          answer='parent final verified proof';
        }
      }else if(text.includes('\nChild fixture check\n')){
        calls.push('child');assert.equal(tools.some(t=>t.name==='request_collaboration'),false);
        answer=JSON.stringify({answer:'child verified',artifacts:{collaboration_result:'synthetic verified data'}});
      }else{calls.push('independent');answer='independent proof';}
      return {text:answer,stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:10,outputTokens:10,durationMs:1};
    }
  })});
  t.after(async()=>{await h.close();rmSync(workspace,{recursive:true,force:true});});
  h.kernel.createGoal({id:'goal',kind:'once',title:'fixture',objective:'complete synthetic objective',acceptance:['proof'],constraints:['no writes'],authorizationRef:null,triggerSpec:null});
  const spec=(key,objective)=>({key,objective,acceptance:['proof'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2});
  const run=h.kernel.trigger('goal','once',[spec('parent','Main fixture work'),spec('independent','Independent fixture work')],Date.now());
  h.start();
  const end=Date.now()+12000;
  while(Date.now()<end&&h.port.getRun(run.id).state!=='succeeded')await sleep(50);
  assert.equal(h.port.getRun(run.id).state,'succeeded',JSON.stringify({tasks:h.port.listTasks(run.id),calls}));
  assert.equal(calls.filter(c=>c==='request').length,1);assert.equal(calls.filter(c=>c==='child').length,1);assert.equal(calls.filter(c=>c==='resume').length,1);assert.ok(calls.includes('independent'));
  const tasks=h.port.listTasks(run.id),parent=tasks.find(x=>x.key==='parent');
  assert.equal(tasks.length,3);assert.equal(parent.attemptCount,2);assert.equal(parent.failedAttempts,0);
});
