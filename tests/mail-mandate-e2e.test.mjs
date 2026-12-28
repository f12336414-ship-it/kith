import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { WebChannel } from '../dist/adapters/channels/web-channel.js';
import { WebSessions } from '../dist/adapters/channels/web-sessions.js';
import { createMailMandateRoutes } from '../dist/adapters/channels/web-routes-mail-mandates.js';
import { createTaskTimelineRoutes } from '../dist/adapters/channels/web-routes-task-timeline.js';
import { buildTaskTimeline } from '../dist/runtime/tasks/task-timeline.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { TaskLaneManager } from '../dist/runtime/tasks/task-lane.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { KithMcpServer } from '../dist/adapters/capabilities/kith-mcp-server.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { EmailService } from '../dist/adapters/email/email-service.js';

// Real Web/SQLite/TaskLane/MCP/EmailService. Only provider text and the final SMTP transport are synthetic.
// All HTTP requests are loopback and all state belongs to the temporary fixture.
test('paired Web mandate → scheduled task → MCP → SMTP receipt; live owner revocation prevents the next send', {timeout:15000}, async t=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-e2e-')); const s=createSqliteStorage(path.join(ws,'state.sqlite'),ws),bus=new EventBus(),locks=new ResourceLockManager(s.locks),tasks=new TaskStoreService(s.tasks,bus,undefined,s.approvals,()=>({connectionId:'synthetic',name:'Synthetic',model:'fixture',version:1,source:'default'}));
  const sent=[],outputs=[],acct={id:'office',email:'sender@example.test',label:'Test mailbox',secretKey:'MAIL_TEST',isDefault:true};
  const email=new EmailService({get:()=>({emails:[acct]})},{get:()=>'synthetic-test-password'},{
    createSmtpTransport:()=>({sendMail:async msg=>{sent.push(msg);if(sent.length===2)throw Error('synthetic transport timeout');return {messageId:'receipt-'+sent.length,accepted:[...msg.to,...(msg.cc??[]),...(msg.bcc??[])],rejected:[]}},close(){}})
  });
  const notifier={notify:async()=>{}},gate=new TaskApprovalGate(s.tasks,s.approvals,locks,notifier,bus,ws,undefined,{mailMandates:s.mailMandates,senderIdentity:k=>email.senderIdentity(k),checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(i)}), guard=new ExternalActionGuard({repo:s.actions,eventBus:bus,mailMandates:s.mailMandates});
  // These are the same constructor bindings used by production, not an alternate execution path.
  const tools=createInternalToolHandlers({workspaceDir:ws,tasks,email,actionGuard:guard,authorizeToolCall:gate.authorizeToolCall.bind(gate),getTaskSignal:gate.getTaskSignal.bind(gate)});
  const mcp=new KithMcpServer(createInternalToolSpecs(tools,{workspaceDir:ws,run:gate.runTaskTool.bind(gate)}));await mcp.start();guard.start();
  const beforeSecond=Promise.withResolvers(),releaseSecond=Promise.withResolvers();let runs=0;
  const manager=new TaskLaneManager({workspaceDir:ws,taskRepo:s.tasks,approvalRepo:s.approvals,locks,eventBus:bus,approvalGate:gate,notifier,workerProfiles:s.workers,
    listTaskActions: taskId=>s.actions.listByTask(taskId),
    capabilityServer:mcp,externalMcps:{getServersForLane:()=>[],listConfigs:()=>[]},skills:{readSkill:()=>null},memory:{upsertLesson(){},listLessons:()=>[],readCore:()=>''},billing:{record(){}},maintenance:s.maintenance,
    sandbox:{name:'unused',exec:()=>{throw Error('unexpected sandbox')}},
    engine:{name:'synthetic-scripted-provider',createSession:async req=>({sessionId:req.taskId,prompt:async()=>{
      const n=++runs;if(n===2){beforeSecond.resolve();await releaseSecond.promise;}
      const conf=mcp.getMcpServerConfig('task',{taskId:req.taskId}),client=new Client({name:'e2e',version:'1'});
      try{ await client.connect(new StreamableHTTPClientTransport(new URL(conf.url),{requestInit:{headers:{Authorization:conf.headers[0].value}}}));outputs.push(await client.callTool({name:'kith_send_email',arguments:{to:['team@example.test'],subject:'Healthcheck '+n,text:'staging fixture '+n}}));}
      finally{await client.close();}
      return {text:'Synthetic run complete',stopReason:'end_turn',toolCalls:1,durationMs:1};
    },cancel:async()=>{},close:async()=>{}})}
  });
  const sessions=new WebSessions(ws,path.join(ws,'sessions')),web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),[createMailMandateRoutes({store:s.mailMandates,actions:s.actions,localConstraints:s.localConstraints,senderIdentity:k=>email.senderIdentity(k),scopeAvailable:x=>x==='main'}),createChatTaskRoutes({tasks,chat:{},approvals:gate}),createTaskTimelineRoutes(id=>{const d=s.taskTimeline.read(id);return d?buildTaskTimeline(d,{live:manager.activeTaskIds().has(id)}):null;})],bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  let cookie;
  try {
    await web.start();const origin='http://127.0.0.1:'+web.getPort();
    async function post(p,b){const r=await fetch(origin+p,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(b)});const j=await r.json();assert.ok(r.ok,r.status+' '+JSON.stringify(j));return [j,r];}
    // Owner action: pair, preview, then confirm a frozen server-side mandate snapshot.
    const [,pair]=await post('/api/session/pair',{code:sessions.issue()});cookie=pair.headers.get('set-cookie').split(';')[0];
    const draft={scopeId:'main',accountId:'office',recipients:['team@example.test'],timeZone:'UTC',startMinute:0,endMinute:1440,weekdays:[1,2,3,4,5,6,7],dailyLimit:4,expiresAt:new Date(Date.now()+86400000).toISOString()};
    const [view]=await post('/api/mail-mandates/preview',draft),[issued]=await post('/api/mail-mandates/issue',{previewId:view.previewId});
    const m=issued.mandate;
    async function dispatch(title,mandate=m){const [r]=await post('/api/tasks',{kind:'agent-job',title,sideEffect:true,scopeId:'main',payload:{objective:title,mailRequest:{mandateId:mandate.id,recipients:mandate.recipients}}});return r.task.id;}
    async function waitUntil(cb){for(let n=0;n<200&&!cb();n++)await delay(20);assert.ok(cb(),'timeout');}
    // The scheduler picks this up via task.created; the test never calls the handler directly.
    const one=await dispatch('First');await waitUntil(()=>s.tasks.getById(one).receipt);
    assert.equal(outputs.length,1);assert.equal(outputs[0].isError??false,false,JSON.stringify(outputs));assert.equal(sent.length,1);assert.equal(s.actions.listByTask(one)[0].dispatchPhase,'confirmed');
    // Stop the second live task before it enters the controlled SMTP adapter.
    const two=await dispatch('Second - stop before SMTP');await Promise.race([beforeSecond.promise,delay(5000,undefined,{ref:false}).then(()=>{throw Error('worker did not reach the send');})]);
    await post('/api/mail-mandates/'+m.id+'/revoke',{expectedVersion:m.version});releaseSecond.resolve();await waitUntil(()=>s.tasks.getById(two).receipt);
    assert.equal(outputs[1].isError,true);assert.match(JSON.stringify(outputs[1]),/DENY_USER_POLICY|撤销/);assert.equal(sent.length,1);assert.equal(s.approvals.listPending().length,0);
    assert.equal(s.tasks.getById(one).receipt.status,'done');
    assert.equal(s.tasks.getById(two).receipt.status,'failed','the model cannot claim a refused send succeeded');
    assert.equal(s.tasks.getById(one).workerAssignment.workerId,'default');assert.equal(s.tasks.getById(two).workerAssignment.workerId,'default');
    assert.equal(s.workers.history('default').length,2); // Reusing the worker does not carry the earlier mail authority.
    async function timeline(id) {
      const response=await fetch(origin+'/api/tasks/'+id+'/timeline',{headers:{Cookie:cookie}});
      assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
      const data=await response.json(),wire=JSON.stringify(data);
      for(const secret of ['team@example.test','sender@example.test','synthetic-test-password','Healthcheck','staging fixture','receipt-1','synthetic transport timeout'])assert.ok(!wire.includes(secret),secret);
      return data;
    }
    const first=await timeline(one);
    assert.equal(first.task.result.verification,'trusted_external_receipts');
    assert.ok(first.entries.some(e=>e.source==='action'&&e.status==='confirmed'));
    assert.ok(first.entries.some(e=>e.source==='action'&&e.status==='sending'&&e.at));
    assert.equal((await timeline(two)).task.result.verification,'failed');
    // Network ambiguity occurs after actual controlled adapter entry. It is not a safe retry.
    const [replacement]=await post('/api/mail-mandates/preview',draft),[confirmed]=await post('/api/mail-mandates/issue',{previewId:replacement.previewId});
    const three=await dispatch('Third - cannot verify external outcome',confirmed.mandate);
    await waitUntil(()=>s.tasks.getById(three).receipt);
    assert.equal(sent.length,2);assert.equal(s.actions.listByTask(three)[0].status,'uncertain');assert.equal(outputs[2].isError,true);
    const unknown=await timeline(three);assert.equal(unknown.task.result.verification,'needs_review');
    assert.ok(unknown.entries.some(e=>e.source==='action'&&e.status==='needs_review'));
    assert.ok(!unknown.entries.some(e=>e.source==='action'&&e.status==='confirmed'));
    // Reopen the same real database and observe exactly the same uncertain result, without re-sending.
    const reopened=createSqliteStorage(path.join(ws,'state.sqlite'),ws);
    try {const persisted=buildTaskTimeline(reopened.taskTimeline.read(three),{live:false});
      assert.deepEqual(persisted.task.result,unknown.task.result);assert.equal(sent.length,2);
    } finally {reopened.close();}

  }finally{releaseSecond.resolve();await manager.dispose();guard.dispose();await mcp.stop();await web.stop();s.close();fs.rmSync(ws,{recursive:true,force:true});}
});
