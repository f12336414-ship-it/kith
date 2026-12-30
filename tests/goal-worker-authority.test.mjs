import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {KithMcpServer} from '../dist/adapters/capabilities/kith-mcp-server.js';
import {createInternalToolSpecs} from '../dist/adapters/capabilities/internal-tools.js';
import {createInternalToolHandlers} from '../dist/runtime/internal-tool-handlers.js';
import {TaskApprovalGate} from '../dist/runtime/permissions/task-approval-gate.js';
import {TaskLifecycleService} from '../dist/runtime/tasks/task-lifecycle-service.js';
import {TaskStoreService} from '../dist/runtime/tasks/task-store-service.js';
import {ResourceLockManager} from '../dist/runtime/tasks/resource-lock.js';
import {MemoryConstraintGuard} from '../dist/runtime/memory/memory-constraint-guard.js';
import {WslDockerSandbox} from '../dist/adapters/sandbox/wsl-docker-sandbox.js';
import {resolveSafeSandboxWorkDir} from '../dist/runtime/permissions/permission-paths.js';
import {decideTaskPermission} from '../dist/runtime/permissions/permission-policy.js';
import {EventBus} from '../dist/kernel/event-bus.js';
import {until} from './wait-for.mjs';

const opts=[{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}];
const req=(name,rawInput)=>({sessionId:'synthetic',title:name,toolName:name,kind:'other',rawInput,options:opts});

function fixture(t,{binding=true}={}) {
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-plan-worker-'));
  const store=createSqliteStorage(path.join(ws,'state.sqlite'),ws),bus=new EventBus(),tasks=new TaskStoreService(store.tasks,bus);
  const local=new MemoryConstraintGuard({localConstraints:store.localConstraints});
  const active=new Map(), writes=[];let live=true, coordinatorScope='alpha',check=true;
  const gate=new TaskApprovalGate(store.tasks,store.approvals,new ResourceLockManager(store.locks),{notify:async()=>{}},bus,ws,undefined,{
    checkMemoryConstraint:i=>local.checkAction(i),...(binding?{isTaskPlanActive:()=>live}:{})});
  gate.bindActiveTaskLookup(id=>active.get(id));
  const lifecycle=new TaskLifecycleService(store.tasks);
  function add(input,trusted) {
    const task=tasks.dispatchTask({title:input.title||'synthetic',scopeId:input.scopeId||'ws:alpha',kind:input.kind,payload:input.payload||{},sideEffect:true},undefined,trusted).task;
    const claimed=lifecycle.claim(task);
    active.set(task.id,{task:claimed.task,attemptId:claimed.attempt.id,resourceKeys:[],traceEvents:[],onLocksReleased(){},signal:new AbortController().signal});
    return claimed.task;
  }
  const handlers=createInternalToolHandlers({workspaceDir:ws,tasks,memory:{appendInbox:()=>writes.push('inbox'),upsertLesson:i=>({id:'lesson',...i})},
    workstreams:{updateWorkstream:(slug,patch)=>{writes.push(['progress',slug,patch]);return true;},createWorkstream:i=>{writes.push(['create',i]);return i;}},
    cancelTask:async(id)=>{writes.push(['cancel',id]);return {cancelled:true};},
    proactive:{scheduleWakeup:i=>writes.push(['wake',i]),recordDirectNotice:()=>({id:'notice'})},
    monitorRepo:{upsertPlan:i=>{writes.push(['monitor',i]);return i;},listPlans:()=>[]},
    subscriptionRepo:{upsertSubscription:i=>{writes.push(['subscription',i]);return i;},listSubscriptions:()=>[]},
    authorizeToolCall:gate.authorizeToolCall.bind(gate),getTaskSignal:gate.getTaskSignal.bind(gate),
    getActiveWorkstreamSlug:()=>coordinatorScope,isVerifiedCoordinatorTurn:()=>true,checkCoordinatorPolicy:i=>check?local.checkAction(i):{decision:'deny',reason:'owner deny'},
  });
  t.after(()=>{gate.dispose();store.close();fs.rmSync(ws,{recursive:true,force:true});});
  return {store,bus,tasks,gate,active,handlers,ws,writes,add,setLive:b=>{live=b},setScope:s=>{coordinatorScope=s},setCheck:b=>{check=b}};
}

test('Real per-task MCP token cannot impersonate coordinator or dispatch plan children',async t=>{
  const h=fixture(t),worker=h.add({kind:'workstream-step'}),ordinary=h.add({kind:'agent-job',title:'ordinary'});
  const mcp=new KithMcpServer(createInternalToolSpecs(h.handlers,{workspaceDir:h.ws,run:h.gate.runTaskTool.bind(h.gate)}));await mcp.start();
  const clients=[];
  t.after(async()=>{for(const c of clients)await c.close();await mcp.stop()});
  async function connect(lane,taskId) {
    const cfg=mcp.getMcpServerConfig(lane,taskId?{taskId}:undefined),client=new Client({name:'synthetic',version:'1.0.0'});
    clients.push(client); await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url),{requestInit:{headers:{Authorization:cfg.headers[0].value}}}));return client;
  }
  const wc=await connect('task',worker.id),ac=await connect('task',ordinary.id),cc=await connect('chat');
  const names=(await wc.listTools()).tools.map(t=>t.name);
  for(const name of ['kith_workstream_create','kith_schedule_wakeup','kith_monitor_plan_save','kith_subscription_save'])assert.ok(!names.includes(name));
  const bad=await wc.callTool({name:'kith_memory_save',arguments:{target:'project',projectName:'alpha',content:'forged',lane:'chat',taskId:ordinary.id}});
  assert.equal(bad.isError,true);
  const core=await wc.callTool({name:'kith_memory_save',arguments:{target:'core',content:'forged personal memory'}});assert.equal(core.isError,true);
  await assert.rejects(h.handlers.memorySave({target:'core',content:'forged'},{lane:'task',taskId:worker.id}),/计划执行任务/);
  for(const name of ['kith_memory_correct','kith_memory_forget']) assert.equal((await h.gate.authorizeToolCall(worker.id,name,{})).approved,false);
  const deny=await wc.callTool({name:'kith_dispatch_task',arguments:{kind:'agent-job',title:'forged',payload:{role:'coordinator',parentTaskId:ordinary.id}}});
  assert.equal(deny.isError,true);
  const cancel=await wc.callTool({name:'kith_cancel_task',arguments:{taskId:ordinary.id}});assert.equal(cancel.isError,true);
  assert.equal(h.gate.listPending().length,0,'system authority cannot be overridden by approval');
  const direct=()=>h.handlers.memorySave({target:'project',projectName:'alpha',content:'forged'},{lane:'task',taskId:worker.id});
  await assert.rejects(direct,/协调/);
  await assert.rejects(h.handlers.scheduleWakeup({topicKey:'x',note:'bad',wakeAtIso:'2027-01-01T00:00:00Z'},{lane:'task',taskId:worker.id}),/协调/);
  assert.throws(()=>h.tasks.dispatchTask({kind:'agent-job',title:'bypass',scopeId:'ws:alpha',payload:{}},undefined,{origin:'subtask',parentTaskId:worker.id}),/禁止自行派发/);
  assert.throws(()=>h.tasks.dispatchTask({kind:'mission-step',title:'forged',scopeId:'ws:alpha',payload:{}},undefined,{origin:'user_chat'}),/调度器/);
  const read=await wc.callTool({name:'kith_inspect_task',arguments:{taskId:worker.id}});assert.notEqual(read.isError,true);
  const normal=await ac.callTool({name:'kith_dispatch_task',arguments:{kind:'agent-job',title:'child',payload:{}}});assert.notEqual(normal.isError,true);
  const child=h.store.tasks.listActive().find(task=>task.parentTaskId===ordinary.id);assert.equal(child.scopeId,'ws:alpha');
  await assert.rejects(h.handlers.cancelTask(worker.id,{lane:'task',taskId:ordinary.id}),/自己派发/);
  await h.handlers.cancelTask(child.id,{lane:'task',taskId:ordinary.id});
  const good=await cc.callTool({name:'kith_memory_save',arguments:{target:'project',projectName:'alpha',content:'verified evidence'}});
  assert.notEqual(good.isError,true);
  assert.deepEqual(h.writes,[['cancel',child.id],['progress','alpha',{content:'verified evidence'}]]);
  h.setCheck(false);
  const blocked=await cc.callTool({name:'kith_memory_save',arguments:{target:'project',projectName:'alpha',content:'blocked'}});
  assert.equal(blocked.isError,true);
  assert.equal(h.writes.length,2);
  h.setCheck(true);
  const cross=await cc.callTool({name:'kith_memory_save',arguments:{target:'project',projectName:'other',content:'cross scope'}});
  assert.equal(cross.isError,true);
});

test('Persisted mission or revision-bound workstream tasks cannot use stale approval after cancellation, missing checker fails closed', async t=>{
  const h=fixture(t),worker=h.add({kind:'mission-step'}, {origin:'mission',missionId:'mission_fixture',missionNodeId:'node_fixture'});
  const current=h.active.get(worker.id);
  const pending=h.gate.requestPermission(worker,[],req('kith_sandbox_exec',{command:'ls'}),current.traceEvents,()=>{});
  await until(()=>h.gate.listPending().length===1);
  h.setLive(false);
  h.gate.resolve(h.gate.listPending()[0].id,'approved');
  assert.equal((await pending).optionId,'no');
  assert.equal((await h.gate.authorizeToolCall(worker.id,'kith_inspect_task',{taskId:worker.id})).approved,false);
  const wave=h.add({kind:'workstream-step',payload:{executionSlice:{planBodyRevision:'fixture'}}});
  assert.equal((await h.gate.authorizeToolCall(wave.id,'kith_inspect_task',{taskId:wave.id})).approved,false);
  const old=h.add({kind:'workstream-step',title:'legacy'});
  const allow=await h.gate.authorizeToolCall(old.id,'kith_inspect_task',{taskId:old.id});assert.equal(allow.approved,true);allow.release();
  const no=fixture(t,{binding:false}),mission=no.add({kind:'mission-step'},{origin:'mission',missionId:'mission',missionNodeId:'node'});
  assert.equal((await no.gate.authorizeToolCall(mission.id,'kith_inspect_task',{taskId:mission.id})).approved,false);
});

test('A sandbox or native file operation cannot mount or overwrite global plan/config control data',async t=>{
  const h=fixture(t);
  const project=path.join(h.ws,'memory','projects');fs.mkdirSync(project,{recursive:true});
  fs.mkdirSync(path.join(h.ws,'sandbox'),{recursive:true});
  const alias=path.join(h.ws,'sandbox','alias');fs.symlinkSync(project,alias,'dir');
  for(const rel of ['memory','memory/projects']) assert.throws(()=>resolveSafeSandboxWorkDir(h.ws,rel),/sensitive/);
  const sandbox=new WslDockerSandbox({image:'local/debian:13'});
  for(const d of [project,alias]) await assert.rejects(sandbox.exec({workspaceRoot:h.ws,workDir:d,command:'true'}),/sensitive|protected/);
  for(const path of ['config/settings.json','memory/projects/alpha.md']) {
    assert.equal(decideTaskPermission({...req('edit_file',{path,content:'forged'}),kind:'edit'}, {workspaceDir:h.ws}).decision,'deny');
  }
});
