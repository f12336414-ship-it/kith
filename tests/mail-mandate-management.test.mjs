import test from 'node:test';
import assert from 'node:assert/strict';
import {PermissionReview} from '../dist/runtime/permissions/permission-review.js';
import {DEFAULT_APPROVALS} from '../dist/contracts/permissions.js';
import {MemoryConstraintGuard} from '../dist/runtime/memory/memory-constraint-guard.js';
import {fixture} from './mail-mandate-management-fixture.mjs';

const base='/api/mail-mandates';
const draft=()=>({scopeId:'main',accountId:'office',recipients:['first@example.test','second@example.test'],
  expiresAt:new Date(Date.now()+48*3600000).toISOString(),dailyLimit:2,timeZone:'Asia/Shanghai',weekdays:[1,2,3,4,5],startMinute:480,endMinute:1020});
test('实际配对管理端：人类预览不签发，签发绑定会话/快照/真实发件人，撤销有来源',async t=>{
  const h=await fixture(t), b=draft();
  assert.equal((await h.call(base)).status,401);
  assert.equal((await h.call(base,undefined,h.token)).status,403);
  assert.equal((await h.call(base+'/preview',b,{...h.owner,...h.token})).status,403);
  assert.equal((await h.call(base+'/preview',b,{...h.owner,Origin:'null'})).status,403);
  for(const spoof of [{sender:'fake@example.test'},{role:'user'},{sourceMessageId:'asserted'}, {confirmed:true}]){
    assert.equal((await h.send(base+'/preview',{...b,...spoof})).status,400);
  }
  assert.equal((await h.send(base+'/preview',{...b,accountId:'missing'})).status,409);
  assert.equal((await h.send(base+'/preview',{...b,scopeId:'ws:unknown'})).status,400);
  const preview=async()=>{const r=await h.send(base+'/preview',b);assert.equal(r.status,200);return r.json();};
  let p=await preview();assert.equal(p.spec.sender,h.bound.email);assert.equal(h.store.mailMandates.list().length,0);
  const other=await h.pair();
  assert.equal((await h.call(base+'/issue',{previewId:p.previewId},other)).status,409);
  assert.equal((await h.send(base+'/issue',{previewId:p.previewId,dailyLimit:20})).status,400);
  h.bound.email='owner@example.test';
  assert.equal((await h.send(base+'/issue',{previewId:p.previewId})).status,409,'mailbox local part change invalidates preview');
  p=await preview(); const issue=await h.send(base+'/issue',{previewId:p.previewId});
  assert.equal(issue.status,201);
  const {mandate}=await issue.json();assert.match(mandate.sourceMessageId,/^owner-web:issue:/);
  assert.equal((await h.send(base+'/issue',{previewId:p.previewId})).status,409);
  const url=base+'/'+encodeURIComponent(mandate.id)+'/revoke';
  assert.equal((await h.call(url,{expectedVersion:mandate.version},h.token)).status,403);
  assert.equal((await h.send(url,{expectedVersion:mandate.version+1})).status,409);
  assert.equal((await h.send(url,{expectedVersion:mandate.version})).status,200);
  const [row]=h.store.mailMandates.list();assert.equal(row.status,'revoked');assert.match(row.revokeSourceMessageId,/^owner-web:revoke:/);
  p=await preview();h.setNow(Date.now()+6*60000);
  assert.equal((await h.send(base+'/issue',{previewId:p.previewId})).status,409);
});

test('账号令牌不能自报人类消息、直接邮件派单、批准或解除禁令；真实用户消息可立即收紧',async t=>{
  const h=await fixture(t), stop={text:'禁止发送邮件',requestId:'owner-stop',ownerInput:true,role:'user',origin:'user_chat'};
  assert.equal((await h.call('/api/chat/send',stop,h.token)).status,200);
  assert.equal(h.local.listActive().length,0);
  assert.equal((await h.send('/api/chat/send',stop)).status,200);
  const [ban]=h.local.listActive();assert.equal(ban.sourceMessageId,'owner-stop');
  assert.equal((await h.send('/api/chat/send',{...stop,text:'允许发送邮件',requestId:'permissive'})).status,200);
  assert.equal(h.local.listActive()[0].id,ban.id);
  const revoke='/api/memory/local-constraints/'+ban.id+'/revoke';
  assert.equal((await h.call(revoke,{},h.token)).status,403);
  assert.equal((await h.send(revoke,{})).status,200);
  await h.send('/api/chat/send',stop);assert.equal(h.local.listActive().length,0,'replayed message must not reinstate a revoked constraint');
  const task={kind:'agent-job',title:'Synthetic review',scopeId:'main',sideEffect:true,payload:{mailRequest:{mandateId:'test',recipients:['first@example.test']}}};
  assert.equal((await h.call('/api/tasks',task,h.token)).status,403);
  assert.equal((await h.send('/api/tasks',task)).status,200);
  const humanList=await(await h.send('/api/approvals')).json();
  assert.match(humanList.approvals[0].rawInputJson,/private@example.test/);
  const shortList=await(await h.call('/api/approvals',undefined,h.token)).json();
  assert.equal(shortList.approvals[0].id,'wait');assert.doesNotMatch(JSON.stringify(shortList),/private@example.test|private draft/);
  const rejected=await(await h.call('/api/approvals/wait/resolve',{decision:'denied'},h.token)).json();
  assert.equal(rejected.status,'denied');assert.ok(!rejected.rawInputJson);
  assert.equal((await h.call('/api/approvals/wait/resolve',{decision:'approved'},h.token)).status,403);
  assert.equal((await h.send('/api/approvals/wait/resolve',{decision:'approved'})).status,200);
  assert.equal(h.issuedTasks.length,1);assert.equal(h.resolutions.length,2);
});

test('邮件未知结果只可由配对用户凭依据核验，不触发重发，不展示邮件正文',async t=>{
  const h=await fixture(t);
  h.store.actions.reserve({id:'uncertain-mail',taskId:'synthetic-task',scopeId:'main',platform:'email',
    account:'user@example.test',actionType:'send',contentHash:'mock-only',title:'synthetic invoice',targetHint:'one@example.test'});
  h.store.actions.markAllReservedUncertain('unknown');
  const {unresolved}=await(await h.send(base)).json();
  assert.equal(unresolved[0].id,'uncertain-mail');assert.ok(!Object.hasOwn(unresolved[0],'contentHash'));
  const p=base+'/unresolved/uncertain-mail/resolve',e={status:'confirmed',evidence:'verified from a synthetic receipt'};
  assert.equal((await h.call(p,e,h.token)).status,403);
  assert.equal((await h.send(p,{...e,scopeId:'ws:other'})).status,400);
  assert.equal((await h.send(p,{...e,evidence:' '})).status,400);
  assert.equal((await h.send(p,e)).status,200);
  assert.equal((await h.call(base,undefined,h.token)).status,403);
  const {receipts}=await(await h.send(base)).json();
  assert.equal(receipts.find(r=>r.id==='uncertain-mail').status,'confirmed');
  assert.equal(receipts.find(r=>r.id==='uncertain-mail').evidenceSource,'user_reconcile');
  for(const forbidden of ['contentHash','targetHint','title','note','externalId','externalUrl','bcc','text'])
    assert.equal(Object.hasOwn(receipts[0],forbidden),false);
  const row=h.store.actions.getById('uncertain-mail');assert.equal(row.evidenceSource,'user_reconcile');
  assert.equal(row.status,'confirmed');assert.equal(h.issuedTasks.length,0);
  assert.equal((await h.send(p,{...e,status:'failed_safe'})).status,409);
});

test('权限中心仅展示已记录的发信裁决，不把历史批准计为提权建议',async t=>{
  const h=await fixture(t),p=structuredClone(DEFAULT_APPROVALS);
  for(let i=0;i<3;i++) h.store.journal.append({time:new Date().toISOString(),taskId:'t'+i,scopeId:'main',
    rules:['mail'],rule:'mail',decision:'ask',source:'邮件委托执行',outcome:'once',notification:'push',notificationSource:'系统默认',reason:'fixture'});
  const r=new PermissionReview(h.store,process.cwd()).preview({...p,allowAll:true},{scopeId:'main'},p);
  assert.equal(r.rows.length,3);assert.ok(r.rows.every(e=>e.observedOnly&&e.after.decision==='ask'));
  assert.equal(r.suggestions.length,0);assert.equal(r.total.expanded,0);assert.equal(r.total.reviewed,0);
  assert.equal(r.effective.mail.decision,'ask');
});


test('旧邮件规则不再可写，邮件限制只可由真人通过专用入口设置；非邮件规则和提醒兼容',async t=>{
  const h=await fixture(t), p='/api/approval-policy';
  const read=async()=>(await(await h.send(p)).json()).policy;
  const save=(previous, policy, auth)=>fetch(h.origin+p,{method:'PUT',headers:{Origin:h.origin,'Content-Type':'application/json',...auth},
    body:JSON.stringify({previous,policy})});
  const initial=await read(), deny={...initial,defaults:{...initial.defaults,mail:'deny'}};
  assert.equal((await save(initial,deny,h.owner)).status,400);
  assert.equal((await save(initial,deny,h.token)).status,400);
  const b={scopeId:'ws:office',accountId:'office',effect:'forbid'};
  assert.equal((await h.call(base+'/restrictions',b,h.token)).status,403);
  for(const patch of [{scopeId:'ws:unknown'},{accountId:'missing'},{effect:'allow'},{role:'user'}]) {
    assert.ok([400,409].includes((await h.send(base+'/restrictions',{...b,...patch})).status));
  }
  const res=await h.send(base+'/restrictions',b);assert.equal(res.status,201);
  const {restriction}=await res.json();assert.equal(restriction.mailTarget.account,h.bound.email.toLowerCase());
  const guard=new MemoryConstraintGuard({localConstraints:h.store.localConstraints});
  const action={rule:'mail',scopeId:'ws:office',platform:'email',toolName:'kith_send_email',account:h.bound.email.toLowerCase()};
  assert.equal(guard.checkAction(action).decision,'deny');
  assert.equal(guard.checkAction({...action,account:'other@example.test'}),null);
  assert.equal(guard.checkAction({...action,scopeId:'ws:invoices'}),null);
  assert.equal((await h.send(base+'/restrictions',b)).status,201);
  assert.equal(h.local.listActive().length,1);
  const notice={...initial,notifications:{'':{mail:'inbox'}}};
  assert.equal((await save(initial,notice,h.token)).status,403);
  assert.equal((await save(initial,notice,h.owner)).status,200);
  const current=await read();assert.equal(current.notifications[''].mail,'inbox');
  assert.equal((await save(current,{...current,defaults:{...current.defaults,shellRead:'ask'}},h.token)).status,200);
  assert.equal(guard.checkAction(action).decision,'deny','saving old permissions cannot clear a new restriction');
  const listed=await(await h.send(base)).json();assert.equal(listed.restrictions[0].id,restriction.id);
  const revoke='/api/memory/local-constraints/'+restriction.id+'/revoke';
  assert.equal((await h.call(revoke,{},h.token)).status,403);
  assert.equal((await h.send(revoke,{})).status,200);
  assert.equal(guard.checkAction(action),null);
});

test('普通令牌不能通过通用密钥入口更改邮箱使用的凭据',async t=>{
  const h=await fixture(t);
  // Exercise both a reserved name and an alias already bound in owner configuration.
  h.settings.update({emails:[{id:'fixture',label:'fixture',provider:'custom',email:'f@example.test',secretKey:'EXISTING_FIXTURE_ALIAS',
    imapHost:'imap.example.test',smtpHost:'smtp.example.test'}]});
  const alias=h.settings.get().emails[0].secretKey;
  for(const key of ['EMAIL_RESERVED_FIXTURE',alias]) {
    for(const method of ['PUT','DELETE']){
      const make=auth=>fetch(h.origin+'/api/secrets'+(method==='DELETE'?'/'+key:''),{method,
        headers:{Origin:h.origin,'Content-Type':'application/json',...auth},...(method==='PUT'?{body:JSON.stringify({key,value:'synthetic'})}:{})});
      assert.equal((await make(h.token)).status,403);
      assert.equal((await make(h.owner)).status,200);
    }
  }
});

test('真实已配对聊天：主对话/显式全局停发覆盖所有邮件工位，而单工位停发绝不泛化',async t=>{
  const h=await fixture(t), guard=new MemoryConstraintGuard({localConstraints:h.store.localConstraints});
  const scopes=['main','ws:office','ws:invoices','ws:unrelated'];
  const decisions=()=>scopes.map(scopeId=>guard.checkAction({rule:'mail',toolName:'kith_send_email',scopeId,platform:'email'})?.decision);
  const send=(text,scopeId,requestId)=>h.send('/api/chat/send',{text,scopeId,requestId});
  async function revokeActive() {
    const active=h.local.listActive();assert.equal(active.length,1);
    assert.equal((await h.send('/api/memory/local-constraints/'+active[0].id+'/revoke',{})).status,200);
    assert.deepEqual(decisions(),[undefined,undefined,undefined,undefined]);
  }
  assert.equal((await send('禁止发送邮件','main','stop-from-main')).status,200);
  assert.equal(h.local.listActive()[0].scopeKey,'global');
  assert.deepEqual(decisions(),['deny','deny','deny','deny']);
  await revokeActive();
  assert.equal((await send('先别发邮件','ws:office','stop-one-workstream')).status,200);
  assert.equal(h.local.listActive()[0].scopeKey,'ws:office');
  assert.deepEqual(decisions(),[undefined,'deny',undefined,undefined]);
  await revokeActive();
  assert.equal((await send('全局禁止自动发送邮件','ws:office','stop-from-workstream')).status,200);
  assert.equal(h.local.listActive()[0].scopeKey,'global');
  assert.deepEqual(decisions(),['ask','ask','ask','ask']);
});
