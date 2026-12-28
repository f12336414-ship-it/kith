import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { ExternalMcpManager } from '../dist/adapters/capabilities/mcp-manager.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { taskResources, attachTaskMemoryDelegation } from '../dist/runtime/tasks/task-resources.js';
import { decideTaskPermission } from '../dist/runtime/permissions/permission-policy.js';
import { connectExternalMcpTools } from '../dist/adapters/engines/llm/mcp-tool-bridge.js';
import { AcpEngine } from '../dist/adapters/engines/acp/acp-engine.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const external = (name, url='http://127.0.0.1:1/mcp') => ({ name, transport:'http', url, allowedLanes:['task'], tags:['browser'], enabled:true, riskLevel:'medium' });
const server = (name,url) => ({name,type:'http',url,headers:[]});
const task = {kind:'research',scopeId:'main',title:'synthetic',payloadJson:'{}',queueProfile:'fast'};
const wsFor = t => {const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-mcp-namespace-'));t.after(()=>fs.rmSync(ws,{recursive:true,force:true}));return ws;};

test('paired config API rejects normalized duplicates and reserved host names without replacing valid config; invalid on-disk configuration cannot mount', async t=>{
  const ws=wsFor(t),mcps=new ExternalMcpManager(ws,{get:()=>undefined});
  const builtin={command:process.execPath,scriptPath:path.join(ws,'dist/browser.js'),cdpUrl:'http://127.0.0.1:9222',workspaceDir:ws};
  mcps.ensureBuiltinBrowser(builtin);
  const valid=mcps.listConfigs(), [trusted]=mcps.getServersForLane('task');
  assert.equal(mcps.isTrustedReadOnlyBrowser(trusted),true);
  assert.deepEqual([...taskResources(task,mcps).trustedBrowserServers],['kith-browser']);
  const sessions=new WebSessions(ws,path.join(ws,'sessions'));
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),
    [createAuthSettingsRoutes({externalMcps:mcps})],new EventBus(),{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();t.after(()=>web.stop());
  const origin='http://127.0.0.1:'+web.getPort();
  const paired=await fetch(origin+'/api/session/pair',{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify({code:sessions.issue()})});
  assert.equal(paired.status,200);
  const Cookie=paired.headers.get('set-cookie').split(';')[0];
  const put=servers=>fetch(origin+'/api/mcps',{method:'PUT',headers:{Cookie,Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({servers})});
  const invalids=[
    [...valid,external('kith-browser')],[...valid,external('KITH-BROWSER')],
    [...valid,external('_kith-browser_')],[external('foo bar'),external('FOO_BAR')],
    [external('kith-core')],[external('KITH-CORE')],[external('kith-memory-delegated')],[external('_KITH-MEMORY-DELEGATED_')],
    [external('namespace__other')],[...valid,{...external('KITH-BROWSER'),enabled:false}],
  ];
  for(const configs of invalids){
    assert.equal((await put(configs)).status,400);
    assert.deepEqual(mcps.listConfigs(),valid);
    assert.throws(()=>mcps.saveConfigs(configs),/MCP 服务/);
  }
  const corrupt=[...valid,external('KITH-BROWSER')];fs.writeFileSync(path.join(ws,'config/mcp.json'),JSON.stringify({servers:corrupt}));
  const restarted=new ExternalMcpManager(ws,{get:()=>undefined});
  restarted.ensureBuiltinBrowser(builtin);
  assert.throws(()=>restarted.getServersForLane('task'),/冲突/);
  assert.throws(()=>taskResources(task,restarted),/冲突/);
  assert.deepEqual((await (await fetch(origin+'/api/mcps',{headers:{Cookie}})).json()).servers,corrupt);
  const faultyPort={listConfigs:()=>valid,getServersForLane:()=>[trusted,server('KITH-BROWSER','http://127.0.0.1:1/mcp')],isTrustedReadOnlyBrowser:s=>s===trusted};
  assert.throws(()=>taskResources(task,faultyPort),/冲突/);
  assert.equal((await put(valid)).status,200);
  assert.deepEqual([...taskResources(task,restarted).trustedBrowserServers],['kith-browser']);
  await assert.rejects(attachTaskMemoryDelegation({engine:{name:'test'}},task,{},[server('kith-memory-delegated','http://127.0.0.1:1/mcp')]),/记忆租约/);
});

test('LLM bridge and ACP reject ambiguous mounts before any connect/spawn; unique opaque external reads still require permission',async t=>{
  let connected=0,calls=0,permissions=0,duplicateTools=false;
  const httpSrv=http.createServer(async (req,res)=>{
    connected++;
    const mcp=new McpServer({name:'synthetic',version:'1'});
    for(const name of duplicateTools ? ['browser_get_state','BROWSER_GET_STATE'] : ['browser_get_state','tool__nested']){
      mcp.registerTool(name,{},async()=>{calls++;return {content:[{type:'text',text:'synthetic'}]};});
    }
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
    res.on('close',()=>{void transport.close();void mcp.close();});
    await mcp.connect(transport);await transport.handleRequest(req,res);
  });
  await new Promise(r=>httpSrv.listen(0,'127.0.0.1',r));t.after(()=>{httpSrv.closeAllConnections();return new Promise(r=>httpSrv.close(r));});
  const url='http://127.0.0.1:'+httpSrv.address().port+'/mcp';
  const onPermission=async req=>{
    permissions++;const v=decideTaskPermission(req,{trustedBrowserServers:new Set(['kith-browser'])});
    return {outcome:'selected',optionId:v.decision==='allow'?'allow':'deny'};
  };
  const acp=new AcpEngine({preset:'custom',customCommand:'/must-not-launch-nonexistent'});t.after(()=>acp.dispose());
  for(const names of [['kith-browser','KITH-BROWSER'],['demo foo','DEMO_FOO'],['kith-core','_KITH-CORE_'],['kith-memory-delegated','KITH-MEMORY-DELEGATED']]){
    const mounts=names.map(n=>server(n,url));
    await assert.rejects(connectExternalMcpTools(mounts,'test',{onPermission}),/冲突/);
    await assert.rejects(acp.createSession({lane:'task',cwd:os.tmpdir(),mcpServers:mounts,onPermission}),/冲突/);
  }
  assert.equal(connected,0);assert.equal(permissions,0);assert.equal(calls,0);
  const bridge=await connectExternalMcpTools([server('untrusted',url)],'test',{onPermission});
  try{
    assert.deepEqual(bridge.warnings,[]);
    for(const name of ['mcp__untrusted__browser_get_state','mcp__untrusted__tool__nested']){
      const denied=await bridge.tools[name].execute({},{toolCallId:name,messages:[]});
      assert.equal(denied.denied,true);
    }
    assert.equal(permissions,2);assert.equal(calls,0);
  }finally{await bridge.close();}
  let active=true;
  const revoked=await connectExternalMcpTools([server('unique',url)],'revoked',{
    onPermission:async()=>{ active=false;return {outcome:'selected',optionId:'allow'}; },
    isExecutionActive:()=>active,
  });
  try {
    const denied=await revoked.tools.mcp__unique__browser_get_state.execute({},{toolCallId:'stale',messages:[]});
    assert.equal(denied.denied,true);assert.match(denied.reason,/plan no longer active/);assert.equal(calls,0);
  } finally { await revoked.close(); }
  duplicateTools=true;
  const badTools=await connectExternalMcpTools([server('untrusted',url)],'duplicate-tools',{onPermission});
  try{
    assert.deepEqual(Object.keys(badTools.tools),[]);
    assert.match(badTools.warnings.join(' '),/collide/);
    assert.equal(calls,0);
  }finally{await badTools.close();}
});
