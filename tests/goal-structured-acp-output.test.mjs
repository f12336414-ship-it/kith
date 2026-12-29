// Actual managed adapters, in-memory protocol transport + real host MCP service. No account/real network.
import {GoalAcpProvider} from '../dist/adapters/engines/acp/goal-acp-provider.js';
import {GoalNativeAcpProvider} from '../dist/adapters/engines/acp/goal-native-acp-provider.js';
import {readGoalModelOutput,intakeOutput} from '../dist/domain/goals/goal-model-output.js';
const pin={connectionId:'synthetic',version:1,name:'synthetic',model:'model',source:'worker'},limits={steps:2,outputTokens:256,toolCalls:2,outputFormat:'json-object'},signal=new AbortController().signal;
import test from 'node:test';
import assert from 'node:assert/strict';
for(const mode of ['acp-api','native-codex'])for(const scenario of ['normal','plain','only_guest_events','no_completion','foreign','tail','no_boundary','no_tools','stale_duplicate','host_only','late_pending','early_complete'])test(mode+' ACP: '+scenario,async()=>{
 const structured=scenario!=='plain',valid=scenario==='normal'||scenario==='no_tools';
 const answer='```json\n{"kind":"reply","text":"已核实 fixture"}\n```';

 let invoked=0;
 const factory=services=>({open:async()=>{
  const enc=new TextEncoder(),dec=new TextDecoder();let out,buffer='',closed=false;
  const readable=new ReadableStream({start(c){out=c;}});
  const send=o=>out.enqueue(enc.encode(JSON.stringify({jsonrpc:'2.0',...o})+'\n'));
  const update=(u,sessionId='s')=>send({method:'session/update',params:{sessionId,update:u}});
  const writable=new WritableStream({async write(b){buffer+=dec.decode(b,{stream:true});for(let n;(n=buffer.indexOf('\n'))>=0;){const m=JSON.parse(buffer.slice(0,n));buffer=buffer.slice(n+1);if(m.id===undefined)continue;
   if(m.method==='initialize')send({id:m.id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}}}});
   else if(m.method==='session/new')send({id:m.id,result:{sessionId:'s',...(mode==='native-codex'?{configOptions:[{id:'mode',category:'mode',name:'mode',type:'select',currentValue:'permission-profile:kith_native',options:[{value:'permission-profile:kith_native',name:'mode'}]},{id:'model',category:'model',name:'model',type:'select',currentValue:'model',options:[{value:'model',name:'model'}]}]}:{})}});
   else if(m.method==='session/prompt'){
    if(scenario!=='no_tools'){
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'先读取已保存资料。\n'}});
      if(scenario!=='no_boundary'){
        if(!['host_only','late_pending'].includes(scenario))update({sessionUpdate:'tool_call',toolCallId:'t1',title:'fixture read',kind:'other',status:'pending'});
        if(scenario==='early_complete')update({sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'});
        if(scenario!=='only_guest_events'){
          const read=await services.mcp({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'read',arguments:{}}},signal);
          assert.ok(read.result);
        }
        if(scenario==='late_pending')update({sessionUpdate:'tool_call',toolCallId:'t1',title:'fixture read',kind:'other',status:'pending'});
        if(!['early_complete','no_completion','host_only'].includes(scenario))update({sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'},scenario==='foreign'?'other':'s');
      }
    }
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:answer}});
    if(scenario==='stale_duplicate')update({sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed'});
    if(scenario==='tail')update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:' more'}});
    send({id:m.id,result:{stopReason:'end_turn'}});
   }else throw Error('unexpected method '+m.method);
  }}});
  return {writable,readable,exited:new Promise(()=>{}),cwd:'/work',mcpServers:[{type:'http',name:'kith_goal_gateway',url:'http://127.0.0.1:1/mcp',headers:[]}],authMethod:'',...(mode==='native-codex'?{requiredMode:'permission-profile:kith_native'}:{}),diagnostic:()=>'',stop:async()=>{if(!closed){closed=true;try{out.close();}catch{}}}};
 }});
 const model=mode==='acp-api'?new GoalAcpProvider(pin,'task',factory,{baseUrl:'http://127.0.0.1:1/v1',key:'synthetic'},()=>true):new GoalNativeAcpProvider(pin,'task',factory,()=>true);
 const run=async()=>{
   const result=await model.prompt('Return JSON after retrieving fixture.',[{name:'read',description:'read synthetic evidence',inputSchema:{type:'object'},invoke:async()=>{invoked++;return {fixture:'ok'};}}],structured?limits:{...limits,outputFormat:undefined},signal);
   assert.equal(result.stopReason,'stop');assert.equal(result.toolCalls,invoked);
   if(!structured){assert.equal(result.text,'先读取已保存资料。\n'+answer);return;}
   assert.equal(readGoalModelOutput(result.text,intakeOutput).text,'已核实 fixture');
 };
 try{if(valid||!structured)await run();else await assert.rejects(run,/Goal model|ACP structured/);}
 finally{assert.ok((await model.stop()).confirmed);}
});
import {GoalAcpFinalOutput} from '../dist/adapters/engines/acp/goal-acp-final-output.js';
// OpenCode 2.6.7 ships ACP updates over stdio after the separately routed MCP call has settled.
// Only the host's upstream model response provides an ID that binds the out-of-order call.
for(const flow of ['honest','wrong_id','wrong_name','no_upstream','no_actual_tool','duplicate_group','trailing'])test('relay-attested asynchronous ACP boundary: '+flow,async()=>{
  const state=new GoalAcpFinalOutput(2),tool={name:'lookup',invoke:async()=>({ok:1})};
  if(flow!=='no_upstream')state.trustedModelReply({choices:[{message:{tool_calls:[{id:'from-model',type:'function',function:{name:flow==='wrong_name'?'kith_goal_gateway_else':'kith_goal_gateway_lookup'}}]}}]},[tool]);
  if(flow!=='no_actual_tool')await state.invoke(tool,{},signal);
  state.text('I will check.');
  const id=flow==='wrong_id'?'unrelated':'from-model';
  state.tool(id,'pending','open');state.tool(id,'in_progress','update');state.tool(id,'completed','update');
  state.text('{"kind":"reply","text":"verified"}');
  if(flow==='duplicate_group'){state.tool(id,'pending','open');state.tool(id,'completed','update');}
  if(flow==='trailing')state.text(' garbage');
  const read=()=>readGoalModelOutput(state.result(),intakeOutput);
  if(flow==='honest')assert.equal(read().text,'verified');else assert.throws(read);
});
