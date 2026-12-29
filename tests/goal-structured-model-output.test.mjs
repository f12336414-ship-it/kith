import test from 'node:test';
import assert from 'node:assert/strict';
import {intakeOutput,plannerOutput,verifierOutput,legacyReviewOutput,readGoalModelOutput,readArtifactOutput} from '../dist/domain/goals/goal-model-output.js';
import {GoalApiModel} from '../dist/adapters/engines/llm/goal-api-model.js';
import {GoalExecutionSupervisor} from '../dist/runtime/goal-execution-supervisor.js';

const reply={kind:'reply',text:'a } \"quoted\" ``` value'},json=JSON.stringify(reply);
const fence=s=>'```json\n'+s+'\n```';
const pin={connectionId:'fixture',version:1,name:'fixture',model:'fixture',source:'worker'};
const limits={steps:2,outputTokens:256,toolCalls:1,outputFormat:'json-object'},signal=new AbortController().signal;
test('structured results accept exactly one raw object or whole bare/JSON Markdown fence; no substring salvage or coercion',()=>{
  for(const s of [json,` \n${json}\r\n`,fence(json),'```\n'+json+'\n```','\ufeff```JSON \r\n'+json+'\r\n```\n'])assert.deepEqual(readGoalModelOutput(s,intakeOutput),reply);
  for(const s of ['',json+json,`Here is JSON: ${json}`,json+' END',fence(json)+' trailing text',fence(json)+'\n'+fence(json),'```javascript\n'+json+'\n```','```json\n'+json,`[${json}]`,json.slice(0,-1),`{"kind":"reply","kind":"goal","text":"x"}`,String.raw`{"kind":"reply","te\u0078t":"first","text":"last"}`,`{"kind":"reply","text":123}`,`{"kind":"reply","text":"ok","grant":true}`]){
    assert.throws(()=>readGoalModelOutput(s,intakeOutput),Error);
  }
  assert.throws(()=>readGoalModelOutput(' '.repeat(120001)+json,intakeOutput));
});
test('planner, verdict, legacy and declared artifacts have independent closed schemas',()=>{
  const step={key:'a',objective:'test',acceptance:['proof'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1};
  assert.deepEqual(readGoalModelOutput(fence(JSON.stringify({tasks:[step]})),plannerOutput).tasks,[step]);
  assert.throws(()=>readGoalModelOutput(JSON.stringify({tasks:[{...step,maxAttempts:'1'}]}),plannerOutput));
  assert.throws(()=>readGoalModelOutput(JSON.stringify({tasks:[{...step,inputs:[{taskKey:4,artifactKey:'x'}]}]}),plannerOutput));
  assert.throws(()=>readGoalModelOutput('{"criteria":[{"index":0,"passed":"true","refs":[],"reason":"x"}]}',verifierOutput));
  assert.deepEqual(readGoalModelOutput(fence('{"acceptance":["e"],"capabilities":["goal.compute"]}'),legacyReviewOutput).acceptance,['e']);
  assert.throws(()=>readGoalModelOutput('{"acceptance":[{}],"capabilities":["goal.compute"]}',legacyReviewOutput));
  assert.deepEqual(readArtifactOutput(fence('{"answer":"ok","artifacts":{"a":"proof"}}'),['a']).artifacts,{a:'proof'});
  for(const invalid of ['{"answer":"ok","artifacts":{"a":"p","a":"q"}}','{"answer":"ok","artifacts":{"a":"p","b":"extra"}}','{"answer":"ok","artifacts":{"b":"unknown"}}','{"answer":"ok","artifacts":[]}'])assert.throws(()=>readArtifactOutput(invalid,['a']));
});
test('a malformed later output stages no earlier artifact and commits no successful worker observation',async()=>{
  let staged=0,observed=0,interrupted=0,stopped=0,layer,code;
  const port={renew:()=>true,stageArtifact:()=>{staged++;return 'id';},observe:()=>{observed++;return true;},interrupt:()=>{interrupted++;},confirmStopped:()=>{stopped++;}};
  const provider={prompt:async(_p,_t,l)=>{assert.equal(l.outputFormat,'json-object');return {text:fence('{"answer":"ok","artifacts":{"one":"valid","two":false}}'),stopReason:'stop'};}};
  const supervisor=new GoalExecutionSupervisor({port,incident:e=>{layer=e.layer;code=e.code;},prepare:async()=>({provider,tools:[],inputContext:'',recordTurn:()=>assert.fail(),stop:async()=>({confirmed:true,evidence:'stop'})})});
  await supervisor.execute({attempt:{id:'a',leaseToken:'l'},task:{id:'t',objective:'write outputs',acceptance:['x'],outputs:['one','two']},worker:{executionKind:'api'}},signal);
  assert.equal(code,'goal_worker_output_invalid');
  assert.equal(layer,'model','invalid structured output is not reported as a transport defect');
  assert.deepEqual({staged,observed,interrupted,stopped},{staged:0,observed:0,interrupted:1,stopped:1});
});
function sse(events){
  const data=events.map(([delta,finish_reason])=>'data: '+JSON.stringify({id:'x',created:1,object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta,finish_reason}]}));
  return new Response(data.join('\n\n')+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
}
for(const structured of [false,true])test('real multi-step API adapter preserves tool context; structured='+structured,async t=>{
  const requests=[];let calls=0;
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    const body=JSON.parse(init.body);requests.push(body);
    assert.equal(body.response_format,undefined,'compatible hostname/model name is not a capability claim');
    if(requests.length===1)return sse([[{role:'assistant',content:'I will check. '},null],[{tool_calls:[{index:0,id:'t',type:'function',function:{name:'look',arguments:'{}'}}]},null],[{},'tool_calls']]);
    assert.ok(body.messages.some(m=>m.role==='tool'&&m.tool_call_id==='t'&&m.content==='synthetic-tool-result'),'next model step receives the real managed tool result');
    return sse([[{role:'assistant',content:fence(json)},null],[{},'stop']]);
  });
  const model=new GoalApiModel(pin,{provider:'openai-compatible',baseUrl:'http://127.0.0.1:1/v1',model:'gpt-4o-mini'},'synthetic');
  const result=await model.prompt('Return JSON.',[{name:'look',description:'fixture',inputSchema:{type:'object',properties:{}},invoke:async()=>{calls++;return 'synthetic-tool-result';}}],structured?limits:{...limits,outputFormat:undefined},signal);
  assert.deepEqual([requests.length,calls,result.toolCalls,result.stopReason],[2,1,1,'stop']);
  if(structured)assert.deepEqual(readGoalModelOutput(result.text,intakeOutput),reply);
  else assert.equal(result.text,'I will check. '+fence(json),'free-text mode keeps the original full transcript');
  assert.equal((await model.stop()).confirmed,true);
});
test('official supported model gets a JSON request format only for structured calls; custom/unknown models are not forced or retried',async t=>{
  let bodies=[];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{bodies.push(JSON.parse(init.body));return new Response('{"error":{"message":"fixture rejection"}}',{status:400,headers:{'content-type':'application/json'}});});
  for(const [cfg,structured,want] of [[{provider:'openai',model:'gpt-4o-mini'},true,true],[{provider:'openai',model:'gpt-4o-mini'},false,false],[{provider:'openai',model:'unknown'},true,false],[{provider:'openai',model:'gpt-4o-mini',baseUrl:'http://127.0.0.1:1'},true,false]]){
    bodies=[];const model=new GoalApiModel(pin,cfg,'synthetic');
    await assert.rejects(model.prompt('Return JSON.',[],structured?limits:{...limits,outputFormat:undefined},signal));
    assert.equal(bodies.length,1,'a failure is not retried to negotiate the format');
    assert.equal(bodies[0].text?.format?.type,want?'json_object':undefined);
    assert.equal((await model.stop()).confirmed,true);
  }
});
test('first-party Responses protocol with JSON mode completes a tool-only step and consumes its real output on the next step',async t=>{
  const bodies=[];let calls=0;
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    const b=JSON.parse(init.body);bodies.push(b);
    assert.equal(b.text?.format?.type,'json_object');
    const events=[{type:'response.created',response:{id:'r'+bodies.length,created_at:1,model:'gpt-4o-mini'}}];
    if(bodies.length===1){
      const item={type:'function_call',id:'fc1',call_id:'c1',name:'look',arguments:''};
      events.push({type:'response.output_item.added',output_index:0,item},
        {type:'response.function_call_arguments.delta',item_id:'fc1',output_index:0,delta:'{}'},
        {type:'response.output_item.done',output_index:0,item:{...item,arguments:'{}',status:'completed'}});
    }else{
      assert.ok(b.input.some(i=>i.type==='function_call_output'&&i.call_id==='c1'&&String(i.output).includes('actual fixture')),'tool context must survive JSON mode');
      const item={type:'message',id:'m2',role:'assistant',status:'completed',content:[]};
      events.push({type:'response.output_item.added',output_index:0,item},
        {type:'response.output_text.delta',item_id:'m2',output_index:0,delta:json},
        {type:'response.output_item.done',output_index:0,item:{...item,content:[{type:'output_text',text:json,annotations:[]}]}});
    }
    events.push({type:'response.completed',response:{id:'r'+bodies.length,usage:{input_tokens:10,output_tokens:10}}});
    return new Response(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
  });
  const m=new GoalApiModel(pin,{provider:'openai',model:'gpt-4o-mini'},'synthetic');
  try{
    const result=await m.prompt('Use tool then return JSON.',[{name:'look',description:'fixture',inputSchema:{type:'object',properties:{}},invoke:async()=>{calls++;return 'actual fixture';}}],limits,signal);
    assert.deepEqual([calls,bodies.length,result.stopReason],[1,2,'stop']);assert.deepEqual(readGoalModelOutput(result.text,intakeOutput),reply);
  }finally{assert.ok((await m.stop()).confirmed);}
});

test('SDK environment endpoint override is not first-party format capability evidence',async t=>{
  const original=process.env.OPENAI_BASE_URL;process.env.OPENAI_BASE_URL='http://example.invalid/v1';
  t.after(()=>{if(original===undefined)delete process.env.OPENAI_BASE_URL;else process.env.OPENAI_BASE_URL=original;});
  const bodies=[];t.mock.method(globalThis,'fetch',async(_url,init)=>{
    bodies.push(JSON.parse(init.body));return new Response('{"error":{"message":"synthetic"}}',{status:400,headers:{'content-type':'application/json'}});
  });
  const m=new GoalApiModel(pin,{provider:'openai',model:'gpt-4o-mini'},'synthetic');
  try{await assert.rejects(m.prompt('Return JSON.',[],limits,signal));assert.equal(bodies.length,1);assert.equal(bodies[0].text?.format,undefined);}
  finally{assert.ok((await m.stop()).confirmed);}
});
