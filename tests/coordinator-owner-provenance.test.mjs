import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {createChatTaskRoutes} from '../dist/adapters/channels/web-routes-chat-tasks.js';
import {KithMcpServer} from '../dist/adapters/capabilities/kith-mcp-server.js';
import {createInternalToolSpecs} from '../dist/adapters/capabilities/internal-tools.js';
import {createInternalToolHandlers} from '../dist/runtime/internal-tool-handlers.js';
import {ChatLane} from '../dist/runtime/sessions/chat-lane.js';
import {TaskStoreService} from '../dist/runtime/tasks/task-store-service.js';
import {MemoryService} from '../dist/domain/memory/memory-service.js';
import {BillingService} from '../dist/domain/billing/billing-service.js';
import {MemoryConstraintGuard} from '../dist/runtime/memory/memory-constraint-guard.js';
import {EventBus} from '../dist/kernel/event-bus.js';

test('Paired web owner turn can coordinate; program chat, forged owner body and system followup cannot mint mail grants or plans',async t=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-coordinator-owner-'));
  const store=createSqliteStorage(path.join(ws,'state.sqlite'),ws),bus=new EventBus(),tasks=new TaskStoreService(store.tasks,bus);
  const memory=new MemoryService(ws,store.memory,bus,false);memory.init();
  const guard=new MemoryConstraintGuard({localConstraints:store.localConstraints});
  const mail=store.mailMandates.issue({scopeId:'main',accountId:'box',sender:'fixture@example.test',recipients:['team@example.test'],
    expiresAt:new Date(Date.now()+86400000).toISOString(),dailyLimit:3,timeZone:'UTC',weekdays:[1,2,3,4,5,6,7],startMinute:0,endMinute:1440},'owner:fixture');
  const writes=[],turns=[];let chat,turn=0;
  const handlers=createInternalToolHandlers({workspaceDir:ws,memory,tasks,
    workstreams:{createWorkstream:i=>{writes.push(i);return i;},updateWorkstream:()=>true},
    isVerifiedCoordinatorTurn:()=>chat?.isVerifiedCoordinatorTurn()===true,checkCoordinatorPolicy:i=>guard.checkAction(i),
    getActiveWorkstreamSlug:()=>chat?.getActiveWorkstreamSlug(),getActiveTurnMessageId:()=>chat?.getActiveTurnMessageId()});
  const mcp=new KithMcpServer(createInternalToolSpecs(handlers));await mcp.start();
  async function connect(cfg){const c=new Client({name:'fixture',version:'1'});await c.connect(new StreamableHTTPClientTransport(new URL(cfg.url),{requestInit:{headers:{Authorization:cfg.headers[0].value}}}));return c;}
  const engine={name:'fake',async createSession(o){const sessionId='synthetic-chat';return {sessionId,close:async()=>{},cancel:async()=>{},async prompt(){
    const i=++turn,client=await connect(o.mcpServers[0]);
    const create={slug:'fixture-'+i,title:'Fixture goal',goal:'Synthetic owner task'};
    const dispatch={kind:'agent-job',title:'Synthetic mail '+i,payload:{mailRequest:{mandateId:mail.id,recipients:mail.recipients}},sideEffect:true};
    const options=[{optionId:'allow',kind:'allow_once'},{optionId:'deny',kind:'reject_once'}];
    try {
      const preflight=await o.onPermission({sessionId,title:'Create goal',toolName:'kith_workstream_create',kind:'other',rawInput:create,options});
      const preflightMail=await o.onPermission({sessionId,title:'Dispatch mail',toolName:'kith_dispatch_task',kind:'other',rawInput:dispatch,options});
      // Deliberately call actual MCP even when provider callback denied to test host enforcement.
      const planResult=await client.callTool({name:'kith_workstream_create',arguments:{...create,ownerInput:true}});
      const taskResult=await client.callTool({name:'kith_dispatch_task',arguments:{...dispatch,ownerInput:true}});
      const readResult=await client.callTool({name:'kith_memory_search',arguments:{query:'synthetic'}});
      turns.push({preflight,preflightMail,planResult,taskResult,readResult,verified:chat.isVerifiedCoordinatorTurn()});
      return {text:'synthetic response',stopReason:'end_turn',toolCalls:3,durationMs:1};
    } finally {await client.close();}
  }}}};
  chat=new ChatLane({chatRoDir:ws,workspaceDir:ws,engine,capabilityServer:mcp,memory,tasks,billing:new BillingService(store.usage),
    messageRepo:store.messages,maintenance:store.maintenance,eventBus:bus});
  const sessions=new WebSessions(ws,path.join(ws,'sessions')),web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),[
    createChatTaskRoutes({chat,tasks,approvals:{listPending:()=>[],resolve:()=>null}}),
  ],bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();t.after(async()=>{await web.stop();await chat.dispose();await mcp.stop();store.close();fs.rmSync(ws,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+web.getPort();
  async function post(url,body,headers={}){return fetch(origin+url,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});}
  const pair=await post('/api/session/pair',{code:sessions.issue()});assert.equal(pair.status,200);
  const owner={Cookie:pair.headers.get('set-cookie').split(';')[0]},program={Authorization:'Bearer '+web.getAuthToken()};
  const first=await post('/api/chat/send',{text:'synthetic bearer input',ownerInput:true,scopeId:'main'},program);assert.equal(first.status,403);
  assert.equal(chat.getHistory(50,'main').length,0,'bearer text never reaches persistent dialogue');
  for(const suffix of ['new','compact','summary/clear','stop']) assert.equal((await post('/api/chat/'+suffix,{scopeId:'main'},program)).status,403,suffix);
  assert.equal(turns.length,0);assert.equal(chat.getHistory(50,'main').length,0);
  const second=await post('/api/chat/send',{text:'synthetic paired owner',scopeId:'main'},owner);assert.equal(second.status,200);
  await chat.sendMessage('synthetic machine completion',{systemTrigger:true,taskId:'system-fixture',ownerInput:true,scopeId:'main'});
  assert.equal(turns.length,2);
  for(const [i,res] of turns.entries()){
    const authorized=i===0;
    assert.equal(res.verified,authorized);assert.equal(res.preflight.optionId,authorized?'allow':'deny');
    assert.equal(res.preflightMail.optionId,authorized?'allow':'deny');
    assert.equal(res.planResult.isError===true,!authorized);assert.equal(res.taskResult.isError===true,!authorized);
    assert.notEqual(res.readResult.isError,true);
  }
  assert.equal(writes.length,1);assert.equal(writes[0].slug,'fixture-1');
  const [task]=tasks.listTasks();assert.equal(tasks.listTasks().length,1);assert.equal(task.originKind,'user_chat');
  assert.equal(store.mailMandates.getTaskGrant(task.id).mandateId,mail.id);
  assert.equal(chat.isVerifiedCoordinatorTurn(),false);
  assert.ok(!chat.getHistory(50,'main').some(m=>m.content.includes('synthetic bearer input')));
  const stale=await connect(mcp.getMcpServerConfig('chat'));try {
    assert.equal((await stale.callTool({name:'kith_workstream_create',arguments:{slug:'stale',title:'stale',goal:'stale'}})).isError,true);
  }finally{await stale.close();}
});
