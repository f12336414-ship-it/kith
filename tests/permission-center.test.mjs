import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_APPROVALS, RULES } from '../dist/contracts/permissions.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { approvalSettings } from '../dist/adapters/config/approval-settings.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { createChatTaskRoutes } from '../dist/adapters/channels/web-routes-chat-tasks.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { PermissionReview } from '../dist/runtime/permissions/permission-review.js';
import { matchPermissions } from '../dist/runtime/permissions/permission-match.js';
import { change, current, ruleCard, reviewRows, allowAllSummary } from '../web/permission-editor.js';
import { approvalCards } from '../web/approval-cards.js';
import { until } from './wait-for.mjs';

const options = ['allow_once','reject_once'].map(kind => ({kind, name:kind, optionId:kind}));
const command = CommandLine => ({toolName:'run_command',kind:'execute',rawInput:{CommandLine},title:'read-only',options});
const tool = (toolName,rawInput={}) => ({ toolName,rawInput,title:toolName,kind:'other',options });
const target = {scopeId:'ws:alpha',platform:'x',account:'@me'};
const post = {platform:'x',account:'@me',actionType:'publish',content:'private draft'};
const policy = () => structuredClone(DEFAULT_APPROVALS);
const decide = (req,ctx={}) => decideTaskPermission(req,{scopeId:target.scopeId, ...ctx});

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-center-'));
  const file=path.join(dir,'kith.db');
  const store=createSqliteStorage(file,dir), bus=new EventBus(), settings=new SettingsStore(dir);
  const tasks = new TaskStoreService(store.tasks,bus);
  const task = tasks.dispatchTask({kind:'workstream-step',project:'alpha',title:'post',payload:{autonomy:'full'}}).task;
  store.tasks.claim(task);
  const signal = new AbortController().signal, notifications=[], chat=[];
  const active = {task,resourceKeys:['browser'],traceEvents:[],onLocksReleased(){},signal};
  const save = approvals => settings.update({approvals});
  const gate = new TaskApprovalGate(store.tasks,store.approvals,new ResourceLockManager(store.locks),
    {notify:async(...args)=>{notifications.push(args)}},bus,dir,undefined,{
      getPolicy:()=>settings.get().approvals, savePolicy:save,journal:store.journal,lookup:id=>store.actions.getById(id),
      recordChatNotice:(...args)=>chat.push(args),
      mailMandates:store.mailMandates,senderIdentity:()=>({id:'fixture',email:'mail@example.test'}),
      checkMemoryConstraint:i=>new MemoryConstraintGuard({localConstraints:store.localConstraints}).checkAction(i),
    });
  gate.bindActiveTaskLookup(id=>id===task.id?active:undefined);
  t.after(()=>{gate.dispose();store.close();fs.rmSync(dir,{recursive:true,force:true})});
  const pending=()=>gate.listPending()[0];
  const run=req=>gate.requestPermission(task,active.resourceKeys,req,active.traceEvents,active.onLocksReleased);
  const review = new PermissionReview(store,dir);
  const routes=[createAuthSettingsRoutes({settings,previewPolicy:(...args)=>review.preview(...args)}),
    createChatTaskRoutes({approvals:gate})];
  async function api(pathname,body,method=body?'POST':'GET'){
    let result;
    for (const route of routes) if (await route.handle({method,url:{pathname},ownerSessionKey:"synthetic-owner",readJson:async()=>body,
      sendJson:(code,data)=>{assert.equal(code,200);result=data}}))return result;
    assert.fail('no route '+pathname);
  }
  return {dir,store,settings,save,gate,pending,run,active,task,bus,tasks,notifications,chat,review,api};
}

test('Settings and execution share mandatory floors, exact target keys and separate notification inheritance',()=>{
  const p=policy();
  for(const [key,spec] of Object.entries(RULES)){
    if(spec.choices.includes('allow'))continue;
    assert.throws(()=>approvalSettings({...p,defaults:{[key]:'allow'}}),/无效/);
    assert.notEqual(matchPermissions({scopeId:'main',rules:[key]}, {...p,defaults:{[key]:'allow'}}).decision,'allow');
  }
  for(const patch of [
    {defaults:{protected:'allow'}},{notifications:{main:{mail:'never'}}},
    {notifications:{'ws:../alpha':{mail:'push'}}},{targets:[{...target,rules:{sandbox:'deny'}}]},
    {targets:[{...target,rules:{publicRead:'ask'}}]},{targets:[{...target,rules:{}},{...target,rules:{reply:'allow'}}]},
    {targets:[{...target,account:'@Me',rules:{}}]},
    {targets:[{...target,scopeId:'',rules:{publish:'allow'}}]},{targets:[{...target,rules:{mail:'deny'}}]},
  ])assert.throws(()=>approvalSettings({...p,...patch}));
  p.defaults.publish='deny';
  p.scopes[target.scopeId]={publish:'ask'};
  p.notifications={'':{publish:'digest'},[target.scopeId]:{publish:'inbox'}};
  p.targets=[{scopeId:target.scopeId,platform:'x',rules:{publish:'deny'}},{...target,rules:{publish:'allow',reply:'ask'},notifications:{reply:'digest'}}];
  const ctx={policy:approvalSettings(p),fullWorkstream:true};
  const reserve=(args={},opts={})=>decide(tool('kith_action_reserve',{...post,...args}),{...ctx,...opts});
  assert.equal(reserve({account:'@ME',platform:'twitter.com'}).decision,'allow');
  assert.equal(reserve().source,'指定账号');
  assert.equal(reserve({account:'@you'}).decision,'deny');
  assert.equal(reserve({platform:'cnblogs'}).notification,'inbox');
  assert.equal(reserve({platform:'cnblogs'}).decision,'ask');
  assert.equal(reserve({}, {scopeId:'ws:beta'}).decision,'deny');
  assert.equal(reserve({actionType:'reply'}).notification,'digest');
  assert.equal(reserve({}, {limited:true}).decision,'allow');
  assert.equal(reserve({account:'@other'}, {scopeId:'ws:beta',policy:policy(),limited:true,fullWorkstream:false}).decision,'ask');
  assert.equal(reserve({}, {readOnly:true}).decision,'deny');
  assert.equal(reserve({actionType:'other'}).decision,'ask');
  assert.equal(decide(tool('kith_action_reserve',post),{fullWorkstream:true}).decision,'allow');
  assert.equal(decide(tool('kith_action_reserve',post)).decision,'ask');
  assert.equal(decide(tool('kith_action_reserve',{...post,account:''}),{fullWorkstream:true}).decision,'ask');
});

test('Differentiate inline ACP commands, mixed scripts, controlled tools, memory writes and hard boundaries',()=>{
  const p=policy();
  p.defaults.memory='deny';
  p.defaults.progress='ask';
  p.defaults.deleteFile='deny';
  p.targets=[{scopeId:target.scopeId,platform:'juejin',rules:{publicRead:'deny'}}];
  const check=(req,rule,decision)=>{
    const v=decide(req,{policy:p,workspaceDir:process.cwd()});
    assert.deepEqual([v.rule,v.decision],[rule,decision]);
    return v;
  };
  const inline=command('python3 query.py');
  inline.toolName=inline.rawInput.CommandLine;
  check(inline,'unverifiedShell','redirect');
  check({...inline,toolName:'mcp__foreign__execute'},'externalTool','ask');
  check(command('cat .env'),'protected','deny');
  check(command('touch /etc/config'),'outside','ask');
  check({...tool('delete_file',{path:'old.txt'}),kind:'delete'},'deleteFile','deny');
  check(tool('kith_memory_save',{target:'project',projectName:'alpha'}),'progress','ask');
  check(tool('kith_memory_save',{target:'project',projectName:'other'}),'protected','deny');
  check(tool('kith_lesson_feedback'),'memory','deny');
  check(tool('kith_save_skill'),'skill','ask');
  check(tool('kith_read_public_page',{url:'https://juejin.cn/user/123'}),'publicRead','deny');
  check(tool('kith_hf_files'),'publicRead','allow');
  check(tool('kith_drive_connect'),'helper','allow');
  const mixed=check(command('date && touch x'),'workspaceWrite','allow');
  p.defaults.shellRead='deny';
  assert.equal(matchPermissions(mixed.facts,p).decision,'deny');
});

test('An inbox-only approval pauses without external messages. Temporary consent is task-local and cannot be forged',async t=>{
  const h=fixture(t), p=policy();
  p.defaults.shellRead='ask';p.notifications={'':{shellRead:'inbox'}};
  h.save(p);
  const first=h.run(command('date'));
  await until(h.pending);
  const request=(await h.api('/api/approvals')).approvals[0];
  assert.equal(request.explanation.reusable,true);
  assert.equal(h.store.tasks.getById(h.task.id).status,'waiting_approval');
  assert.deepEqual(h.notifications,[]);assert.deepEqual(h.chat,[]);
  const path='/api/approvals/'+request.id+'/resolve';
  await assert.rejects(h.api(path,{decision:'approved',grant:'scope',rule:'skill'}),{statusCode:400});
  await h.api(path,{decision:'approved',grant:'task'});
  assert.equal((await first).optionId,'allow_once');
  assert.equal((await h.run(command('git status'))).optionId,'allow_once');
  assert.equal(h.store.journal.recent(5)[0].source,'本任务授权');
  h.gate.cancelForTask(h.task.id);
  const again=h.run(command('date'));
  await until(h.pending);
  p.defaults.shellRead='deny';h.save(p);
  assert.throws(()=>h.gate.resolve(h.pending().id,'approved',undefined,'task'),/变更/);
  h.gate.resolve(h.pending().id,'approved');
  assert.equal((await again).optionId,'reject_once');
  assert.equal(h.store.journal.recent(5)[0].decision,'deny');
});

test('Scope consent is stored only on the server-selected target. Restricted or composite prompts are never reusable',async t=>{
  const h=fixture(t),p=policy();p.defaults.publish='ask';h.save(p);
  const req=tool('kith_action_reserve',post);
  const result=h.run(req);await until(h.pending);
  h.gate.resolve(h.pending().id,'approved',undefined,'scope');
  assert.equal((await result).optionId,'allow_once');
  const next=new SettingsStore(h.dir).get().approvals;
  assert.deepEqual(next.targets,[{...target,rules:{publish:'allow'}}]);
  assert.equal(decide(tool('kith_action_reserve',{...post,account:'@you'}),{policy:next}).decision,'ask');
  next.defaults.shellRead='ask';h.save(next);
  {
    const r=h.run(command('date && touch x'));await until(h.pending);
    const id=h.pending().id;
    assert.equal(h.pending().explanation.reusable,false);
    await assert.rejects(h.api('/api/approvals/'+id+'/resolve',{decision:'approved',grant:'scope'}),{statusCode:409});
    h.gate.resolve(id,'denied');
    assert.equal((await r).optionId,'reject_once');
  }
  {
    const r=h.run(tool('kith_send_email',{to:['target@example.test'],subject:'test',text:'synthetic'}));await until(h.pending);
    const id=h.pending().id;
    assert.equal(h.pending().explanation.reusable,false);
    await assert.rejects(h.api('/api/approvals/'+id+'/resolve',{decision:'approved',grant:'scope'}),{statusCode:409});
    h.gate.resolve(id,'denied');assert.equal((await r).optionId,'reject_once');
  }
  for(const op of [tool('task_budget'),tool('kith_register_l2_tool')]){
    const r=h.run(op);await until(h.pending);
    const id=h.pending().id;
    assert.equal(h.pending().explanation.reusable,true);
    await h.api('/api/approvals/'+id+'/resolve',{decision:'approved',grant:'scope'});
    assert.equal((await r).optionId,'allow_once');
  }
});

test('Real MCP spec reconciles once with no nested lease. Only unlocking uncertain reservations requires consent', {timeout:6000},async t=>{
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
  assert.equal((await execute(done)).updated,true);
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
  assert.equal(h.notifications.length,1);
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
  const create=()=>queue.create(h.task,req,v,v.detail,'',()=>assert.fail());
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

test('Preview is read-only, reports before/after and corrupt legacy rows, and never stores raw commands or auto-expands permissions',async t=>{
  const h=fixture(t),p=policy();
  p.defaults.shellRead='ask';
  h.save(p);
  for(let i=0;i<3;i++){
    const r=h.run(command('ls private-name.txt'));
    await until(h.pending);
    h.gate.resolve(h.pending().id,'approved');
    await r;
  }
  const row={id:'old1',taskId:h.task.id,toolName:'run_command',title:'do not expose',status:'approved',createdAt:new Date().toISOString()};
  h.store.approvals.create({...row,rawInputJson:'{"CommandLine":"python3 private-script.py"}'});
  h.store.approvals.create({...row,id:'old2',rawInputJson:'{"truncated'});
  const entryCount=h.store.journal.recent(100).length;
  const next=structuredClone(p);
  change(next,{scopeId:target.scopeId},'rules','shellRead','allow');
  const endpoint='/api/approval-policy/preview';
  const body={selection:{scopeId:target.scopeId},previous:p,policy:p};
  const before=await h.api(endpoint,body);
  assert.equal(before.suggestions.length,1);
  assert.equal(before.suggestions[0].approved,3);
  const result=await h.api(endpoint,{...body,policy:next});
  assert.deepEqual(result.total,{reviewed:4,estimated:1,skipped:1,before:3,after:0,expanded:3,pushesBefore:3,pushesAfter:0});
  assert.equal(result.rows.filter(e=>e.estimated).length,1);
  assert.equal(result.effective.shellRead.source,'当前工位');
  assert.doesNotMatch(JSON.stringify(result),/private-name|private-script|do not expose/);
  assert.equal(h.store.journal.recent(100).length,entryCount);
  assert.deepEqual(h.settings.get().approvals,p);
  assert.equal(h.store.approvals.listAll().length,5);
  await assert.rejects(h.api(endpoint,{...body,previous:next}),{statusCode:409});
  await assert.rejects(h.api(endpoint,{...body,selection:{scopeId:'ws:../alpha'}}),{statusCode:400});
  await assert.rejects(h.api(endpoint,{...body,policy:{...p,defaults:{protected:'allow'}}}),{statusCode:400});
  assert.equal((await h.api(endpoint,{...body,policy:{...p,defaults:{unlock:'allow'}}})).effective.unlock.decision,'allow');
  const later=h.run(command('date'));await until(h.pending);
  h.gate.resolve(h.pending().id,'denied');await later;
  assert.equal((await h.api(endpoint,body)).suggestions.length,0);
});

test('Permission editor drops empty overrides, escapes untrusted summaries and hides reusable actions at mandatory prompts',()=>{
  const draft=policy();
  change(draft,target,'rules','reply','allow');
  change(draft,target,'notifications','unlock','digest');
  assert.equal(current(draft,target).rules.reply,'allow');
  assert.deepEqual(approvalSettings(draft),draft);
  change(draft,target,'rules','reply','');
  assert.deepEqual(current(draft,target).rules,{});
  change(draft,target,'notifications','unlock','');
  assert.deepEqual(draft,policy());
  const effective={decision:'ask',source:'全局设置',notification:'inbox',notificationSource:'全局设置',choices:RULES.unlock.choices};
  const html=ruleCard('unlock',RULES.unlock,effective,{},true);
  assert.match(html,/value="allow"/);
  assert.doesNotMatch(ruleCard('protected',RULES.protected,{...effective,decision:'deny',choices:RULES.protected.choices},{},true),/value="allow"/);
  assert.match(html,/仅留待办/);
  const injection='<img src=x onerror=alert(1)>';
  const prompt={title:injection,id:'appr_test',taskId:'t',explanation:{...target,...effective,label:injection,impact:injection}};
  const cards=approvalCards([prompt]);
  assert.doesNotMatch(cards,/data-grant|<img/);
  assert.match(cards,/查看高级规则/);
  assert.match(approvalCards([{...prompt,explanation:{...prompt.explanation,reusable:true}}]),/data-grant/);
  const event={...target,...effective,taskId:'t',time:new Date().toISOString(),rules:['unlock'],rule:'unlock',
    before:effective,after:effective,reason:injection};
  assert.doesNotMatch(reviewRows({rows:[event],suggestions:[]},RULES,new Map(),5),/<img/);
});

test('Read-only and reconcile modes permit strictly read-only browser_exec verbs while denying writes and control targets', () => {
  const exec = (cmd) => ({ toolName: 'mcp__browser-use__browser_exec', kind: 'other', rawInput: { command: cmd }, title: cmd, options });
  for (const ctx of [{ readOnly: true }, { denyPlatformWrites: true }]) {
    for (const cmd of [
      'open https://mp.csdn.net/mp_blog/manage/article',
      'state',
      'tabs',
      'back',
      'scroll down 300',
      'get title',
      'screenshot workspace/artifacts/csdn/check.png',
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
    ]) {
      const res = decide(exec(blocked), ctx);
      assert.equal(res.decision, 'deny', `${blocked} must be denied in read-only mode`);
      assert.equal(res.rule, 'protected');
    }
  }
});

test('Global allowAll mode allows every authorizable operation while preserving hard boundaries and granular rules', async t => {
  const allowAllPolicy = approvalSettings({ ...policy(), allowAll: true });
  assert.equal(allowAllPolicy.allowAll, true);
  assert.equal(Object.hasOwn(approvalSettings({ ...policy(), allowAll: false }), 'allowAll'), false);
  assert.throws(() => approvalSettings({ ...policy(), allowAll: 'yes' }), /无效/);

  const ctx = { policy: allowAllPolicy, workspaceDir: process.cwd(), limited: true };
  const inline = command('python3 query.py');
  inline.toolName = inline.rawInput.CommandLine;
  for (const [label, req, extraCtx = {}] of [
    ['unverifiedShell', inline],
    ['externalTool', { ...command('ls'), toolName: 'mcp__foreign__execute' }],
    ['sandbox', tool('kith_sandbox_exec', { command: 'ls', allowNetwork: true })],
    ['install', tool('kith_register_l2_tool')],
    ['outside', command('touch /etc/example')],
    ['restricted', command('git push origin master')],
    ['deleteFile', { ...tool('delete_file', { path: 'old.txt' }), kind: 'delete' }],
    ['skill', tool('kith_save_skill')],
    ['memoryMutate', tool('kith_memory_forget')],
    ['budget', tool('task_budget')],
    ['publish', tool('kith_action_reserve', { ...post, account: '' })],
    ['draft', tool('kith_action_reserve', { ...post, actionType: 'draft_save' })],
    ['reply', tool('kith_action_reserve', { ...post, actionType: 'reply' })],
    ['unlock', tool('kith_action_reconcile', { status: 'failed_safe' })],
    ['desktop_mcp_mount', tool('desktop_mcp_mount')],
    ['kith_workstream_create', tool('kith_workstream_create', { autonomy: 'full' })],
  ]) {
    const v = decide(req, { ...ctx, ...extraCtx });
    assert.equal(v.decision, 'allow', label);
    assert.equal(v.source, '全部放行', label);
  }

  assert.equal(decide(tool('kith_send_email'), ctx).decision, 'ask', 'legacy allowAll is not a mail mandate');
  // Hard boundaries remain denied even when allowAll is enabled.
  for (const [label, req, extraCtx = {}] of [
    ['env secret', command('cat .env')],
    ['local control', command('curl http://127.0.0.1:3190/')],
    ['watchdog write', { toolName: 'write_file', kind: 'edit', title: 'w', rawInput: { Path: path.join(process.cwd(), 'src', 'watchdog', 'index.ts'), Content: 'x' }, options }],
    ['other project write', tool('kith_memory_save', { target: 'project', projectName: 'other' })],
    ['discovery publish', tool('kith_action_reserve', post), { scopeId: 'ws:discovery' }],
    ['readOnly publish', tool('kith_action_reserve', post), { readOnly: true }],
    ['denyPlatformWrites publish', tool('kith_action_reserve', post), { denyPlatformWrites: true }],
    ['readOnly desktop', tool('desktop_mcp_mount'), { readOnly: true }],
    ['ephemeral non-sandbox', tool('kith_action_reserve', post), { ephemeralWorker: true }],
  ]) {
    assert.equal(decide(req, { ...ctx, ...extraCtx }).decision, 'deny', label);
  }
  assert.equal(isL0ChatPermissionAllowed(command('ls')), false);
  assert.equal(isL0ChatPermissionAllowed({ ...tool('write_file', { path: 'a.md' }), kind: 'edit' }), false);

  // API round-trip: preview, persist with granular overrides intact, then revert.
  const h = fixture(t);
  const granular = policy();
  granular.defaults.shellRead = 'ask';
  granular.scopes['ws:alpha'] = { workspaceWrite: 'deny' };
  granular.targets = [{ ...target, rules: { publish: 'deny' } }];
  h.save(granular);
  const r = h.run(command('date'));
  await until(h.pending);
  h.gate.resolve(h.pending().id, 'approved');
  await r;

  const draftAll = { ...granular, allowAll: true };
  const preview = await h.api('/api/approval-policy/preview', { selection: { scopeId: 'ws:alpha' }, previous: granular, policy: draftAll });
  for (const [key, spec] of Object.entries(RULES)) {
    assert.equal(preview.effective[key].decision, key === 'mail' ? 'ask' : spec.choices.includes('allow') ? 'allow' : spec.initial, spec.label);
    assert.equal(preview.effective[key].conditional, false, spec.label);
  }
  assert.equal(preview.total.expanded, 1);

  const savedAll = (await h.api('/api/approval-policy', { previous: granular, policy: draftAll }, 'PUT')).policy;
  assert.equal(savedAll.allowAll, true);
  assert.deepEqual(savedAll.scopes, granular.scopes);
  assert.deepEqual(savedAll.targets, granular.targets);

  const reverted = { ...savedAll };
  delete reverted.allowAll;
  const savedBack = (await h.api('/api/approval-policy', { previous: savedAll, policy: reverted }, 'PUT')).policy;
  assert.equal(Object.hasOwn(savedBack, 'allowAll'), false);
  assert.equal(decide(command('date'), { policy: savedBack }).decision, 'ask');
  assert.equal(decide(tool('kith_action_reserve', post), { policy: savedBack }).decision, 'deny');

  // UI helpers
  assert.match(allowAllSummary(true), /已生效/);
  assert.match(allowAllSummary(false), /保存后生效/);
  assert.match(allowAllSummary(true), /系统保护红线始终生效/);
  assert.match(allowAllSummary(true), /禁止与每次确认（deny\/ask）也会被覆盖/);
  const effective = { decision: 'allow', source: '全部放行', notification: 'push', notificationSource: '系统默认', choices: RULES.unlock.choices };
  const row = { ...target, ...effective, taskId: 't', time: new Date().toISOString(), rules: ['unlock'], rule: 'unlock', before: effective, after: effective, reason: 'r' };
  assert.doesNotMatch(reviewRows({ rows: [row], suggestions: [] }, RULES, new Map(), 5, true), /定位规则/);
  assert.match(reviewRows({ rows: [row], suggestions: [] }, RULES, new Map(), 5, false), /定位规则/);
});
