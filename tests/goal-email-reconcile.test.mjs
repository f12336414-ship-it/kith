import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {GoalEmailPool} from '../dist/adapters/email/goal-email-pool.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalActionReconciliation} from '../dist/adapters/storage/sqlite-goal-action-reconciliation.js';
import {GoalActionReconciler} from '../dist/runtime/goal-action-reconciler.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {bindGoalTool} from '../dist/runtime/goal-tool-boundary.js';
import {EmailService} from '../dist/adapters/email/email-service.js';
for(const cancelling of [false,true])test('SMTP lost acknowledgement is reconciled from exact post-send read receipt; never resend blindly'+(cancelling?' after Goal cancellation':''),async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let sends=0,visible=false,sent;
  const a={id:'mail',email:'fixture@example.test',label:'fixture',imapSecure:true,smtpSecure:true,lastVerifiedAt:'2026-01-01',secretKey:'key',imapHost:'fixture',imapPort:993,smtpHost:'fixture',smtpPort:465};
  const service={listMessages:async()=>({messages:[],total:0}),readMessage:async()=>({message:{}}),pollInbox:async()=>({}),sendEmail:async x=>{sends++;sent={messageId:x.messageId,from:a.email,to:x.to,subject:x.subject,text:x.text};throw Error('SMTP response lost after acceptance');},findSentMessage:async(id,key)=>visible&&sent?.messageId===key?sent:null};
  const entry=new GoalEmailPool(()=>[a],()=> 'fixture-token',service).snapshot()[0],send=entry.tools.find(t=>t.name.startsWith('email_send_'));
  assert.ok(send);
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);
  kernel.createGoal({id:'g',kind:'once',title:'send',objective:'send exact message',acceptance:['accepted by sender'],constraints:[],authorizationRef:'root',triggerSpec:null});
  const args={to:'receiver@example.test',subject:'fixture',text:'exact body'},op=send.classify(args).operation;
  const root={id:'root',goalId:'g',goalRevision:1,revision:1,validFrom:0,validUntil:1000000,revokedAt:null,rules:[{id:'send',capability:'email.send',target:op.target,maxRisk:'high',mode:'automatic'}]};
  assert.equal(authority.installOwnerAuthorization(root),true);
  kernel.registerWorker({id:'w',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:false,bindings:{skills:[],mcp:[send.binding]}},{skills:[],mcp:[entry.manifest]},0);
  const run=kernel.trigger('g','once',[{key:'send',objective:'send once',acceptance:['proof'],capabilities:['email.send'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],1),task=port.listTasks(run.id)[0];
  assert.equal(authority.restrictToTask({id:'child',rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:run.id,taskId:task.id,ruleIds:['send'],maxRisk:'high',validUntil:900000,revokedAt:null},2),true);
  const attempt=port.claim(task.id,3,100).attempt;
  const tool=bindGoalTool(send,attempt,'child',{authorize:r=>authority.authorize(r),active:r=>port.operationActive(r),settle:(i,a,p,n)=>port.settleEffect(i,a,p,n),read:()=>null,pending:()=>assert.fail('unexpected approval'),sanitize:x=>x,now:()=>4});
  const result=await tool.invoke(args,AbortSignal.timeout(1000));assert.equal(result.status,'uncertain');assert.equal(sends,1);
  port.interrupt(attempt.id,attempt.leaseToken,5);port.confirmStopped(attempt.id,'actual stopped',6);
  assert.equal(port.listTasks(run.id)[0].blocker,'effect_unverified');assert.equal(port.claim(task.id,7,100),null);
  let now=8;
  const store=new SqliteGoalActionReconciliation(db,(act,proof,n)=>port.settleReconciliation(act,proof,n)),reconciler=new GoalActionReconciler(store,act=>port.unknownActionScope(act,now)?send:null,()=>now);
  await reconciler.run();assert.equal(sends,1);assert.equal(port.listTasks(run.id)[0].blocker,'effect_unverified');
  if(cancelling)assert.equal(port.archiveGoal('g',1,9),true);
  visible=true;now=50000;
  await reconciler.run();assert.equal(sends,1);assert.equal(port.listTasks(run.id)[0].state,cancelling?'cancelled':'verifying');
  assert.equal(store.dueUnknown(now,1).length,0);
  if(cancelling){assert.equal(port.getRun(run.id).state,'cancelled');assert.equal(port.getGoal('g').state,'archived');}
  else assert.equal(port.acceptTask(task.id,attempt.id,'exact verified sent receipt',now+1),true);
});
test('read-only reconciliation is fenced again at actual IMAP read, even if authority is restored before connection finishes',async t=>{
  for(const scenario of ['revoke','stop','revoke_restore','stop_restore'])await t.test(scenario,async x=>{
    const db=new DatabaseSync(':memory:');x.after(()=>db.close());
    let entered,release,mailboxLocks=0,searches=0,fetches=0,closed=0;
    const started=new Promise(r=>{entered=r;});
    const account={id:'mail',email:'fixture@example.test',label:'fixture',provider:'custom',imapSecure:true,smtpSecure:true,lastVerifiedAt:'2026-01-01',secretKey:'key',imapHost:'fixture',imapPort:993,smtpHost:'fixture',smtpPort:465};
    const service=new EmailService({get:()=>({emails:[account]})},{get:()=> 'synthetic'},{createImapClient:()=>({
      connect:()=>{entered();return new Promise(r=>{release=r;});},getMailboxLock:async()=>{mailboxLocks++;return {release(){}};},search:async()=>{searches++;return [1];},
      fetchOne:async()=>{fetches++;return {source:Buffer.from('fake')};},close(){closed++;},logout:async()=>{},mailbox:false
    }),parseRawEmail:async()=>assert.fail('revoked request must never fetch/parse')});
    const entry=new GoalEmailPool(()=>[account],()=> 'synthetic',service).snapshot()[0],send=entry.tools.find(t=>t.name.startsWith('email_send_'));
    const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);
    kernel.createGoal({id:'g',kind:'once',title:'send',objective:'send exact message',acceptance:['receipt'],constraints:[],authorizationRef:'root',triggerSpec:null});
    const classified=send.classify({to:'receiver@example.test',subject:'fixture',text:'body'}),op=classified.operation;
    const root={id:'root',goalId:'g',goalRevision:1,revision:1,validFrom:0,validUntil:1000000,revokedAt:null,rules:[{id:'send',capability:'email.send',target:op.target,maxRisk:'high',mode:'automatic'}]};
    assert.equal(authority.installOwnerAuthorization(root),true);
    kernel.registerWorker({id:'w',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:false,bindings:{skills:[],mcp:[send.binding]}},{skills:[],mcp:[entry.manifest]},0);
    const run=kernel.trigger('g','once',[{key:'send',objective:'send once',acceptance:['proof'],capabilities:['email.send'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],1),task=port.listTasks(run.id)[0];
    assert.equal(authority.restrictToTask({id:'child',rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:run.id,taskId:task.id,ruleIds:['send'],maxRisk:'high',validUntil:900000,revokedAt:null},2),true);
    const attempt=port.claim(task.id,3,100).attempt;
    const disposition=authority.authorize({taskAuthorizationId:'child',attemptId:attempt.id,leaseToken:attempt.leaseToken,logicalActionKey:classified.logicalActionKey,operation:op,now:4});
    assert.equal(disposition.admitted,true);port.interrupt(attempt.id,attempt.leaseToken,5);port.confirmStopped(attempt.id,'transport stopped',6);
    let now=8;
    const store=new SqliteGoalActionReconciliation(db,(act,proof,n)=>port.settleReconciliation(act,proof,n)),reconciler=new GoalActionReconciler(store,act=>port.unknownActionScope(act,now)?send:null,()=>now);
    const flight=reconciler.run();assert.equal(reconciler.run(),flight);
    await started;now=9;
    if(scenario.startsWith('revoke')){
      assert.equal(authority.installOwnerAuthorization({...root,revision:2,revokedAt:now}),true);
      if(scenario.endsWith('restore'))assert.equal(authority.installOwnerAuthorization({...root,revision:3}),true);
    }else{
      port.emergencyStop(true,now);
      if(scenario.endsWith('restore')){port.emergencyStop(false,now);assert.equal(port.controlRun(run.id,'running',port.getRun(run.id).controlRevision,now),true);}
    }
    release();await flight;
    assert.equal(mailboxLocks,0);assert.equal(searches,0);assert.equal(fetches,0);assert.ok(closed>0);
    assert.equal(db.prepare('SELECT state FROM goal_action_intents WHERE id=?').get(disposition.actionId).state,'unknown');
    assert.equal(port.listTasks(run.id)[0].blocker,'effect_unverified');
    await reconciler.close();
  });
});
test('IMAP command fences reject an ordinary read/list/monitor after delayed connection',async t=>{
  for(const operation of ['listMessages','readMessage','pollInbox'])await t.test(operation,async()=>{
    let enter,release,allowed=true,mailboxLocks=0;
    const started=new Promise(r=>{enter=r;}),account={id:'mail',email:'fixture@example.test',label:'fixture',provider:'custom',imapSecure:true,lastVerifiedAt:'2026-01-01',secretKey:'key'};
    const service=new EmailService({get:()=>({emails:[account]})},{get:()=> 'synthetic'},{createImapClient:()=>({
      connect:()=>{enter();return new Promise(r=>{release=r;});},getMailboxLock:async()=>{mailboxLocks++;throw Error('Unexpected IMAP access');},close(){},logout:async()=>{}
    })});
    const guard={signal:AbortSignal.timeout(1000),confirm:()=>allowed},flight=operation==='pollInbox'?service.pollInbox('mail',undefined,guard):service[operation]({account:'mail',uid:1},guard);
    await started;allowed=false;release();
    await assert.rejects(flight,/scope ended/);assert.equal(mailboxLocks,0);
  });
});

test('cancelling a Run with unverified external effect converges cleanly via reconciliation or explicit second cancel without erasing audit ledger',async t=>{
  for(const mode of ['reconcile_still_unknown','explicit_force_cancel'])await t.test(mode,async x=>{
    const db=new DatabaseSync(':memory:');x.after(()=>db.close());
    let sends=0;
    const a={id:'mail',email:'fixture@example.test',label:'fixture',imapSecure:true,smtpSecure:true,lastVerifiedAt:'2026-01-01',secretKey:'key',imapHost:'fixture',imapPort:993,smtpHost:'fixture',smtpPort:465};
    const service={listMessages:async()=>({messages:[],total:0}),readMessage:async()=>({message:{}}),pollInbox:async()=>({}),sendEmail:async()=>{sends++;throw Error('SMTP response lost');},findSentMessage:async()=>null};
    const entry=new GoalEmailPool(()=>[a],()=>'fixture-token',service).snapshot()[0],send=entry.tools.find(t=>t.name.startsWith('email_send_'));
    const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);
    kernel.createGoal({id:'g',kind:'recurring',title:'send',objective:'send once',acceptance:['proof'],constraints:[],authorizationRef:'root',triggerSpec:[{id:'manual',kind:'manual',overlap:'skip'}]});
    const args={to:'receiver@example.test',subject:'fixture',text:'exact body'},op=send.classify(args).operation;
    const root={id:'root',goalId:'g',goalRevision:1,revision:1,validFrom:0,validUntil:1000000,revokedAt:null,rules:[{id:'send',capability:'email.send',target:op.target,maxRisk:'high',mode:'automatic'}]};
    assert.equal(authority.installOwnerAuthorization(root),true);
    kernel.registerWorker({id:'w',revision:'1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:false,bindings:{skills:[],mcp:[send.binding]}},{skills:[],mcp:[entry.manifest]},0);
    const run=kernel.trigger('g','m1',[{key:'send',objective:'send once',acceptance:['proof'],capabilities:['email.send'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],1),task=port.listTasks(run.id)[0];
    assert.equal(authority.restrictToTask({id:'child',rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:run.id,taskId:task.id,ruleIds:['send'],maxRisk:'high',validUntil:900000,revokedAt:null},2),true);
    const attempt=port.claim(task.id,3,100).attempt;
    const tool=bindGoalTool(send,attempt,'child',{authorize:r=>authority.authorize(r),active:r=>port.operationActive(r),settle:(i,at,p,n)=>port.settleEffect(i,at,p,n),read:()=>null,pending:()=>assert.fail('unexpected approval'),sanitize:s=>s,now:()=>4});
    const result=await tool.invoke(args,AbortSignal.timeout(1000));
    assert.equal(result.status,'uncertain');
    port.interrupt(attempt.id,attempt.leaseToken,5);
    port.confirmStopped(attempt.id,'actual stopped',6);
    assert.equal(port.listTasks(run.id)[0].blocker,'effect_unverified');

    let now=8;
    const store=new SqliteGoalActionReconciliation(db,(act,proof,n)=>port.settleReconciliation(act,proof,n));
    const reconciler=new GoalActionReconciler(store,act=>port.unknownActionScope(act,now)?send:null,()=>now);
    // Initial check while running keeps waiting/effect_unverified with backoff.
    await reconciler.run();
    assert.equal(port.listTasks(run.id)[0].blocker,'effect_unverified');
    // First cancel enters cancelling and resets backoff so reconciliation is immediately due.
    assert.equal(port.controlRun(run.id,'cancelling',port.getRun(run.id).controlRevision,9),true);
    assert.equal(port.getRun(run.id).mode,'cancelling');
    assert.equal(store.dueUnknown(9,2).length,1,'cancelling run should be immediately due for final reconciliation');

    if(mode==='reconcile_still_unknown'){
      now=10;
      await reconciler.run();
    }else{
      // Explicit second cancel on already-cancelling run immediately finalizes already-stopped effect_unverified task.
      assert.equal(port.controlRun(run.id,'cancelling',port.getRun(run.id).controlRevision,10),true);
    }

    assert.equal(sends,1,'must never replay external write during cancel');
    assert.equal(port.listTasks(run.id)[0].state,'cancelled');
    assert.equal(port.getRun(run.id).state,'cancelled');
    assert.equal(store.dueUnknown(20,2).length,0);
    // Audit ledger retains unknown state permanently; never erased or falsely marked confirmed/failed_safe.
    const intent=db.prepare('SELECT state FROM goal_action_intents WHERE task_id=?').get(task.id);
    assert.equal(intent.state,'unknown');
    // Goal is no longer bricked by overlap:skip and can enqueue a fresh occurrence.
    const nextOcc=port.enqueue('g','m2','manual',20);
    assert.equal(nextOcc.state,'queued');
  });
});
