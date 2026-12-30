import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {fixture} from './mail-mandate-management-fixture.mjs';
import {TaskLifecycleService} from '../dist/runtime/tasks/task-lifecycle-service.js';
import {TaskStoreService} from '../dist/runtime/tasks/task-store-service.js';
import {EventBus} from '../dist/kernel/event-bus.js';

test('owner goal card is immutable descriptive metadata, never an authority over recipients',async t=>{
  const h=await fixture(t);
  const base='/api/mail-mandates',spec={goal:'  给所有人发送项目进展  ',scopeId:'main',accountId:h.bound.id,
    recipients:['first@example.test'],expiresAt:new Date(Date.now()+86400000).toISOString(),dailyLimit:2,timeZone:'UTC',
    weekdays:[1,2,3,4,5,6,7],startMinute:0,endMinute:1440,softCriteria:['逐封核对项目内容']};
  for(const goal of [null,'','   ','x'.repeat(501),'password=not-a-real-credential-123']){
    assert.equal((await h.send(base+'/preview',{...spec,goal})).status,400);
  }
  assert.equal((await h.call(base+'/preview',spec,h.token)).status,403);
  const previewRes=await h.send(base+'/preview',spec);assert.equal(previewRes.status,200);
  const preview=await previewRes.json();assert.equal(preview.spec.goal,'给所有人发送项目进展');
  assert.equal(h.store.mailMandates.list().length,0);
  assert.equal((await h.send(base+'/issue',{previewId:preview.previewId,goal:'其他目标'})).status,400);
  const issue=await h.send(base+'/issue',{previewId:preview.previewId});assert.equal(issue.status,201);
  const {mandate:m}=await issue.json();
  assert.equal(m.goal,preview.spec.goal);
  const {mandates}=await(await h.send(base)).json();assert.equal(mandates[0].goal,m.goal);
  const tasks=new TaskStoreService(h.store.tasks,new EventBus());
  const task=tasks.dispatchTask({kind:'agent-job',title:'synthetic goal check',scopeId:'main',sideEffect:true,
    payload:{mailRequest:{mandateId:m.id,recipients:['first@example.test']}}}).task;
  new TaskLifecycleService(h.store.tasks).claim(task);
  const intent={operation:'mail.send',accountId:h.bound.id,sender:h.bound.email,destinations:['first@example.test'],digest:'synthetic'};
  const decision=h.store.mailMandates.inspect(task.id,intent);
  assert.equal(decision.mode,'ASK_UNCOVERED');
  assert.equal(decision.review.goal,m.goal);
  assert.equal(h.store.mailMandates.inspect(task.id,{...intent,destinations:['other@example.test']}).mode,'DENY_USER_POLICY');
});


test('new descriptive metadata fails closed if the trusted text checker is unavailable; old goal-less records still work',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kith-goal-no-check-'));
  const s=createSqliteStorage(path.join(root,'db'),root);
  t.after(()=>{s.close();fs.rmSync(root,{recursive:true,force:true});});
  const spec={scopeId:'main',accountId:'box',sender:'owner@example.test',recipients:['first@example.test'],
    expiresAt:new Date(Date.now()+86400000).toISOString(),dailyLimit:1,timeZone:'UTC',
    weekdays:[1,2,3,4,5,6,7],startMinute:0,endMinute:1440};
  assert.throws(()=>s.mailMandates.preview({...spec,goal:'simple goal'}),/安全检查不可用/);
  assert.throws(()=>s.mailMandates.issue({...spec,goal:'simple goal'},'owner-fixture'),/安全检查不可用/);
  const old=s.mailMandates.issue(spec,'owner-fixture');
  assert.equal(old.goal,undefined);
});
