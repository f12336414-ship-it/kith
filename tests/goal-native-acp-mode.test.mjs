import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AcpEngine} from '../dist/adapters/engines/acp/acp-engine.js';
import {nativeSelftestResult} from '../scripts/setup-goal-native-codex.mjs';

const required='permission-profile:kith_native',different='other-profile';
const option=(category,current,values)=>({id:category,name:category,category,type:'select',currentValue:current,options:values.map(value=>({value,name:value}))});
const mode=(value=required)=>option('mode',value,[required,different]);
const model=(value='base')=>option('model',value,['base','new']);
const legacy=(value=required)=>({currentModeId:value,availableModes:[required,different].map(id=>({id,name:id}))});
const opts={lane:'task',taskId:'synthetic',cwd:'/work',mcpServers:[],onPermission:async()=>({outcome:'cancelled'})};

// One synthetic, in-memory ACP wire. No Docker, host process, network, account or real model.
function harness(t,created,afterSwitch,desired,diagnostic='',requiredMode=required){
  const methods=[],enc=new TextEncoder(),dec=new TextDecoder();
  let out,buffer='',resolveStop,closed=false;
  const stopped=new Promise(r=>{resolveStop=r;});
  const readable=new ReadableStream({start(c){out=c;}});
  const send=o=>out.enqueue(enc.encode(JSON.stringify(o)+'\n'));
  const writable=new WritableStream({write(b){
    buffer+=dec.decode(b,{stream:true});
    for(let end;(end=buffer.indexOf('\n'))!==-1;){
      const message=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
      if(message.id===undefined)continue;
      methods.push(message.method);
      let result;
      switch(message.method){
        case 'initialize':result={protocolVersion:1,agentCapabilities:{}};break;
        case 'session/new':
          if(created===null){send({jsonrpc:'2.0',id:message.id,error:{code:-32603,message:'synthetic failure'}});continue;}
          result={sessionId:'s',...created};break;
        case 'session/set_config_option':result=afterSwitch;break;
        case 'session/prompt':result={stopReason:'end_turn'};break;
        default:throw Error('Unexpected synthetic ACP method: '+message.method);
      }
      send({jsonrpc:'2.0',id:message.id,result});
    }
  }});
  const engine=new AcpEngine({preset:'custom',model:desired},undefined,undefined,2000,undefined,undefined,{open:async()=>({
    readable,writable,exited:new Promise(()=>{}),requiredMode,authMethod:'',cwd:'/work',mcpServers:[],diagnostic:()=>diagnostic,
    stop:async()=>{if(!closed){closed=true;try{out.close();}catch{}resolveStop();}}
  })});
  t.after(()=>engine.dispose());
  return {methods,stopped,open:()=>engine.createSession(opts),update:update=>send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update}})};
}
test('native ACP checks every advertised mode and rejects missing or conflicting assertions before a prompt',async t=>{
  for(const created of [
    {configOptions:[mode()],modes:legacy(different)}, {configOptions:[mode(different)],modes:legacy()},
    {configOptions:[mode(),mode(different)]}, {},
  ]){
    const h=harness(t,created);
    await assert.rejects(h.open());
    assert.equal(h.methods.includes('session/prompt'),false);
    await h.stopped;
  }
  for(const created of [{configOptions:[mode()],modes:legacy()},{configOptions:[mode()]},{modes:legacy()}]){
    const h=harness(t,created),s=await h.open();
    assert.equal((await s.prompt('synthetic')).stopReason,'end_turn');
    await s.close();
  }
});
test('native ACP requires a fresh mode attestation after pinning a model',async t=>{
  for(const configOptions of [[model('new')],[model('new'),mode(different)]]){
    const h=harness(t,{configOptions:[model(),mode()],modes:legacy()},{configOptions},'new');
    await assert.rejects(h.open());
    assert.equal(h.methods.includes('session/set_config_option'),true);
    assert.equal(h.methods.includes('session/prompt'),false);
    await h.stopped;
  }
  const h=harness(t,{configOptions:[model(),mode()]},{configOptions:[model('new'),mode()]},'new');
  const s=await h.open();assert.equal((await s.prompt('synthetic')).model,'new');
  await s.close();
  const old=harness(t,{modes:legacy(),models:{currentModelId:'base',availableModels:['base','new'].map(modelId=>({modelId,name:modelId}))}},undefined,'new');
  await assert.rejects(old.open());
  assert.equal(old.methods.includes('session/set_model'),false);
});
test('native ACP stops an established session when it reports a changed or missing managed mode',{timeout:4000},async t=>{
  for(const update of [{sessionUpdate:'current_mode_update',currentModeId:different},{sessionUpdate:'config_option_update',configOptions:[model()]}]){
    const h=harness(t,{configOptions:[mode()]}),s=await h.open();
    h.update(update);await h.stopped;
    await assert.rejects(s.prompt('must not be sent'));
    assert.equal(h.methods.includes('session/prompt'),false);
  }
});
test('native deployment proof requires an unambiguous ready marker; portability probe reports unsupported separately',()=>{
  assert.equal(nativeSelftestResult('native_sandbox_ready\n',true),'ready');
  assert.equal(nativeSelftestResult('native_sandbox_unavailable\n'),'unavailable');
  assert.throws(()=>nativeSelftestResult('native_sandbox_unavailable\n',true));
  assert.throws(()=>nativeSelftestResult('diagnostic=native_sandbox_ready\n',true));
  assert.throws(()=>nativeSelftestResult('native_sandbox_ready\nnative_sandbox_unavailable\n',true));
});
test('managed ACP initialization reports only a single genuine, whitelisted worker failure enum',async t=>{
  const prefix='kith_native_error=',code='inner_namespace_unavailable',privateValue='fixture-never-in-user-message';
  const h=harness(t,null,undefined,undefined,privateValue+'\n'+prefix+code+'\n');
  await assert.rejects(h.open(),{message:'Native ACP unavailable: '+code});
  for(const [diagnostic,scope] of [[prefix+code+' '+privateValue,required],[prefix+privateValue,required],[prefix+code+'\n'+prefix+code,required],[prefix+code,'']]){
    const untrusted=harness(t,null,undefined,undefined,diagnostic,scope);
    await assert.rejects(untrusted.open(),err=>!err.message.includes(privateValue)&&!err.message.includes('Native ACP unavailable:'));
  }
});
