import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
import {GoalApiModel} from '../dist/adapters/engines/llm/goal-api-model.js';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms=15000){const end=Date.now()+ms;while(Date.now()<end){const r=await fn();if(r)return r;await wait(25);}throw Error('fixture timeout');}
test('actual host model invokes managed write only after persisted approval, exact receipt acceptance, no repeated write on restart',{timeout:40000},async t=>{
  const workspace=mkdtempSync(join(tmpdir(),'kith-goal-managed-'));
  let writes=0,modelCalls=0,host;
  const server=http.createServer(async(req,res)=>{
    const parts=[];for await(const c of req)parts.push(c);
    const body=JSON.parse(Buffer.concat(parts).toString()),raw=body.messages.at(-1).content,prompt=typeof raw==='string'?raw:JSON.stringify(raw);
    modelCalls++;
    const base={id:'fixture-'+modelCalls,object:'chat.completion.chunk',created:1,model:'fixture'};
    const send=(delta,reason)=>res.write('data: '+JSON.stringify({...base,choices:[{index:0,delta,finish_reason:reason}]})+'\n\n');
    res.writeHead(200,{'content-type':'text/event-stream'});
    if(prompt.includes('You are the Goal planner')){
      send({role:'assistant',content:JSON.stringify({tasks:[{key:'write',objective:'write fixture',acceptance:['verified receipt'],capabilities:['fixture.write'],dependsOn:[],effectRisk:'possible_write',maxAttempts:1}]})},null);send({},'stop');
    }else if(prompt.includes('Independently verify')){
      const data=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
      const actual=data.facts.find(f=>f.kind==='action_receipt');
      assert.ok(actual);
      send({role:'assistant',content:JSON.stringify({criteria:data.criteria.map((_,index)=>({index,passed:true,refs:[actual.ref],reason:'independent receipt'}))})},null);send({},'stop');
    }else if(body.tools?.some(t=>t.function.name==='fixture_write')&&!body.messages.some(m=>m.role==='tool')){
      send({role:'assistant',tool_calls:[{index:0,id:'call-'+modelCalls,type:'function',function:{name:'fixture_write',arguments:'{}'}}]},null);send({},'tool_calls');
    }else{send({role:'assistant',content:'Actual fixture result'},null);send({},'stop');}
    res.end('data: [DONE]\n\n');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await host?.close();server.closeAllConnections();server.close();rmSync(workspace,{recursive:true,force:true});});
  const pin={connectionId:'fixture',version:1,model:'fixture',name:'fixture',source:'worker'},binding={id:'fixture-mcp',version:'reviewed-v1'};
  const operation={adapterId:'fixture-adapter',capability:'fixture.write',target:'fixture://account/one',argumentDigest:'b'.repeat(64),risk:'high',effect:'write',verified:true,systemBoundary:'permitted',reviewPreview:'synthetic fixed write'};
  const blueprint={id:'goal-fixture-writer',title:'合成写入协作者',role:'fixture',readOnly:false,bindings:{skills:[{id:'fixture-skill',version:'one'}],mcp:[binding]},
    catalog:{skills:[{id:'fixture-skill',version:'one',enabled:true,provides:['fixture.write'],requiresMcp:[{serviceId:binding.id,tool:'write'}]}],mcp:[{...binding,health:'available',tools:[{name:'write',provides:['fixture.write']}]}]},
    tools:[{name:'fixture_write',description:'Write a synthetic result',inputSchema:{type:'object',properties:{},additionalProperties:false},binding,
      classify(args){return Object.keys(args).length?null:{operation,logicalActionKey:'fixed-write'};},
      async call(_args,signal,confirm){signal.throwIfAborted();assert.equal(confirm(),true);writes++;return {receipt:'synthetic-1'};},
      async verifyEffect(_args,result){return writes===1&&result.receipt==='synthetic-1'?{state:'confirmed',evidenceRef:'independent synthetic-1'}:{state:'unknown',evidenceRef:'uncertain'};}}]};
  const start=()=>createGoalRuntimeHost({workspace,model:()=>({pin,catalogRevision:1,capacity:2}),openModel:p=>new GoalApiModel(p,{provider:'openai-compatible',model:p.model,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'},'local'),blueprints:()=>[blueprint],intervalMs:40});
  host=start();
  host.kernel.createGoal({id:'g',kind:'once',title:'fixture write',objective:'Write one synthetic result',acceptance:['verified receipt'],constraints:[],authorizationRef:'root',triggerSpec:null,requiredCapabilities:['fixture.write']});
  const n=Date.now();
  assert.equal(host.authority.installOwnerAuthorization({id:'root',revision:1,goalId:'g',goalRevision:1,validFrom:n-100,validUntil:n+120000,revokedAt:null,rules:[{id:'write',capability:'fixture.write',target:'fixture://account/one',maxRisk:'high',mode:'approve'}]}),true);
  host.port.enqueue('g','initial','manual',n);
  host.start();
  const approval=await until(()=>{const r=host.port.listRuns(10)[0];return r&&host.port.listTasks(r.id)[0]?.blocker==='approval'?host.port.pendingApprovals()[0]:null;});
  assert.equal(writes,0);
  assert.equal(host.port.workers().reduce((sum,w)=>sum+w.occupied,0),0);
  await host.close();
  host=start();host.start();
  assert.equal(host.port.approval(approval.id).state,'pending');
  assert.equal(host.port.resolveApproval(approval.id,approval.operationKey,true,Date.now()),true);
  const accepted=await until(()=>host.port.listRuns(10).find(r=>r.state==='succeeded'));
  assert.equal(writes,1);
  assert.equal(host.port.attempts(host.port.listTasks(accepted.id)[0].id).length,2);
  assert.ok(host.port.approval(approval.id).usedAt);
  await host.close();host=start();host.start();
  const before=modelCalls;await wait(250);assert.equal(modelCalls,before);assert.equal(writes,1);
});
