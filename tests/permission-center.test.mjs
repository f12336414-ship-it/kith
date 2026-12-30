import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { createGoalPermissionRoutes } from '../dist/adapters/channels/web-routes-goal-permissions.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { until } from './wait-for.mjs';

const options = ['allow_once','reject_once'].map(kind => ({kind, name:kind, optionId:kind}));
const command = CommandLine => ({toolName:'run_command',kind:'execute',rawInput:{CommandLine},title:'read-only',options});
const tool = (toolName,rawInput={}) => ({ toolName,rawInput,title:toolName,kind:'other',options });
const target = {scopeId:'ws:alpha',platform:'x',account:'@me'};
const post = {platform:'x',account:'@me',actionType:'publish',content:'private draft'};
const decide = (req,ctx={}) => decideTaskPermission(req,{scopeId:target.scopeId, ...ctx});

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-center-'));
  const file=path.join(dir,'kith.db');
  const store=createSqliteStorage(file,dir), bus=new EventBus(), settings=new SettingsStore(dir);
  const tasks = new TaskStoreService(store.tasks,bus);
  const task = tasks.dispatchTask({kind:'workstream-step',project:'alpha',title:'post',payload:{autonomy:'full'}}).task;
  const claimed = new TaskLifecycleService(store.tasks).claim(task);
  const signal = new AbortController().signal, notifications=[], chat=[];
  const active = {task:claimed.task,attemptId:claimed.attempt.id,resourceKeys:['browser'],traceEvents:[],onLocksReleased(){},signal};
  let notices=[];
  const guard=new MemoryConstraintGuard({localConstraints:store.localConstraints});
  const add=(actionKey,effect,scopeKey='global')=>store.localConstraints.upsert({scopeKey,actionKey,effect,sourceText:'owner fixture '+actionKey});
  const gate = new TaskApprovalGate(store.tasks,store.approvals,new ResourceLockManager(store.locks),
    {notify:async(...args)=>{notifications.push(args)}},bus,dir,undefined,{
      getNotices:()=>notices,journal:store.journal,lookup:id=>store.actions.getById(id),
      recordChatNotice:(...args)=>chat.push(args),
      mailMandates:store.mailMandates,senderIdentity:()=>({id:'fixture',email:'mail@example.test'}),
      checkMemoryConstraint:i=>guard.checkAction(i),
    });
  gate.bindActiveTaskLookup(id=>id===task.id?active:undefined);
  t.after(()=>{gate.dispose();store.close();fs.rmSync(dir,{recursive:true,force:true})});
  const pending=()=>gate.listPending()[0];
  const run=req=>gate.requestPermission(task,active.resourceKeys,req,active.traceEvents,active.onLocksReleased);
  const routes=[createGoalPermissionRoutes({localConstraints:store.localConstraints,journal:store.journal}),
    createChatTaskRoutes({approvals:gate})];
  async function api(pathname,body,method=body?'POST':'GET',ownerSessionKey='synthetic-owner'){
    let result;
    for (const route of routes) if (await route.handle({method,url:{pathname},authenticated:true,ownerSessionKey,res:{setHeader:()=>{}},readJson:async()=>body,
      sendJson:(code,data)=>{assert.equal(code,200);result=data}}))return result;
    assert.fail('no route '+pathname);
  }
  return {dir,store,settings,add,setNotices:v=>{notices=v;},gate,pending,run,active,task,bus,tasks,notifications,chat,api};
}

test('Fixed system defaults preserve hard floors; notifications inherit exact scope/platform/account without granting rights',()=>{
  const notices=[
    {rule:'publish',mode:'digest'},
    {scopeId:target.scopeId,rule:'publish',mode:'inbox'},
    {...target,rule:'publish',mode:'digest'},
    {...target,rule:'reply',mode:'inbox'},
  ];
  const reserve=(args={},opts={})=>decide(tool('kith_action_reserve',{...post,...args}),{notices,fullWorkstream:true,...opts});
  assert.equal(reserve({account:'@ME',platform:'twitter.com'}).decision,'ask');
  assert.equal(reserve().notification,'digest');
  assert.equal(reserve({account:'@you'}).notification,'inbox');
  assert.equal(reserve({platform:'cnblogs'}).notification,'inbox');
  assert.equal(reserve({}, {scopeId:'ws:beta'}).notification,'digest');
  assert.equal(reserve({actionType:'reply'}).notification,'inbox');
  assert.equal(reserve({}, {limited:true}).decision,'ask');
  assert.equal(reserve({}, {readOnly:true}).decision,'deny');
  assert.equal(reserve({actionType:'other'}).decision,'ask');
  assert.equal(decide(tool('kith_action_reserve',{...post,account:''}),{fullWorkstream:true}).decision,'ask');
});

test('Differentiate inline ACP commands, mixed scripts, controlled tools and hard boundaries',()=>{
  const check=(req,rule,decision)=>{
    const v=decide(req,{workspaceDir:process.cwd()});
    assert.deepEqual([v.rule,v.decision],[rule,decision]);
    return v;
  };
  const inline=command('python3 query.py');
  inline.toolName=inline.rawInput.CommandLine;
  check(inline,'unverifiedShell','redirect');
  check({...inline,toolName:'mcp__foreign__execute'},'externalTool','ask');
  check(command('cat .env'),'protected','deny');
  check(command('touch /etc/config'),'outside','ask');
  check({...tool('delete_file',{path:'old.txt'}),kind:'delete'},'deleteFile','ask');
  check(tool('kith_memory_save',{target:'project',projectName:'alpha'}),'protected','deny');
  check(tool('kith_memory_save',{target:'project',projectName:'other'}),'protected','deny');
  check(tool('kith_lesson_feedback'),'memory','allow');
  check(tool('kith_save_skill'),'skill','ask');
  check(tool('kith_read_public_page',{url:'https://juejin.cn/user/123'}),'publicRead','allow');
  check(tool('kith_hf_files'),'publicRead','allow');
  check(tool('kith_drive_connect'),'helper','allow');
  const mixed=check(command('date && touch x'),'workspaceWrite','allow');
  assert.deepEqual(new Set(mixed.facts.rules),new Set(['shellRead','workspaceWrite']));
});

test('An inbox-only approval pauses without external messages; no task/scope grant, bearer cannot approve, and a live restriction wins',async t=>{
  const h=fixture(t);
  h.add('shellRead','ask');
  h.setNotices([{rule:'shellRead',mode:'inbox'}]);
  const first=h.run(command('date'));
  await until(h.pending);
  const request=(await h.api('/api/approvals')).approvals[0];
  assert.notEqual(request.explanation.reusable, true);
  assert.equal(h.store.tasks.getById(h.task.id).status,'waiting_approval');
  assert.deepEqual(h.notifications,[]);assert.deepEqual(h.chat,[]);
  const endpoint='/api/approvals/'+request.id+'/resolve';
  for(const grant of ['scope','task']) await assert.rejects(h.api(endpoint,{decision:'approved',grant}),{statusCode:400});
  await assert.rejects(h.api(endpoint,{decision:'approved',grant:'once'},'POST',null),{statusCode:403});
  await h.api(endpoint,{decision:'approved',grant:'once'});
  assert.equal((await first).optionId,'allow_once');
  const again=h.run(command('git status'));await until(h.pending);
  h.add('shellRead','forbid');
  h.gate.resolve(h.pending().id,'approved');
  assert.equal((await again).optionId,'reject_once');
  assert.equal(h.store.journal.recent(5)[0].decision,'deny');
});

test('Approval never expands to a scope or task for high risk tools, including mail and installs',async t=>{
  const h=fixture(t);
  for(const op of [tool('kith_action_reserve',post),tool('kith_send_email',{to:['target@example.test'],subject:'test',text:'synthetic'}),tool('kith_register_l2_tool'),tool('task_budget')]){
    const r=h.run(op);await until(h.pending);
    const id=h.pending().id;
    assert.notEqual(h.pending().explanation.reusable, true);
    const endpoint='/api/approvals/'+id+'/resolve';
    await assert.rejects(h.api(endpoint,{decision:'approved',grant:'scope'}),{statusCode:400});
    await assert.rejects(h.api(endpoint,{decision:'approved',grant:'task'}),{statusCode:400});
    await h.api(endpoint,{decision:'approved',grant:'once'});
    assert.equal((await r).optionId,'allow_once');
    const repeat=h.run(op);await until(h.pending);
    assert.notEqual(h.pending().id,id);
    await h.api('/api/approvals/'+h.pending().id+'/resolve',{decision:'denied'},'POST',null);
    assert.equal((await repeat).optionId,'reject_once');
  }
});

test('Real MCP spec reconciles once with no nested lease. Manual receipt confirmation and unlocking each require consent', {timeout:6000},async t=>{
  const h=fixture(t);
  const guard = new ExternalActionGuard({repo:h.store.actions,eventBus:h.bus});
  function reserve(content,scopeId=target.scopeId){
    const result=guard.reserve({...post,taskId:'prior-task',scopeId,content});
    guard.reconcileTaskEnd('prior-task');
    return result.actionId;
  }
  const confirmed=reserve('public post');
  const unlocked=reserve('never published');
  const other=reserve('other','ws:beta');
  const handlers=createInternalToolHandlers({tasks:h.tasks,actionGuard:guard,
    authorizeToolCall:(...args)=>h.gate.authorizeToolCall(...args)});
  const specs=createInternalToolSpecs(handlers,{workspaceDir:h.dir,run:(...args)=>h.gate.runTaskTool(...args)});
  const reconcile=specs.find(s=>s.name==='kith_action_reconcile');
  const execute=args=>reconcile.execute(args,{lane:'task',taskId:h.task.id});
  const done={actionId:confirmed,status:'confirmed',externalId:'e1',externalUrl:'https://example.org/posts/1',note:'verified'};
  const confirmation=execute(done);await until(h.pending);
  h.gate.resolve(h.pending().id,'approved');
  assert.equal((await confirmation).updated,true);
  assert.equal(h.pending(),undefined);
  await assert.rejects(execute({...done,actionId:other}),/denied/);
  const release={actionId:unlocked,status:'failed_safe',note:'verified absent'};
  const attempt=h.run(tool('mcp__kith-core__kith_action_reconcile',release));
  await until(h.pending);
  assert.equal(h.pending().explanation.rule,'unlock');
  assert.equal(h.pending().explanation.account,'@me');
  assert.equal(h.store.actions.getById(unlocked).status,'uncertain');
  h.gate.resolve(h.pending().id,'approved');
  await attempt;
  assert.equal((await execute(release)).updated,true);
  assert.equal(h.store.actions.getById(unlocked).status,'failed_safe');
  assert.equal(h.notifications.length,2);
  assert.equal(h.store.journal.recent(20).filter(e=>e.rule==='unlock').length,1);
});

test('Digest batches pending IDs without also pushing on arrival or including completed requests',async t=>{
  const {ApprovalQueue}=await import('../dist/runtime/permissions/approval-queue.js');
  const h=fixture(t), sent=[], chat=[];
  const queue=new ApprovalQueue(h.store.approvals,h.bus,{notify:async(...args)=>{sent.push(args)}},h.dir,
    h.store.journal,(...args)=>chat.push(args),40);
  t.after(()=>queue.clear());
  const req=tool('task_budget');
  const v={...decide(req), notification:'digest'};
  const create=()=>queue.create(h.task,req,v,v.detail,'');
  const a=create(),b=create(),c=create();
  a.announce();b.announce();c.announce();
  queue.resolve(a.id,'denied');
  assert.equal(sent.length,0);
  await until(()=>sent.length);
  assert.equal(sent.length,1);assert.equal(chat.length,1);
  assert.ok(!sent[0][1].includes(a.id));
  assert.ok(sent[0][1].includes(b.id)&&sent[0][1].includes(c.id));
  queue.clear();
});

test('Goal permission centre reports actual audit and restrictions, without authority-expanding suggestions or raw commands',async t=>{
  const h=fixture(t);h.add('shellRead','ask');
  for(let i=0;i<3;i++){
    const r=h.run(command('ls private-name.txt'));await until(h.pending);
    h.gate.resolve(h.pending().id,'approved');await r;
  }
  const entryCount=h.store.journal.recent(100).length;
  const result=await h.api('/api/permissions');
  assert.deepEqual(result.policy,{mode:'goal',onceOnly:true});
  assert.ok(result.restrictions.some(r=>r.actionKey==='shellRead'));
  assert.ok(result.capabilities.some(r=>r.id==='mail.send'&&r.mode==='mandate'));
  assert.ok(result.audit.length>=3);
  assert.ok(!Object.hasOwn(result,'suggestions')&&!Object.hasOwn(result,'effective'));
  assert.doesNotMatch(JSON.stringify(result),/private-name/);
  assert.equal(h.store.journal.recent(100).length,entryCount);
  assert.ok(!Object.hasOwn(h.settings.get(),'approvals'));
  await assert.rejects(h.api('/api/permissions',undefined,'GET',null),{statusCode:403});
});



test('Read-only and reconcile modes permit strictly read-only browser_exec verbs while denying writes and control targets', () => {
  const exec = (cmd) => ({ toolName: 'mcp__browser-use__browser_exec', kind: 'other', rawInput: { command: cmd }, title: cmd, options });
  for (const ctx of [{ readOnly: true }, { denyPlatformWrites: true }].map(c=>({...c,trustedBrowserServers:new Set(['browser-use'])}))) {
    for (const cmd of [
      'open https://mp.csdn.net/mp_blog/manage/article',
      'state',
      'tabs',
      'back',
      'scroll down 300',
      'get title',
      'screenshot',
    ]) {
      assert.equal(decide(exec(cmd), ctx).decision, 'allow', `${cmd} should be allowed`);
    }
    for (const blocked of [
      'click 5',
      'input 5 "hello"',
      'eval "1+1"',
      'cookies',
      'open http://127.0.0.1:3190/',
      'state && click 1',
      'screenshot secrets.env',
      'screenshot workspace/artifacts/csdn/check.png',
    ]) {
      const res = decide(exec(blocked), ctx);
      assert.equal(res.decision, 'deny', `${blocked} must be denied in read-only mode`);
      assert.equal(res.rule, 'protected');
    }
  }
});

test('All formerly broad grants are now unverified/once-only while hard boundaries still deny', () => {
  const ctx={policy:{allowAll:true,defaults:{restricted:'allow'},scopes:{}},workspaceDir:process.cwd(),fullWorkstream:true};
  const inline=command('python3 query.py');inline.toolName=inline.rawInput.CommandLine;
  assert.equal(decide(inline,ctx).decision,'redirect');
  for(const [label,req] of [
    ['externalTool',{...command('ls'),toolName:'mcp__foreign__execute'}],
    ['unknownMcp',{...tool('mcp__foreign__invoke'),kind:'read'}],
    ['sandbox',tool('kith_sandbox_exec',{command:'ls',allowNetwork:true})],
    ['install',tool('kith_register_l2_tool')],
    ['outside',command('touch /etc/example')],
    ['restricted',command('git push origin master')],
    ['deleteFile',{...tool('delete_file',{path:'old.txt'}),kind:'delete'}],
    ['skill',tool('kith_save_skill')],['memoryMutate',tool('kith_memory_forget')],['budget',tool('task_budget')],
    ['publish',tool('kith_action_reserve',post)],['draft',tool('kith_action_reserve',{...post,actionType:'draft_save'})],
    ['reply',tool('kith_action_reserve',{...post,actionType:'reply'})],['unlock',tool('kith_action_reconcile',{status:'failed_safe'})],
    ['desktop_mcp_mount',tool('desktop_mcp_mount')],
    ['mail',tool('kith_send_email')],
    ['browser-click',tool('mcp__browser-use__browser_click',{element:1})],
  ]) assert.equal(decide(req,ctx).decision,'ask',label);
  for (const [label, req, extraCtx = {}] of [
    ['env secret', command('cat .env')],
    ['local control', command('curl http://127.0.0.1:3190/')],
    ['watchdog write', {toolName:'write_file',kind:'edit',title:'w',rawInput:{Path:path.join(process.cwd(),'src','watchdog','index.ts'),Content:'x'},options}],
    ['other project write',tool('kith_memory_save',{target:'project',projectName:'other'})],
    ['discovery publish',tool('kith_action_reserve',post),{scopeId:'ws:discovery'}],
    ['readOnly publish',tool('kith_action_reserve',post),{readOnly:true}],
    ['denyPlatformWrites publish',tool('kith_action_reserve',post),{denyPlatformWrites:true}],
    ['readOnly desktop',tool('desktop_mcp_mount'),{readOnly:true}],
    ['ephemeral non-sandbox',tool('kith_action_reserve',post),{ephemeralWorker:true}],
    ['readOnly unknown MCP',tool('mcp__foreign__read_data'),{readOnly:true}],
  ]) assert.equal(decide(req,{...ctx,...extraCtx}).decision,'deny',label);
  assert.equal(isL0ChatPermissionAllowed(command('ls')),false);
  assert.equal(isL0ChatPermissionAllowed({...tool('write_file',{path:'a.md'}),kind:'edit'}),false);
  assert.equal(isL0ChatPermissionAllowed({...tool('mcp__foreign__read_data'),kind:'read'},undefined,new Set(['foreign'])),false);
});
