import test from 'node:test';
import assert from 'node:assert/strict';
import {GoalNativeAcpProvider} from '../dist/adapters/engines/acp/goal-native-acp-provider.js';
import {GoalModelOutputError} from '../dist/contracts/goal-model-output.js';
import {NativeProviderUnavailableError} from '../dist/contracts/goal-provider-health.js';
import {GoalAcpDockerCli} from '../dist/adapters/sandbox/goal-acp-docker-cli.js';
import {nativeLaunchProfile} from '../dist/wiring/goal-native-config.js';
import {dockerSandboxProfileRef} from '../dist/adapters/sandbox/goal-docker-sandbox-backend.js';
import {selectGoalSandbox,verifyGoalSandboxPin} from '../dist/domain/goals/goal-sandbox-policy.js';

const hash=c=>c.repeat(64);
const policy={providerId:'fixture-reviewed',adapterRevision:hash('f'),requiredMode:'fixture-restricted',gatewayEncodings:['mcp_single_underscore']};
const legacy={name:'kith-native-auth-'+'a'.repeat(32),profile:hash('a')};
const volume={name:'kith-native-auth-'+'b'.repeat(32),profile:hash('b'),providerId:policy.providerId,mountTarget:'/home/kith/native-auth'};
const generic={kind:'native-acp',config:{imageId:hash('c'),volume,policy,hosts:['api.example.com']}};
const pin={connectionId:'fixture',version:1,name:'Fixture',model:'model',source:'worker'};
const feature=['filesystem-isolation','network-egress-control','process-isolation','credential-isolation','managed-gateway','verified-stop-recovery'];

test('generic native profile is bound to exact identity, mode, encoding, credential volume and route proof',()=>{
  const reviewed={kind:'native-acp',policy,hosts:['api.example.com']};
  const first=nativeLaunchProfile(reviewed,hash('c'),'fixture-connection','fixture-profile');
  const revised=nativeLaunchProfile({...reviewed,policy:{...policy,adapterRevision:hash('a')}},hash('d'),'fixture-connection','fixture-profile');
  assert.equal(first.kind,'native-acp');assert.deepEqual(first.config.volume,revised.config.volume);
  assert.notEqual(dockerSandboxProfileRef(first).profileId,dockerSandboxProfileRef(revised).profileId);
  assert.notDeepEqual(nativeLaunchProfile({...reviewed,policy:{...policy,providerId:'another-reviewed'}},hash('c'),'fixture-connection','fixture-profile').config.volume,first.config.volume);
  const ref=dockerSandboxProfileRef(generic);
  assert.notEqual(dockerSandboxProfileRef({...generic,config:{...generic.config,policy:{...policy,requiredMode:'another-mode'}}}).profileId,ref.profileId);
  assert.notEqual(dockerSandboxProfileRef({...generic,config:{...generic.config,policy:{...policy,gatewayEncodings:['server_tool']}}}).profileId,ref.profileId);
  assert.notEqual(dockerSandboxProfileRef({...generic,config:{...generic.config,policy:{...policy,adapterRevision:hash('d')}}}).profileId,ref.profileId);
  assert.throws(()=>dockerSandboxProfileRef({...generic,config:{...generic.config,policy:{...policy,providerId:'other'}}}),/policy or credential mount/);
  assert.throws(()=>dockerSandboxProfileRef({...generic,config:{...generic.config,volume:legacy}}));
  assert.throws(()=>dockerSandboxProfileRef({...generic,config:{...generic.config,volume:{...volume,mountTarget:'/root/.ssh'}}}));
  assert.throws(()=>dockerSandboxProfileRef({...generic,config:{...generic.config,policy:{...policy,gatewayEncodings:['arbitrary_prefix']}}}));
  const descriptor={ref,isolation:'container',location:'owner-local',executionKinds:['native-acp'],features:feature};
  const availability={state:'ready',reason:'synthetic',stage:'preflight',instanceId:'instance',proofRevision:'revision'};
  assert.equal(selectGoalSandbox('isolated_environment','native-acp',[ref],[{descriptor,availability}]).status,'blocked');
  const qualified={descriptor:{...descriptor,nativePolicy:policy},availability};
  const selected=selectGoalSandbox('isolated_environment','native-acp',[ref],[qualified]);
  assert.equal(selected.status,'ready');
  assert.equal(verifyGoalSandboxPin(selected.pin,'isolated_environment','native-acp',[ref],[qualified]),true);
  const changed={...qualified,descriptor:{...qualified.descriptor,nativePolicy:{...policy,requiredMode:'different'}}};
  assert.equal(verifyGoalSandboxPin(selected.pin,'isolated_environment','native-acp',[ref],[changed]),false);
  assert.equal(selectGoalSandbox('isolated_environment','native-codex',[ref],[qualified]).status,'blocked');
});

test('actual Docker CLI argument/ownership builder preserves legacy target and validates generic target and labels without spawning Docker',async()=>{
  const cli=new GoalAcpDockerCli(),commands=[];
  let inspection,volumeInspection;
  cli.command=async args=>{commands.push(args);return args[0]==='container'?JSON.stringify([inspection]):args[0]==='volume'?JSON.stringify([volumeInspection]):hash('d');};
  for(const v of [legacy,volume]){
    const destination=v.mountTarget??'/home/kith/codex',name='fixture',id='r',attempt='a',container=hash('d');
    volumeInspection={Name:v.name,Driver:'local',Options:{},Labels:{'kith.native.profile':v.profile,...(v.providerId?{'kith.native.provider':v.providerId}:{})}};
    await cli.checkAuthVolume(v);
    await cli.create(name,id,hash('c'),attempt,v);
    assert.ok(commands.at(-1).includes('type=volume,src='+v.name+',dst='+destination+',volume-nocopy'));
    assert.equal(commands.at(-1).includes('kith.native.provider='+policy.providerId),!!v.providerId);
    inspection={Id:container,Name:'/fixture',Image:'sha256:'+hash('c'),Config:{User:'65532:65532',Labels:{'kith.goal.resource':id,'kith.goal.attempt':attempt,...(v.providerId?{'kith.native.provider':v.providerId}:{})}},
      HostConfig:{ReadonlyRootfs:true,NetworkMode:'none',Privileged:false,PidMode:'',IpcMode:'none',CapDrop:['ALL'],SecurityOpt:['no-new-privileges=true']},
      Mounts:[{Type:'volume',Name:v.name,Destination:destination}]};
    assert.equal(await cli.owned(container,id,attempt,hash('c'),name,v),true);
    inspection.Mounts[0].Destination=v.providerId?'/home/kith/codex':'/home/kith/native-auth';
    assert.equal(await cli.owned(container,id,attempt,hash('c'),name,v),false);
    if(v.providerId){
      inspection.Mounts[0].Destination=destination;delete inspection.Config.Labels['kith.native.provider'];
      assert.equal(await cli.owned(container,id,attempt,hash('c'),name,v),false);
      delete volumeInspection.Labels['kith.native.provider'];
      await assert.rejects(cli.checkAuthVolume(v),/not reviewed/);
    }
  }
  assert.throws(()=>cli.create('name','r',hash('c'),'a',{...volume,mountTarget:'/etc'}),/credential mount/);
});

function wire(requiredMode,reportedMode=policy.requiredMode){
  const enc=new TextEncoder(),dec=new TextDecoder();
  let out,buffer='',stopped=0,promptId,methods=[],decisions={};
  const readable=new ReadableStream({start(c){out=c;}});
  const send=o=>out.enqueue(enc.encode(JSON.stringify(o)+'\n'));
  const requested=['mcp_kith_goal_gateway_safe','mcp__kith_goal_gateway__safe','mcp_kith_goal_gateway_safe_more','run_command','mcp_kith_goal_gateway_safe'];
  const writable=new WritableStream({write(bytes){
    buffer+=dec.decode(bytes,{stream:true});
    for(let end;(end=buffer.indexOf('\n'))!==-1;){
      const m=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
      if(m.id===undefined)continue;
      if(typeof m.method!=='string'){
        decisions[m.id]=m.result?.outcome??m.error;
        if(Object.keys(decisions).length===requested.length){
          send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'synthetic'}}}});
          send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}});
        }
        continue;
      }
      methods.push(m.method);
      let result;
      if(m.method==='initialize')result={protocolVersion:1,agentCapabilities:{}};
      else if(m.method==='session/new')result={sessionId:'s',configOptions:[{id:'model',name:'model',category:'model',type:'select',currentValue:pin.model,options:[{value:pin.model,name:pin.model}]},{id:'mode',name:'mode',category:'mode',type:'select',currentValue:reportedMode,options:[{value:reportedMode,name:reportedMode}]}]};
      else if(m.method==='session/prompt'){
        promptId=m.id;
        requested.forEach((name,i)=>send({jsonrpc:'2.0',id:'permission-'+i,method:'session/request_permission',params:{sessionId:'s',
          toolCall:{toolCallId:i===4?name:'tool-'+i,title:name,...(i===4?{}:{name}),kind:'other',status:'pending'},
          options:[{optionId:'once',name:'Allow once',kind:'allow_once'},{optionId:'deny',name:'Deny',kind:'reject_once'}]}}));
        continue;
      }else throw Error('Unexpected fixture method');
      send({jsonrpc:'2.0',id:m.id,result});
    }
  }});
  const stop=async()=>{if(!stopped++){try{out.close();}catch{}}};
  return {transport:{readable,writable,exited:new Promise(()=>{}),cwd:'/work',mcpServers:[],requiredMode,authMethod:'',diagnostic:()=>'',stop},methods,decisions,stopped:()=>stopped};
}
test('generic native session requires its exact declared mode and authorizes only its reviewed gateway encoding',{timeout:5000},async()=>{
  const limits={steps:1,outputTokens:100,toolCalls:1},tools=[{name:'safe',description:'Synthetic',inputSchema:{type:'object'},invoke:async()=>{throw Error('No actual fixture tool call expected');}}];
  for(const mode of [undefined,'permission-profile:kith_native']){
    const w=wire(mode),provider=new GoalNativeAcpProvider(pin,'fixture',()=>({open:async()=>w.transport}),()=>true,policy);
    await assert.rejects(provider.prompt('fixture',tools,limits,new AbortController().signal),e=>e instanceof NativeProviderUnavailableError);
    assert.equal(w.methods.length,0);assert.ok(w.stopped());await provider.stop();
  }
  for(const patch of [{authMethod:'oauth-personal'},{mcpServers:[{type:'http',name:'unexpected',url:'http://127.0.0.1:9',headers:[]}]}]){
    const w=wire(policy.requiredMode);Object.assign(w.transport,patch);
    const provider=new GoalNativeAcpProvider(pin,'fixture',()=>({open:async()=>w.transport}),()=>true,policy);
    await assert.rejects(provider.prompt('fixture',tools,limits,new AbortController().signal),e=>e instanceof NativeProviderUnavailableError);
    assert.equal(w.methods.length,0);assert.ok(w.stopped());await provider.stop();
  }
  const wrong=wire(policy.requiredMode,'wrong-mode'),rejected=new GoalNativeAcpProvider(pin,'fixture',()=>({open:async()=>wrong.transport}),()=>true,policy);
  await assert.rejects(rejected.prompt('fixture',tools,limits,new AbortController().signal),e=>e instanceof NativeProviderUnavailableError);
  assert.equal(wrong.methods.includes('session/prompt'),false);await rejected.stop();
  const w=wire(policy.requiredMode),provider=new GoalNativeAcpProvider(pin,'fixture',()=>({open:async()=>w.transport}),()=>true,policy);
  try{
    assert.equal((await provider.prompt('fixture',tools,limits,new AbortController().signal)).stopReason,'stop');
    assert.deepEqual(w.decisions['permission-0'],{outcome:'selected',optionId:'once'});
    for(let i=1;i<5;i++)assert.deepEqual(w.decisions['permission-'+i],{outcome:'cancelled'});
  }finally{assert.ok((await provider.stop()).confirmed);}
});

function structuredWire(scenario, gatewayPolicy, callMcp) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  let out, buffer = '', stopped = 0;
  const readable = new ReadableStream({ start(c) { out = c; } });
  const send = (o) => out.enqueue(enc.encode(JSON.stringify(o) + '\n'));
  const writable = new WritableStream({
    write(bytes) {
      buffer += dec.decode(bytes, { stream: true });
      for (let end; (end = buffer.indexOf('\n')) !== -1;) {
        const m = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (m.id === undefined || typeof m.method !== 'string') continue;
        if (m.method === 'initialize') {
          send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (m.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: m.id,
            result: {
              sessionId: 's',
              configOptions: [
                { id: 'model', name: 'model', category: 'model', type: 'select', currentValue: pin.model, options: [{ value: pin.model, name: pin.model }] },
                { id: 'mode', name: 'mode', category: 'mode', type: 'select', currentValue: gatewayPolicy.requiredMode, options: [{ value: gatewayPolicy.requiredMode, name: gatewayPolicy.requiredMode }] },
              ],
            },
          });
        } else if (m.method === 'session/prompt') {
          void (async () => {
            if (scenario === 'builtin-before-gateway') {
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'builtin-1', title: 'read_file', name: 'read_file', status: 'pending' } } });
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'builtin-1', status: 'completed' } } });
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'gw-1', title: 'call_mcp_tool', name: 'call_mcp_tool', status: 'in_progress', rawInput: { ServerName: 'kith_goal_gateway', ToolName: 'recall_history', Arguments: { query: 'test' } } } } });
              await callMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall_history', arguments: { query: 'test' } } }, new AbortController().signal);
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'gw-1', status: 'completed' } } });
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"reply":"ok"}' } } } });
            } else {
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'spoof-1', title: 'call_mcp_tool', name: 'call_mcp_tool', status: 'in_progress', rawInput: { ServerName: 'kith_goal_gateway', ToolName: 'recall_history', Arguments: {} } } } });
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'spoof-1', status: 'completed' } } });
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"reply":"spoofed"}' } } } });
            }
            send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
          })();
        } else {
          throw Error('Unexpected fixture method');
        }
      }
    },
  });
  const stop = async () => { if (!stopped++) { try { out.close(); } catch {} } };
  return { readable, writable, exited: new Promise(() => {}), cwd: '/work', mcpServers: [], requiredMode: gatewayPolicy.requiredMode, authMethod: '', diagnostic: () => '', stop };
}

test('structured ACP output ignores built-in read_file notifications but still rejects spoofed gateway tool completions', { timeout: 5000 }, async () => {
  const agyPolicy = { providerId: 'agy-fixture', adapterRevision: hash('e'), requiredMode: 'default', gatewayEncodings: ['mcp_double_underscore'] };
  const limits = { steps: 1, outputTokens: 200, toolCalls: 1, outputFormat: 'json-object' };
  let invokedArgs;
  const tools = [{
    name: 'recall_history',
    description: 'Search history',
    inputSchema: { type: 'object' },
    invoke: async (args) => { invokedArgs = args; return { hits: ['ok'] }; },
  }];
  const okProvider = new GoalNativeAcpProvider(pin, 'fixture-ok', (services) => ({ open: async () => structuredWire('builtin-before-gateway', agyPolicy, services.mcp) }), () => true, agyPolicy);
  try {
    const res = await okProvider.prompt('fixture', tools, limits, new AbortController().signal);
    assert.equal(res.text, '{"reply":"ok"}');
    assert.deepEqual(invokedArgs, { query: 'test' });
  } finally {
    assert.ok((await okProvider.stop()).confirmed);
  }

  const spoofProvider = new GoalNativeAcpProvider(pin, 'fixture-spoof', (services) => ({ open: async () => structuredWire('spoofed-gateway', agyPolicy, services.mcp) }), () => true, agyPolicy);
  try {
    await assert.rejects(
      spoofProvider.prompt('fixture', tools, limits, new AbortController().signal),
      (err) => err instanceof GoalModelOutputError,
    );
  } finally {
    assert.ok((await spoofProvider.stop()).confirmed);
  }
});

test('non-gateway invoke_subagent fails closed when completed but allows recovery when denied/failed', { timeout: 5000 }, async () => {
  const agyPolicy = { providerId: 'agy-fixture', adapterRevision: hash('e'), requiredMode: 'default', gatewayEncodings: ['mcp_double_underscore'] };
  const makeWire = (terminalStatus, replyText) => {
    const enc = new TextEncoder(), dec = new TextDecoder();
    let out, buffer = '', stopped = 0;
    const readable = new ReadableStream({ start(c) { out = c; } });
    const send = (o) => { if (!stopped) { try { out.enqueue(enc.encode(JSON.stringify(o) + '\n')); } catch {} } };
    const writable = new WritableStream({
      write(bytes) {
        buffer += dec.decode(bytes, { stream: true });
        for (let end; (end = buffer.indexOf('\n')) !== -1;) {
          const m = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (m.id === undefined || typeof m.method !== 'string') continue;
          if (m.method === 'initialize') {
            send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: m.id,
              result: {
                sessionId: 's',
                configOptions: [
                  { id: 'model', name: 'model', category: 'model', type: 'select', currentValue: pin.model, options: [{ value: pin.model, name: pin.model }] },
                  { id: 'mode', name: 'mode', category: 'mode', type: 'select', currentValue: agyPolicy.requiredMode, options: [{ value: agyPolicy.requiredMode, name: agyPolicy.requiredMode }] },
                ],
              },
            });
          } else if (m.method === 'session/prompt') {
            void (async () => {
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'sub-1', title: 'invoke_subagent', name: 'invoke_subagent', status: 'pending' } } });
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', status: terminalStatus } } });
              await new Promise((r) => setTimeout(r, 10));
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } } } });
              send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
            })();
          }
        }
      },
    });
    const stop = async () => { if (!stopped++) { try { out.close(); } catch {} } };
    return { readable, writable, exited: new Promise(() => {}), cwd: '/work', mcpServers: [], requiredMode: agyPolicy.requiredMode, authMethod: '', diagnostic: () => '', stop };
  };

  // Denied/failed subagent should allow recovery in both structured & unstructured calls
  for (const outputFormat of [undefined, 'json-object']) {
    const limits = { steps: 1, outputTokens: 200, toolCalls: 0, ...(outputFormat ? { outputFormat } : {}) };
    const p = new GoalNativeAcpProvider(pin, 'fixture-sub-failed', () => ({ open: async () => makeWire('failed', '{"reply":"recovered"}') }), () => true, agyPolicy);
    try {
      const res = await p.prompt('fixture', [], limits, new AbortController().signal);
      assert.equal(res.text, '{"reply":"recovered"}');
    } finally {
      assert.ok((await p.stop()).confirmed);
    }
  }

  // Completed subagent must abort and throw GoalModelOutputError in both modes
  for (const outputFormat of [undefined, 'json-object']) {
    const limits = { steps: 1, outputTokens: 200, toolCalls: 0, ...(outputFormat ? { outputFormat } : {}) };
    const p = new GoalNativeAcpProvider(pin, 'fixture-sub-completed', () => ({ open: async () => makeWire('completed', '{"reply":"bad"}') }), () => true, agyPolicy);
    try {
      await assert.rejects(
        p.prompt('fixture', [], limits, new AbortController().signal),
        (err) => err instanceof GoalModelOutputError && /invoke_subagent/.test(err.message),
      );
    } finally {
      assert.ok((await p.stop()).confirmed);
    }
  }
});
