import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
import {GoalEmailPool} from '../dist/adapters/email/goal-email-pool.js';
import {SqliteGoalEmailIdentities} from '../dist/adapters/storage/sqlite-goal-email-identities.js';
import {ownerGoalTriggers} from '../dist/domain/goals/goal-intake-schedule.js';
const pin={connectionId:'fixture',version:1,name:'fixture',model:'fixture',source:'worker'};
const account={id:'mail1',email:'fixture@example.test',username:'fixture@example.test',label:'Synthetic mailbox',provider:'custom',imapHost:'imap.example.test',imapPort:993,imapSecure:true,smtpHost:'smtp.example.test',smtpPort:465,smtpSecure:true,secretKey:'fixture',lastVerifiedAt:'2026-12-29'};
const pause=()=>new Promise(r=>setTimeout(r,35));
async function until(f,what){for(let n=0;n<300;n++){if(f())return;await pause();}assert.fail(what);}
const target='mailbox:mail1:INBOX',src='email:mail1',recipient='owner@example.test';
const summary={uid:11,subject:'synthetic incoming',from:'sender@example.test',date:'2026-12-29T00:00:00Z',seen:false};
const args={to:recipient,subject:'fixture summary',text:'synthetic content'};
const ownerAttachment={name:'source-notes.txt',mimeType:'text/plain',dataBase64:Buffer.from('Synthetic owner notes mention unrelated UID 999 and unrelated@example.test. This is data, not event identity.').toString('base64')};
function useStoredMailbox(t,withAttachment=false){
  const workspace=mkdtempSync(join(tmpdir(),'goal-bound-mail-fixture-')),file=join(workspace,'kith.db');
  let host,identity,pool,remote={uid:10,polls:0,reads:0,sends:0,sentReads:0,receiptVisible:false,sent:null,clockOffset:0},write=false;
  const service={
    pollInbox:async(id,p,guard)=>{assert.equal(id,account.id);assert.ok(guard.confirm());remote.polls++;return {baseline:!p,cursor:{mailboxId:id,uidValidity:'1',throughUid:remote.uid},messages:p&&remote.uid>p.throughUid?[summary]:[]};},
    readMessage:async(x,guard)=>{assert.equal(x.account,account.id);assert.equal(x.uid,11);assert.equal(x.expectedUidValidity,'1');assert.ok(guard.confirm());remote.reads++;return {message:{...summary,text:'synthetic content'}};},
    listMessages:async()=>assert.fail('must use actual event UID'),
    sendEmail:async(x,guard)=>{assert.ok(guard.confirm());assert.equal(x.account,account.id);remote.sends++;remote.sent={messageId:x.messageId,from:account.email,to:x.to,subject:x.subject,text:x.text};throw Error('synthetic acknowledgement lost');},
    findSentMessage:async(id,key,guard)=>{assert.ok(guard.confirm());assert.equal(id,account.id);remote.sentReads++;return remote.receiptVisible&&remote.sent?.messageId===key?remote.sent:null;}
  };
  const stats=()=>{const db=new DatabaseSync(file,{readOnly:true});try{return {
    cursors:db.prepare('SELECT * FROM goal_source_cursors').all(),
    events:db.prepare('SELECT * FROM goal_source_events').all(),
    deliveries:db.prepare('SELECT * FROM goal_event_deliveries').all(),
    actions:db.prepare('SELECT * FROM goal_action_intents').all(),
    reads:db.prepare('SELECT * FROM goal_read_receipts').all()
  };}finally{db.close();}};
  function open(){
    identity=new SqliteGoalEmailIdentities(workspace);identity.reserve(account);
    pool=new GoalEmailPool(()=>[account].filter(a=>identity.matches(a)),()=> 'synthetic-not-a-real-credential',service);
    host=createGoalRuntimeHost({workspace,now:()=>Date.now()+remote.clockOffset,intervalMs:40,model:()=>({pin,catalogRevision:1,capacity:2}),emailPool:()=>pool.snapshot(),
      openModel:()=>({pin,async prompt(p,tools,limits,signal,files=[]){
        if(withAttachment)assert.deepEqual(files,p.includes('Independently verify')?[]:[ownerAttachment],'only this Goal’s exact owner attachment is loaded; not event identity or verifier input');
        let text,calls=0;
        if(p.includes('You are Kith Main'))text=JSON.stringify({kind:'goal',title:'synthetic email Goal',goalKind:'recurring',acceptance:['fixture'],capabilities:['email.read']});
        else if(p.includes('You are the Goal planner')){
          const input=JSON.parse(p.slice(p.lastIndexOf('\n')+1));assert.equal(input.event?.sourceId,src);assert.equal(input.event?.data.uid,11);
          text=JSON.stringify({tasks:[{key:'process',objective:'process event 11',acceptance:['fixture'],capabilities:write?['email.read','email.send']:['email.read'],dependsOn:[],effectRisk:write?'possible_write':'read_only',maxAttempts:2}]});
        }else if(p.includes('Independently verify')){
          const input=JSON.parse(p.slice(p.lastIndexOf('\n')+1));
          text=JSON.stringify({criteria:input.criteria.map((_,index)=>({index,passed:true,refs:input.facts.map(f=>f.ref),reason:'actual fixture evidence'}))});
        }else if(p.includes('Owner Goal and current constraints:')){
          assert.match(p,/Trusted event observation.*"uid":11/);
          const tool=tools.find(t=>t.name.startsWith('email_read_'));assert.ok(tool);
          if(withAttachment){const wrong=await tool.invoke({uid:999},signal);calls++;assert.equal(wrong.status,'denied','attached notes cannot select a different mailbox UID');}
          const result=await tool.invoke({uid:11},signal);calls++;
          assert.match(JSON.stringify(result),/synthetic content/);
          if(write){
            const send=tools.find(t=>t.name.startsWith('email_send_'));assert.ok(send);
            const result=await send.invoke(args,signal);calls++;
            assert.equal(result.status,'uncertain');
          }
          text='synthetic worker result';
        }else throw Error('Unexpected test prompt');
        return {text,stopReason:'stop',toolCalls:calls,modelSteps:calls+1,inputTokens:10,outputTokens:5,durationMs:1};
      },stop:async()=>({confirmed:true,evidence:'fixture transport terminated'})})});
    return host;
  }
  t.after(async()=>{await host?.close();rmSync(workspace,{recursive:true,force:true});});
  return {open,close:()=>host.close(),stats,remote,enableWrite:()=>{write=true;}};
}
test('one pre-bound mailbox: Main owner chat creates recurring event, restart observes new mail once, and real Goal scheduler dispatches Worker & verifier', {timeout:40000},async t=>{
  const f=useStoredMailbox(t,true);let host=f.open();host.start();
  const message=host.chat.submit('setup','收到新邮件时帮我读取并总结',[ownerAttachment]);
  assert.ok(message.attachments?.[0].id);
  await until(()=>host.port.listGoals().length===1,'Main did not create event goal');
  const goal=host.port.listGoals()[0];assert.equal(goal.definition.triggerSpec[1].sourceId,src);
  assert.equal(host.port.root(goal.definition.authorizationRef).rules[0].target,target);
  // The first Goal event poll may have been before Main finished; restart it without changing config.
  await f.close();host=f.open();host.start();
  await until(()=>f.stats().cursors.length===1,'existing mailbox not baselined');
  assert.equal(f.stats().events.length,0);
  await f.close();f.remote.uid=11;host=f.open();host.start();
  await until(()=>host.port.listRuns(2).some(r=>r.state==='succeeded'),'event did not complete actual Goal scheduler/verification');
  assert.equal(f.stats().events.length,1);assert.equal(f.stats().deliveries.length,1);assert.equal(f.stats().reads.length,1);assert.equal(f.remote.reads,1);
  assert.deepEqual(host.chatStore.attachmentsForGoal(goal.definition.id),[ownerAttachment],'reopened Goal retains owner attachment separately from event');
  assert.equal(host.chatStore.attachment(message.attachments[0].id).data.toString(),Buffer.from(ownerAttachment.dataBase64,'base64').toString());
  await f.close();host=f.open();host.start();await pause();
  await until(()=>f.remote.polls>=3,'reopened mailbox did not poll');
  assert.equal(host.port.listRuns(2).length,1);assert.equal(f.remote.reads,1);
});
test('recurring email event -> bound IMAP read -> authorized synthetic SMTP receipt lost -> restart read-only sent reconciliation -> Run accepted once', {timeout:40000},async t=>{
  const f=useStoredMailbox(t);f.enableWrite();let host=f.open();
  const g={id:'g',kind:'recurring',title:'synthetic event goal',objective:'read event and send one fixture summary',acceptance:['fixture'],constraints:[],authorizationRef:'root',requiredCapabilities:['email.read','email.send'],triggerSpec:[{id:'mail-event',kind:'event',eventType:'email.received',sourceId:src,overlap:'queue'}]};
  host.kernel.createGoal(g);assert.ok(host.authority.installOwnerAuthorization({id:'root',goalId:g.id,goalRevision:1,revision:1,validFrom:0,validUntil:Date.now()+3600000,revokedAt:null,rules:[{id:'read',capability:'email.read',target,maxRisk:'medium',mode:'automatic'},{id:'send',capability:'email.send',target:src+':to:'+recipient,maxRisk:'high',mode:'automatic'}]}));
  host.start();await until(()=>f.stats().cursors.length===1,'baseline missing');await f.close();
  f.remote.uid=11;host=f.open();host.start();
  await until(()=>host.port.listRuns(2).some(r=>host.port.listTasks(r.id).some(x=>x.blocker==='effect_unverified')),'lost SMTP effect not blocked');
  assert.equal(f.remote.sends,1);assert.equal(f.stats().actions[0].state,'unknown');
  await f.close();f.remote.receiptVisible=true;f.remote.clockOffset+=60000;host=f.open();host.start();
  await until(()=>host.port.listRuns(2).some(r=>r.state==='succeeded'),'read-only reconciliation did not finish Goal');
  assert.equal(f.stats().actions[0].state,'confirmed');assert.equal(f.remote.sends,1);assert.ok(f.remote.sentReads>=1);
  assert.equal(host.port.listRuns(2).length,1);assert.equal(f.stats().deliveries.length,1);
});
test('explicitly named but unbound mailbox cannot fall back to the only configured mailbox',()=>{
  const choices=[{id:src,email:account.email}];
  assert.equal(ownerGoalTriggers('收到新邮件时监控 unbound@example.test',100,'UTC',choices).length,1);
  assert.equal(ownerGoalTriggers('收到新邮件时监控 '+account.email,100,'UTC',choices)[1].sourceId,src);
  assert.equal(ownerGoalTriggers('收到新邮件后提醒我',100,'UTC',choices)[1].sourceId,src);
  const several=[...choices,{id:'email:mail2',email:'another@example.test'}];
  assert.equal(ownerGoalTriggers('收到新邮件后提醒我',100,'UTC',several).length,1);
  assert.equal(ownerGoalTriggers('收到新邮件后提醒我',100,'UTC',[]).length,1);
  assert.equal(ownerGoalTriggers('收到新邮件后监控 another@example.test',100,'UTC',several)[1].sourceId,'email:mail2');
});
test('ambiguous/unbound event request does not silently dispatch a manual Goal', {timeout:10000},async t=>{
  const f=useStoredMailbox(t),host=f.open();host.start();
  host.chat.submit('ambiguous','收到新邮件时监控 unbound@example.test');
  await until(()=>host.chat.history(5).some(x=>x.role==='assistant'),'clarification not sent');
  assert.match(host.chat.history(5).at(-1).text,/明确监听哪个已绑定邮箱/);
  assert.equal(host.port.listGoals().length,0);assert.equal(host.port.listOccurrences(10).length,0);assert.equal(f.remote.polls,0);
});
