import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {MemoryConstraintGuard} from '../dist/runtime/memory/memory-constraint-guard.js';
import {PermissionSession} from '../dist/runtime/permissions/permission-session.js';
import {TaskApprovalGate} from '../dist/runtime/permissions/task-approval-gate.js';
import {EventBus} from '../dist/kernel/event-bus.js';
import {ResourceLockManager} from '../dist/runtime/tasks/resource-lock.js';
import {TaskLifecycleService} from '../dist/runtime/tasks/task-lifecycle-service.js';
import {TaskStoreService} from '../dist/runtime/tasks/task-store-service.js';
import {ExternalMcpManager} from '../dist/adapters/capabilities/mcp-manager.js';
import {decideTaskPermission,isL0ChatPermissionAllowed} from '../dist/runtime/permissions/permission-policy.js';
const options=[{optionId:'yes',kind:'allow_once'},{optionId:'no',kind:'reject_once'}];
const req=(toolName,rawInput={},kind='other')=>({sessionId:'s',toolName,rawInput,kind,title:toolName,options});
const setup=t=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-goal-boundary-'));
  const store=createSqliteStorage(path.join(ws,'kith.db'),ws),bus=new EventBus();
  t.after(()=>{store.close();fs.rmSync(ws,{recursive:true,force:true})});
  return {ws,store,bus};
};

test('an open external action cannot use one-off approval to bypass a possibly matching migrated hard business prohibition',async t=>{
  const {ws,store,bus}=setup(t);
  fs.mkdirSync(path.join(ws,'config'),{recursive:true});
  fs.writeFileSync(path.join(ws,'config/settings.json'),JSON.stringify({approvals:{
    allowAll:true,defaults:{mail:'deny'},scopes:{'ws:safe':{publish:'allow'}},
    targets:[{scopeId:'main',platform:'x',account:'@me',rules:{publish:'deny'}}]}}));
  const settings=new SettingsStore(ws,store.localConstraints);
  const guard=new MemoryConstraintGuard({localConstraints:store.localConstraints});
  const services={getNotices:()=>settings.get().approvalNotices,checkMemoryConstraint:i=>guard.checkAction(i),journal:store.journal};
  const session=new PermissionSession(services);
  const tasks=new TaskStoreService(store.tasks,bus);
  const task=tasks.dispatchTask({kind:'agent-job',scopeId:'main',title:'synthetic review',sideEffect:true}).task;
  const claimed=new TaskLifecycleService(store.tasks).claim(task);
  let notices=0;
  const gate=new TaskApprovalGate(store.tasks,store.approvals,new ResourceLockManager(store.locks),{notify:async()=>{notices++}},bus,ws,undefined,services);
  const active={task:claimed.task,attemptId:claimed.attempt.id,resourceKeys:[],traceEvents:[],signal:new AbortController().signal,onLocksReleased(){}};
  gate.bindActiveTaskLookup(id=>id===task.id?active:undefined);t.after(()=>gate.dispose());
  for(const op of [req('mcp__kith-browser__browser_click',{index:8}),req('mcp__opaque__read',{value:'unknown'},'read'),
    req('kith_sandbox_exec',{command:'synthetic',allowNetwork:true})]){
    const v=session.evaluate(task,op,{workspaceDir:ws});assert.equal(v.decision,'deny');assert.match(v.reason,/开放操作无法证明/);
    assert.equal((await gate.requestPermission(task,[],op,active.traceEvents,active.onLocksReleased)).optionId,'no');
  }
  assert.equal(gate.listPending().length,0);assert.equal(notices,0);
  // Known unrelated reads are still available under a hard business ban.
  const trusted=new Set(['kith-browser']);
  assert.equal(session.evaluate(task,req('mcp__kith-browser__browser_get_state'),{trustedBrowserServers:trusted}).decision,'allow');
  const mailBan=store.localConstraints.listActive().find(r=>r.actionKey==='mail');
  store.localConstraints.revoke(mailBan.id);
  assert.equal(session.evaluate(task,req('mcp__kith-browser__browser_click',{index:2}),{}).decision,'deny','specific publish ban, but actual open destination cannot be verified');
  store.localConstraints.revoke(store.localConstraints.listActive().find(r=>r.actionKey==='publish').id);
  assert.equal(session.evaluate(task,req('mcp__kith-browser__browser_click',{index:2}),{}).decision,'ask');
});

test('trusted browser read derives from mounted native adapter identity, not server name or reported read intent',t=>{
  const {ws}=setup(t),mcps=new ExternalMcpManager(ws,{get:()=>undefined});
  const builtin={command:process.execPath,scriptPath:path.join(ws,'dist/browser.js'),cdpUrl:'http://127.0.0.1:9222',workspaceDir:ws};
  mcps.ensureBuiltinBrowser(builtin);
  const [server]=mcps.getServersForLane('task');
  assert.equal(mcps.isTrustedReadOnlyBrowser(server),true);
  for(const impostor of [{type:'http',name:'kith-browser',url:'https://synthetic.invalid'}, {...server,command:'/tmp/unknown'}, {...server,args:[...server.args,'--unverified']},
    {...server,env:[...server.env,{name:'NODE_OPTIONS',value:'synthetic'}]}]) assert.equal(mcps.isTrustedReadOnlyBrowser(impostor),false);
  const ctx={trustedBrowserServers:new Set([server.name])};
  const read=req('mcp__kith-browser__browser_extract',{maxChars:200},'read');
  assert.equal(decideTaskPermission(read,ctx).decision,'allow');
  assert.equal(decideTaskPermission(read,{}).decision,'ask');
  for(const op of [req('mcp__kith-browser__browser_tabs',{action:'close'}),req('mcp__kith-browser__browser_screenshot',{path:'output.png'}),
    req('mcp__kith-browser__browser_click',{index:1},'read')]) {
    assert.equal(decideTaskPermission(op,ctx).decision,'ask');
    assert.equal(decideTaskPermission(op,{...ctx,readOnly:true}).decision,'deny');
  }
  assert.equal(isL0ChatPermissionAllowed(read,undefined,new Set([server.name])),false);
  for (const opaque of [req('opaque_tool',{command:'git status'},'execute'), req('opaque_tool',{path:'report.txt',command:'echo a'},'edit')]) {
    assert.equal(decideTaskPermission(opaque,{workspaceDir:ws}).decision,'ask');
    assert.equal(decideTaskPermission(opaque,{workspaceDir:ws,readOnly:true}).decision,'deny');
  }
  assert.equal(isL0ChatPermissionAllowed(req('read_file',{path:'report.txt',CommandLine:'echo a'},'read')),false);
});

test('old quiet notification preference still applies when a migrated component forces a composite operation to ask',t=>{
  const {ws,store}=setup(t);
  fs.mkdirSync(path.join(ws,'config'),{recursive:true});
  fs.writeFileSync(path.join(ws,'config/settings.json'),JSON.stringify({approvals:{
    defaults:{shellRead:'ask'},scopes:{},notifications:{'':{shellRead:'inbox',workspaceWrite:'push'}}
  }}));
  const settings=new SettingsStore(ws,store.localConstraints);
  const policy=new MemoryConstraintGuard({localConstraints:store.localConstraints});
  const session=new PermissionSession({getNotices:()=>settings.get().approvalNotices,checkMemoryConstraint:i=>policy.checkAction(i)});
  const v=session.evaluate({id:'task',kind:'agent-job',scopeId:'main',payloadJson:'{}'},req('run_command',{command:'git status && touch draft.txt'},'execute'),
    {workspaceDir:ws,cwd:ws,allowedWriteRoots:[ws]});
  assert.equal(v.decision,'ask');assert.equal(v.rule,'shellRead');assert.equal(v.notification,'inbox');
  assert.ok(v.facts.rules.includes('workspaceWrite'));
});
