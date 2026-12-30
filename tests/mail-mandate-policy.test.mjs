import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { SqliteMailMandates } from '../dist/adapters/storage/sqlite-mail-mandates.js';
import { localMailClock, normalizeMailMandateSpec } from '../dist/contracts/mail-mandates.js';
import { createImApprovalHandler } from '../dist/runtime/permissions/im-approval-reply.js';
import { approvalCards } from '../web/approval-cards.js';
import { buildMailAction } from '../dist/runtime/permissions/mail-intent.js';
import { EventBus } from '../dist/kernel/event-bus.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { ResourceLockManager } from '../dist/runtime/tasks/resource-lock.js';
import { TaskLifecycleService } from '../dist/runtime/tasks/task-lifecycle-service.js';
import { TaskStoreService } from '../dist/runtime/tasks/task-store-service.js';
import { ExternalActionGuard } from '../dist/runtime/tasks/external-action-guard.js';
import { createInternalToolHandlers } from '../dist/runtime/internal-tool-handlers.js';
import { until } from './wait-for.mjs';

const A = 'team@example.test', B = 'review@example.test', C = 'other@example.test';
const identity = { id: 'box1', email: 'user@example.test' };
const mail = (text='hello', overrides={}) => ({ to:[A], subject:'Report', text, ...overrides });
const spec = (patch={}) => ({ scopeId:'main', accountId:identity.id, sender:identity.email,
  recipients:[A,B], expiresAt:new Date(Date.now()+86400000).toISOString(), dailyLimit:4,
  timeZone:'UTC',weekdays:[1,2,3,4,5,6,7],startMinute:0,endMinute:1440, ...patch });

function fixture(t, missingPolicy=false) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-mail-'));
  const dbFile=path.join(dir,'kith.db'), s=createSqliteStorage(dbFile,dir);
  const bus=new EventBus(), tasks=new TaskStoreService(s.tasks,bus);
  const active=new Map(), sent=[], notices=[];
  const config={ sender:{...identity}, localRule:null, seq:0 };
  const constraints=new MemoryConstraintGuard({localConstraints:s.localConstraints});
  const gate=new TaskApprovalGate(s.tasks,s.approvals,new ResourceLockManager(s.locks),
    {notify:async (...n)=>{notices.push(n)}},bus,dir,undefined,{
      mailMandates:s.mailMandates,senderIdentity:()=>config.sender,
      ...(missingPolicy?{}:{checkMemoryConstraint:i=>config.localRule??constraints.checkAction(i)}),journal:s.journal });
  gate.bindActiveTaskLookup(id=>active.get(id));
  const guard=new ExternalActionGuard({repo:s.actions,mailMandates:s.mailMandates,eventBus:bus});
  const sendTransport=async input=>{
    sent.push(input);
    if(config.transport) return config.transport(input);
    return {ok:true,from:config.sender.email,accountId:input.account,to:input.to,accepted:[...input.to,...(input.cc??[]),...(input.bcc??[])],rejected:[],messageId:'receipt-'+sent.length};
  };
  const h=createInternalToolHandlers({tasks, workspaceDir:dir, email:{senderIdentity:()=>config.sender,sendEmail:sendTransport},
    actionGuard:guard,authorizeToolCall:gate.authorizeToolCall.bind(gate),getTaskSignal:id=>gate.getTaskSignal(id)});
  const issue=patch=>s.mailMandates.issue(spec(patch),'owner:'+ ++config.seq);
  const lifecycle=new TaskLifecycleService(s.tasks);
  const task=(m,recipients=m?.recipients,parent=null,over={})=>{
    const ctx=parent?{origin:'subtask',parentTaskId:parent.id}:{origin:'user_web'};
    const r=tasks.dispatchTask({kind:'agent-job',title:'mail #'+ ++config.seq,scopeId:'main',sideEffect:true,
      payload:m?{mailRequest:{mandateId:m.id,recipients}}:{},...over},undefined,ctx).task;
    const claimed=lifecycle.claim(r);
    active.set(r.id,{task:claimed.task,attemptId:claimed.attempt.id,resourceKeys:[],traceEvents:[],signal:new AbortController().signal,onLocksReleased(){}});
    return claimed.task;
  };
  const send=(task,payload)=>h.emailSend(payload,{lane:'task',taskId:task.id});
  const pending=()=>gate.listPending()[0];
  t.after(()=>{gate.dispose();s.close();fs.rmSync(dir,{recursive:true,force:true})});
  return {dir,dbFile,s,gate,guard,tasks,active,sent,notices,config,issue,task,send,pending};
}

test('hard envelope evidence and time window: no arbitrary fact, normalization preserves roles/body',()=>{
  const base=mail();
  const {intent:i,input}=buildMailAction({...base,to:['team@EXAMPLE.TEST',A]},identity);
  assert.deepEqual(input.to,[A]);
  assert.notEqual(i.digest,buildMailAction({...base,html:'<b>hello</b>'},identity).intent.digest);
  for (const text of ['password=sample_demo_value','password: "sample_demo_value"', '-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----'])
    assert.throws(()=>buildMailAction({...base,text},identity),/敏感/);
  assert.notEqual(i.digest,buildMailAction({...base,text:'hello '},identity).intent.digest);
  assert.notEqual(buildMailAction({...base,cc:[B]},identity).intent.digest,buildMailAction({...base,bcc:[B]},identity).intent.digest);
  assert.notEqual(i.digest,buildMailAction(base,{...identity,id:'different'}).intent.digest);
  assert.throws(()=>buildMailAction({...base,replyTo:'B <a@example.test>'},identity));
  assert.throws(()=>normalizeMailMandateSpec(spec({startMinute:1200,endMinute:100})),/one local calendar day/);
  assert.throws(()=>normalizeMailMandateSpec(spec({arbitrarySelector:'ignored'})),/Unexpected/);
  assert.throws(()=>normalizeMailMandateSpec(spec({recipients:['a@example.test,b@example.test']})));
  for(const iso of ['2026-11-01T05:30:00Z','2026-11-01T06:30:00Z'])
    assert.deepEqual(localMailClock(new Date(iso),'America/New_York'),{day:'2026-11-01',weekday:7,minute:90});
});

test('user dispatch -> persistent attenuated child -> real handler -> transport; live limits precede prompts',async t=>{
  const x=fixture(t),m=x.issue(),parent=x.task(m,[A]);
  const child=x.task(m,[B,A],parent);
  assert.throws(()=>x.task(m,[B],parent),/Empty requested/);
  const rc=new DatabaseSync(x.dbFile);
  try{
    const independent=new SqliteMailMandates(rc);
    assert.deepEqual(independent.getTaskGrant(child.id),{taskId:child.id,mandateId:m.id,mandateVersion:1,recipients:[A]});
    for(const p of [mail('1',{to:[B]}),mail('2',{cc:[B]}),mail('3',{bcc:[B]}),mail('4',{replyTo:B})]){
      assert.equal(independent.inspect(child.id,buildMailAction(p,identity).intent).mode,'DENY_USER_POLICY');
      await assert.rejects(x.send(child,p),/DENY_USER_POLICY/);
    }
    await x.send(child,mail('authorized'));
    assert.equal(x.sent.length,1);
    assert.equal(x.s.actions.listByTask(child.id)[0].dispatchPhase,'confirmed');
    const legacy={allowAll:true,defaults:{mail:'deny'},scopes:{main:{mail:'allow'}}};
    fs.mkdirSync(path.join(x.dir,'config'),{recursive:true});
    fs.writeFileSync(path.join(x.dir,'config','settings.json'),JSON.stringify({approvals:legacy}));
    new SettingsStore(x.dir,x.s.localConstraints);
    await assert.rejects(x.send(child,mail('cannot mask migrated global deny')),/迁移|本地执行策略/);
    assert.equal(x.pending(),undefined);
    const [migrated]=x.s.localConstraints.listActive();x.s.localConstraints.revoke(migrated.id);
    x.config.localRule={decision:'deny',reason:'owner paused email'};
    await assert.rejects(x.send(child,mail('after the ban')),/owner paused/);
    x.config.localRule=null;
    independent.revoke(m.id,m.version,'owner:revoke');
    await assert.rejects(x.send(child,mail('revoked')),/已撤销/);
    assert.equal(x.pending(),undefined);
    assert.equal(x.sent.length,1);
  }finally{rc.close()}
});

test('no binding/soft criteria -> exact one-off only; never expand, swap sender, or override a later ban',async t=>{
  const x=fixture(t), free=x.task(),payload=mail('original');
  const ask=x.send(free,payload);await until(x.pending);
  const first=x.pending();
  assert.notEqual(first.explanation.reusable, true);
  assert.match(approvalCards([first]),/class="approval-details" open/);
  const im=createImApprovalHandler({listPending:()=>x.gate.listPending(),resolveApproval:()=>assert.fail('digest-only consent')});
  assert.match(await im('确认 '+first.id),/核对完整/);
  assert.equal(x.pending().id,first.id);
  assert.throws(()=>x.gate.resolve(first.id,'approved',undefined,'scope'));
  payload.text='changed after prompt'; // caller cannot edit the captured action.
  x.gate.resolve(first.id,'approved');await ask;
  assert.equal(x.sent[0].text,'original');
  const next=x.send(free,mail('new'));await until(x.pending);
  x.config.sender={id:'different',email:identity.email};
  x.gate.resolve(x.pending().id,'approved');await assert.rejects(next,/发件账号/);
  x.config.sender=identity;
  const criterion='全文条件：'+ '核对正文后才发。'.repeat(14)+'<最后一个条件>';
  const m=x.issue({softCriteria:['正文符合团队约定',criterion]}),r=x.task(m);
  const guarded=x.send(r,mail('soft'));await until(x.pending);
  assert.match(x.pending().explanation.reason,/团队约定/);
  assert.deepEqual(x.pending().explanation.mailReview,{id:m.id,version:m.version,softCriteria:m.softCriteria});
  assert.match(approvalCards([x.pending()]),/&lt;最后一个条件&gt;/);
  x.config.localRule={decision:'deny',reason:'owner paused email'};
  x.gate.resolve(x.pending().id,'approved');await assert.rejects(guarded);
  assert.equal(x.sent.length,1);
});

test('the store checks expiry and half-open local-time limits, including after dispatch and reopen',t=>{
  const x=fixture(t),future=Date.UTC(new Date().getUTCFullYear()+2,1,2,0,0,0);
  const first=new Date(future),w=localMailClock(first,'UTC').weekday;
  const m=x.issue({weekdays:[w],timeZone:'UTC',startMinute:60,endMinute:120,expiresAt:new Date(future+75*60000).toISOString()}),r=x.task(m);
  const reader=new DatabaseSync(x.dbFile);
  try {
    let at=future;
    const p=new SqliteMailMandates(reader,()=>new Date(at)),i=buildMailAction(mail(),identity).intent;
    for(const [minutes,mode] of [[59,'DENY_USER_POLICY'],[60,'ALLOW'],[74,'ALLOW'],[75,'DENY_USER_POLICY'],[120,'DENY_USER_POLICY']]){
      at=future+minutes*60000;assert.equal(p.inspect(r.id,i).mode,mode);
    }
    const day=x.issue({dailyLimit:1,weekdays:[w],startMinute:0,endMinute:60,expiresAt:new Date(future+3*86400000).toISOString()}),r2=x.task(day);
    at=future+60*60000;assert.equal(p.inspect(r2.id,i).mode,'DENY_USER_POLICY','end minute is excluded');
    at=future+86400000;assert.equal(p.inspect(r2.id,i).mode,'DENY_USER_POLICY','weekday, independent of task dispatch time');
    const bare=x.task(),kid=x.task(null,null,bare);
    assert.equal(p.inspect(kid.id,i).mode,'DENY_SYSTEM','a grantless child cannot escalate to a one-time prompt');
  }finally{reader.close()}
});

test('siblings share the same daily quota; racing intents cannot oversend, partial SMTP never frees it',async t=>{
  const x=fixture(t),m=x.issue({dailyLimit:1}),p=x.task(m),a=x.task(m,[A],p),b=x.task(m,[B],p);
  x.config.transport=async()=>({ok:true,accountId:identity.id,from:identity.email,accepted:[],rejected:[],messageId:'partial'});
  const result=await Promise.allSettled([x.send(a,mail('a')),x.send(b,mail('b',{to:[B]}))]);
  assert.deepEqual(result.map(r=>r.status),['rejected','rejected']);assert.equal(x.sent.length,1);
  const unknown=x.s.actions.listRecent({platform:'email'})[0];assert.equal(unknown.dispatchPhase,'unknown');
  assert.equal(x.guard.finish({actionId:unknown.id,status:'failed_safe',note:'claim'}, {taskId:unknown.taskId,scopeId:'main'},'uncertain','model_reconcile').updated,false);
  assert.equal(x.guard.reconcileByUser({actionId:unknown.id,status:'failed_safe',note:'SMTP operator positively verified non-acceptance'},
    {taskId:unknown.taskId,scopeId:'main'}).updated,true);
  await assert.rejects(x.send(b,mail('retry',{to:[B]})),/额度/);assert.equal(x.sent.length,1);
});

test('reserve and debit are one write, revoke between reserve and dispatch blocks SMTP, staged crash is provably safe',async t=>{
  const x=fixture(t),m=x.issue({dailyLimit:2}),r=x.task(m);
  const message=mail('staged');
  const a=await x.gate.authorizeToolCall(r.id,'kith_send_email',message);
  assert.equal(a.approved,true);
  const {intent}=buildMailAction(message,identity),permit=a.mailPermit;
  assert.throws(()=>x.s.mailMandates.recordReservation('not-an-action',intent,permit),/transaction/);
  // The protected adapter owns this callback; no MCP input has access to it.
  const reserve=(content,p=permit)=>x.guard.reserve({platform:'email',account:identity.email,actionType:'send',content,taskId:r.id,scopeId:'main'},
    id=>x.s.mailMandates.recordReservation(id,intent,p));
  assert.throws(()=>reserve('bad digest',{...permit,digest:'wrong'}),/does not match/);
  assert.equal(x.s.actions.listByTask(r.id).length,0,'both action and budget debit rolled back');
  const first=reserve('before crash');assert.equal(x.s.actions.getById(first.actionId).dispatchPhase,'reserved');
  x.guard.reconcileOnStartup();assert.equal(x.s.actions.getById(first.actionId).dispatchPhase,'failed_safe');
  const staged=reserve('before revoke');
  x.s.mailMandates.revoke(m.id,m.version,'user:urgent');
  assert.throws(()=>x.s.mailMandates.commitToSend(staged.actionId,intent,permit),/撤销/);
  a.release();assert.equal(x.sent.length,0);
});

test('independent worker threads / SQLite connections race for the final mandate slot',async t=>{
  const x=fixture(t),m=x.issue({dailyLimit:1}),p=x.task(m),a=x.task(m,[A],p),b=x.task(m,[B],p);
  const flag=new SharedArrayBuffer(8),view=new Int32Array(flag);
  let ready=0;
  const results=await Promise.all([[a,A],[b,B]].map(([r,target])=>new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./helpers/mail-race-worker.mjs',import.meta.url),{workerData:{
      dir:x.dir,dbFile:x.dbFile,taskId:r.id,identity,mail:mail(r.id,{to:[target]}),flag}});
    let done=false;
    worker.on('error',reject);
    worker.on('exit',code=>{if(!done)reject(Error('Race worker exited '+code));});
    worker.on('message',msg=>{
      if(msg==='ready'){ if(++ready===2){Atomics.store(view,0,1);Atomics.notify(view,0);} }
      else {done=true;resolve(msg);}
    });
  })));
  assert.equal(results.filter(r=>r.ok).length,1);
  assert.match(results.find(r=>!r.ok).reason,/额度/);
  assert.equal(Atomics.load(view,1),1);assert.equal(x.s.actions.listRecent({platform:'email'}).length,1);
});

test('lost acknowledgement is not a retry permission, even if text or task changes',async t=>{
  const x=fixture(t),m=x.issue(),r=x.task(m),message=mail();
  x.config.transport=async()=>{assert.equal(x.s.actions.listByTask(r.id)[0].dispatchPhase,'sending');throw Error('lost acknowledgement')};
  await assert.rejects(x.send(r,message),/lost acknowledgement/);
  assert.equal(x.s.actions.listByTask(r.id)[0].dispatchPhase,'unknown');
  const another=x.task(m);await assert.rejects(x.send(another,mail('same operation, rewritten')),/未核实/);
  assert.equal(x.pending(),undefined);assert.equal(x.sent.length,1);
});

test('missing local policy checker denies even an existing valid mail mandate without approval or SMTP',async t=>{
  const x=fixture(t,true), m=x.issue(), r=x.task(m);
  await assert.rejects(x.send(r,mail('must not send')),/本地执行策略服务不可用/);
  assert.equal(x.pending(),undefined);assert.equal(x.sent.length,0);
  assert.equal(x.s.actions.listByTask(r.id).length,0);
});
