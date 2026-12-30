import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {GoalMainChat} from '../dist/runtime/goal-main-chat.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
async function fixture(t,output,resources=[]){
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port),chat=new SqliteGoalChat(db);
  const main=new GoalMainChat({chat,port,model:()=>({prompt:async()=>({text:JSON.stringify(output),stopReason:'stop',toolCalls:0}),stop:async()=>({confirmed:true,evidence:'stopped'})}),createGoal:g=>kernel.createGoal(g),
    installAuthorization:r=>authority.installOwnerAuthorization(r),readCapabilities:()=>['browser.read','email.read'],knownCapabilities:()=>['browser.read','email.read'],knownResources:()=>resources,sanitize:x=>x,now:()=>1000});
  t.after(async()=>{await main.dispose();db.close();});
  const submit=async(id,text)=>{main.submit(id,text);for(let i=0;i<100;i++){const g=port.listGoals().find(g=>g.definition.objective===text);if(g&&main.history().some(m=>m.role==='assistant'))return g;await new Promise(r=>setTimeout(r,5));}throw Error('intake timeout');};
  return {port,submit};
}
test('explicit exact URL read can be delegated without repeated approval; model-only or prefix targets need owner scope confirmation',async t=>{
  const output={kind:'goal',title:'read',goalKind:'once',acceptance:['read proof'],capabilities:['browser.read'],authorizationTargets:[{capability:'browser.read',target:'https://x.com/home',maxRisk:'low',mode:'automatic'}]};
  const a=await fixture(t,output);
  const g=await a.submit('one','帮我查看 https://x.com/home');
  assert.equal(a.port.root(g.definition.authorizationRef).rules[0].target,'https://x.com/home');
  const b=await fixture(t,output);
  const h=await b.submit('two','查看 https://x.com/home-else');
  assert.equal(b.port.root(h.definition.authorizationRef),null);
  assert.equal(h.definition.authorizationProposal[0].target,'https://x.com/home');
});
test('explicit new-mail monitoring with a single verified account installs scoped notify grant and waits for real event, not fake initial run',async t=>{
  const output={kind:'goal',title:'mail',goalKind:'recurring',acceptance:['notify'],capabilities:['email.read']};
  const a=await fixture(t,output,[{capability:'email.read',target:'mailbox:fixture:INBOX',label:'fixture',sourceId:'email:fixture',email:'fixture@example.test'}]);
  const g=await a.submit('mail','收到新邮件时通知我');
  const trigger=g.definition.triggerSpec.find(t=>t.kind==='event');
  assert.equal(trigger.sourceId,'email:fixture');assert.equal(a.port.root(g.definition.authorizationRef).rules[0].mode,'notify');assert.equal(a.port.root(g.definition.authorizationRef).validUntil,253402300799999);assert.equal(a.port.listOccurrences(10).length,0);
});
test('unknown required capability retains the semantic name without fabricating a verified Worker or implicit authorization',async t=>{
  const a=await fixture(t,{kind:'goal',title:'publish',goalKind:'once',acceptance:['confirmed publication'],capabilities:['csdn.publish']});
  const g=await a.submit('missing','帮我发布 CSDN 文章');
  assert.deepEqual(g.definition.requiredCapabilities,['csdn.publish']);assert.equal(a.port.root(g.definition.authorizationRef),null);
  const {goalCapabilityGaps}=await import('../dist/domain/goals/goal-capability-gap.js');
  assert.deepEqual(goalCapabilityGaps(g.definition,1,['goal.compute'],[],[],null,1000),[{capability:'csdn.publish',reason:'not_in_pool',candidates:[]}]);
});

test('get_goal_result exposes run verifications and blocked per-task verification reason',async t=>{
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db);
  const goal={id:'goal-ver-test',kind:'once',title:'Verify visibility',objective:'Verify visibility',acceptance:['done'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null};
  kernel.createGoal(goal);
  assert.ok(port.enqueue(goal.id,'initial','manual',1000));
  const {SqliteGoalScheduling}=await import('../dist/adapters/storage/sqlite-goal-scheduling.js');
  const store=new SqliteGoalScheduling(db);
  const planClaim=store.claimPlan(1000,60000);
  const tasks=[{key:'t1',objective:'check',acceptance:['done'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}];
  store.settlePlan(planClaim,tasks,'planned',1000);
  const run=port.startRun(goal.id,'initial',tasks,1000);
  const task=port.listTasks(run.id)[0];
  db.prepare("INSERT INTO goal_verifications(subject,subject_id,run_id,attempt_id,state,token,lease_until,next_at,reason) VALUES('task',?,?,?,?,NULL,NULL,NULL,'acceptance_not_verified')").run(task.id,run.id,null,'blocked');
  let toolResult;
  const main=new GoalMainChat({
    chat,
    port,
    verifications:runId=>store.verificationStatus(runId),
    model:()=>({
      prompt:async(_prompt,tools)=>{
        const getGoalResult=tools.find(x=>x.name==='get_goal_result');
        toolResult=await getGoalResult.invoke({runId:run.id},new AbortController().signal);
        return {text:JSON.stringify({kind:'reply',text:'checked'}),stopReason:'stop',toolCalls:1};
      },
      stop:async()=>({confirmed:true,evidence:'stopped'}),
    }),
    createGoal:g=>kernel.createGoal(g),
    knownCapabilities:()=>['goal.compute'],
    sanitize:x=>x,
    now:()=>2000,
  });
  t.after(async()=>{await main.dispose();db.close();});
  main.submit('check-run','查询结果');
  for(let i=0;i<100;i++){if(toolResult&&main.history().some(m=>m.role==='assistant'))break;await new Promise(r=>setTimeout(r,10));}
  assert.equal(toolResult.state,run.state);
  assert.deepEqual(toolResult.verifications,[{subject:'task',id:task.id,state:'blocked',reason:'acceptance_not_verified'}]);
  assert.deepEqual(toolResult.tasks[0].verification,{subject:'task',id:task.id,state:'blocked',reason:'acceptance_not_verified'});
});

test('P0-4: paused/completed/archived goal after restart finishes immediately without blocking unrelated chat',async t=>{
  const {createHash}=await import('node:crypto');
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db);
  const reqId='req-paused',goalId='owner:'+createHash('sha256').update(reqId).digest('hex');
  const goal={id:goalId,kind:'once',title:'已暂停任务',objective:'执行已暂停任务',acceptance:['done'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null};
  kernel.createGoal(goal);
  assert.equal(port.pauseGoal(goalId,true,1,1000),true);
  chat.submit(reqId,goal.objective,1000);
  const claim=chat.claim(1000);
  assert.ok(chat.saveProposal(claim,{kind:'goal',definition:goal},1000));
  // Simulate crash/restart with stale running row targeting a paused goal.
  db.prepare("UPDATE goal_chat_requests SET state='running',token='stale-tok',lease_until=500 WHERE request_id=?").run(reqId);
  const reopenedChat=new SqliteGoalChat(db);
  let now=2000,modelCalls=0;
  const main=new GoalMainChat({
    chat:reopenedChat,port,
    model:()=>({prompt:async()=>{modelCalls++;return {text:JSON.stringify({kind:'reply',text:'你好，我在'}),stopReason:'stop',toolCalls:0};},stop:async()=>({confirmed:true,evidence:'stopped'})}),
    createGoal:g=>kernel.createGoal(g),knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>now,
  });
  t.after(async()=>{await main.dispose();db.close();});
  main.start();
  const unrelated=await main.ask('req-hello','你好',3000);
  assert.equal(unrelated.reply,'你好，我在');
  const pausedReply=reopenedChat.getReply(reqId);
  assert.ok(pausedReply,'paused goal request must finish immediately instead of deferring forever');
  assert.match(pausedReply.text,/已暂停/);
  assert.equal(modelCalls,1);
  assert.equal(port.listOccurrences(10).length,0);
});

test('P0-4: transient post-proposal errors bound retries at 3 and do not block unrelated newer messages',async t=>{
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db);
  let now=1000,enqueueCalls=0;
  const wrappedPort=new Proxy(port,{
    get(target,prop){
      if(prop==='enqueue')return()=>{enqueueCalls++;throw Error('transient db busy');};
      const v=target[prop];return typeof v==='function'?v.bind(target):v;
    },
  });
  const main=new GoalMainChat({
    chat,port:wrappedPort,
    model:()=>({
      prompt:async prompt=>{
        const payload=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));
        if(payload.ownerMessage==='帮我建个总是失败的任务'){
          return {text:JSON.stringify({kind:'goal',title:'易失败任务',goalKind:'once',acceptance:['ok'],capabilities:['goal.compute']}),stopReason:'stop',toolCalls:0};
        }
        return {text:JSON.stringify({kind:'reply',text:'新消息正常响应'}),stopReason:'stop',toolCalls:0};
      },
      stop:async()=>({confirmed:true,evidence:'stopped'}),
    }),
    createGoal:g=>kernel.createGoal(g),knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>now,
  });
  t.after(async()=>{await main.dispose();db.close();});
  main.submit('req-fail','帮我建个总是失败的任务');
  main.start();
  for(let i=0;i<100&&enqueueCalls<1;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(enqueueCalls,1);
  const mid=db.prepare('SELECT state,token,retry_count,retry_after FROM goal_chat_requests WHERE request_id=?').get('req-fail');
  assert.equal(mid.state,'running');
  assert.equal(mid.token,null);
  assert.equal(mid.retry_count,1);
  assert.ok(mid.retry_after>now);
  // Newer unrelated message must complete immediately while req-fail is cooling down.
  const other=await main.ask('req-other','无关新消息',3000);
  assert.equal(other.reply,'新消息正常响应');
  // Advance past all 3 retries (1s, 2s, 4s).
  for(const step of [2500,5000,10000]){
    now=step;
    await new Promise(r=>setTimeout(r,380));
  }
  const done=chat.getReply('req-fail');
  assert.ok(done,'transient error must stop retrying after max 3 retries');
  assert.match(done.text,/停止自动重试/);
  assert.equal(enqueueCalls,4,'1 initial attempt + 3 retries');
  const finalRow=db.prepare('SELECT state,retry_count FROM goal_chat_requests WHERE request_id=?').get('req-fail');
  assert.equal(finalRow.state,'completed');
  assert.equal(finalRow.retry_count,3);
});

test('schedule parser resolves Chinese time-of-day modifiers and never coerces invalid explicit times to 09:00',async()=>{
  const {ownerGoalTriggers}=await import('../dist/domain/goals/goal-intake-schedule.js');
  const cases=[
    ['每天晚上8点提醒我','20:00'],
    ['每天下午3点半汇报','15:30'],
    ['每天中午12点整理','12:00'],
    ['每天凌晨1点备份','01:00'],
    ['每天早上7点15分起床','07:15'],
    ['每天上午10点零5分检查','10:05'],
    ['每天傍晚6点散步','18:00'],
    ['每天夜里11点一刻关灯','23:15'],
    ['每天晚上8点三刻检查','20:45'],
    ['每天晚上十二点清理','00:00'],
    ['每天下午三点半开会','15:30'],
    ['每日查看','09:00'],
  ];
  for(const [input,expected] of cases){
    const triggers=ownerGoalTriggers(input,1000,'Asia/Shanghai');
    assert.equal(triggers[1]?.kind,'daily',input);
    assert.equal(triggers[1]?.scheduleLocalTime,expected,input);
  }
  for(const invalid of ['每天晚上','每天晚上25点','每天下午3点99分']){
    assert.deepEqual(ownerGoalTriggers(invalid,1000,'Asia/Shanghai').map(t=>t.kind),['manual'],invalid);
  }
});

test('IM timeout cancels unclaimed or pre-proposal request so retry cannot create duplicate goals',async t=>{
  // Part A: unclaimed queued request cancelled on timeout
  const db1=new DatabaseSync(':memory:'),port1=new SqliteGoalKernel(db1,reduceGoalTask),kernel1=new GoalKernel(port1),chat1=new SqliteGoalChat(db1);
  let seq=0,ready=false;
  const main1=new GoalMainChat({
    chat:chat1,port:port1,canModel:()=>ready,
    model:()=>({
      prompt:async()=>{seq++;return {text:JSON.stringify({kind:'goal',title:'唯一目标'+seq,goalKind:'once',acceptance:['ok'],capabilities:['goal.compute']}),stopReason:'stop',toolCalls:0};},
      stop:async()=>({confirmed:true,evidence:'stopped'}),
    }),
    createGoal:g=>kernel1.createGoal(g),knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>Date.now(),
  });
  t.after(async()=>{await main1.dispose();db1.close();});
  main1.start();
  // Model unavailable so 'im-1' stays unclaimed (state='queued') when ask() times out.
  await assert.rejects(main1.ask('im-1','帮我建个目标',120),/request cancelled/);
  assert.equal(db1.prepare('SELECT state FROM goal_chat_requests WHERE request_id=?').get('im-1').state,'cancelled');
  ready=true;
  const res=await main1.ask('im-2','帮我建个目标',3000);
  assert.match(res.reply,/已登记目标/);
  assert.equal(port1.listGoals().length,1,'cancelled timed-out request must never register a second goal');

  // Part B: in-flight pre-proposal request cancelled and aborted on timeout
  const db2=new DatabaseSync(':memory:'),port2=new SqliteGoalKernel(db2,reduceGoalTask),kernel2=new GoalKernel(port2),chat2=new SqliteGoalChat(db2);
  let releaseSlow,slowStartedResolve,callIdx=0;
  const slowStarted=new Promise(r=>{slowStartedResolve=r;});
  const slowGate=new Promise(r=>{releaseSlow=r;});
  const main2=new GoalMainChat({
    chat:chat2,port:port2,
    model:()=>({
      prompt:async(_p,_tools,_opts,signal)=>{
        const idx=++callIdx;
        if(idx===1){
          slowStartedResolve();
          await slowGate;
          // Return goal JSON even after abort to verify DB cancel blocks goal registration.
          return {text:JSON.stringify({kind:'goal',title:'超时目标',goalKind:'once',acceptance:['ok'],capabilities:['goal.compute']}),stopReason:'stop',toolCalls:0};
        }
        signal?.throwIfAborted?.();
        return {text:JSON.stringify({kind:'goal',title:'重试目标',goalKind:'once',acceptance:['ok'],capabilities:['goal.compute']}),stopReason:'stop',toolCalls:0};
      },
      stop:async()=>({confirmed:true,evidence:'stopped'}),
    }),
    createGoal:g=>kernel2.createGoal(g),knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>Date.now(),
  });
  t.after(async()=>{await main2.dispose();db2.close();});
  main2.start();
  const timedOut=main2.ask('im-slow','帮我建个慢目标',150);
  await slowStarted;
  await assert.rejects(timedOut,/request cancelled/);
  assert.equal(db2.prepare('SELECT state FROM goal_chat_requests WHERE request_id=?').get('im-slow').state,'cancelled');
  releaseSlow();
  const retried=await main2.ask('im-retry','帮我建个目标',3000);
  assert.match(retried.reply,/重试目标/);
  assert.equal(port2.listGoals().length,1,'late response from cancelled request must not register duplicate goal');
});

test('IM stop aborts only the active main-chat turn without flipping global emergencyStop',async t=>{
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db);
  let turnStartedResolve,callIdx=0,sawAbort=false;
  const turnStarted=new Promise(r=>{turnStartedResolve=r;});
  const main=new GoalMainChat({
    chat,port,
    model:()=>({
      prompt:async(_p,_tools,_opts,signal)=>{
        const idx=++callIdx;
        if(idx===1){
          turnStartedResolve();
          return await new Promise((resolve,reject)=>{
            signal.addEventListener('abort',()=>{sawAbort=true;reject(new Error('aborted'));},{once:true});
          });
        }
        return {text:JSON.stringify({kind:'reply',text:'后续对话正常'}),stopReason:'stop',toolCalls:0};
      },
      stop:async()=>({confirmed:true,evidence:'stopped'}),
    }),
    createGoal:g=>kernel.createGoal(g),knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>Date.now(),
  });
  t.after(async()=>{await main.dispose();db.close();});
  assert.equal(main.abortActive(),false);
  main.start();
  const first=main.ask('turn-1','长时间处理的消息',5000);
  await turnStarted;
  assert.equal(main.abortActive(),true);
  assert.equal(port.isStopped(),false,'abortActive must NOT flip global emergencyStop');
  const firstReply=await first;
  assert.equal(sawAbort,true);
  assert.match(firstReply.reply,/已停止/);
  assert.equal(port.listGoals().length,0);
  const secondReply=await main.ask('turn-2','继续聊天',3000);
  assert.equal(secondReply.reply,'后续对话正常');
  assert.equal(port.isStopped(),false);
});

test('SqliteGoalChat migrates legacy goal_chat_requests table without cancelled constraint',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE goal_chat_messages(id TEXT PRIMARY KEY,role TEXT NOT NULL CHECK(role IN ('user','assistant')),text TEXT NOT NULL,at INTEGER NOT NULL);
    CREATE TABLE goal_chat_requests(request_id TEXT PRIMARY KEY,message_id TEXT NOT NULL REFERENCES goal_chat_messages(id),state TEXT NOT NULL CHECK(state IN ('queued','running','completed')),token TEXT,lease_until INTEGER,proposal_json TEXT,goal_id TEXT);
    INSERT INTO goal_chat_messages VALUES('m1','user','hello',1000);
    INSERT INTO goal_chat_requests VALUES('legacy-1','m1','queued',NULL,NULL,NULL,NULL);`);
  const chat=new SqliteGoalChat(db);
  assert.equal(chat.cancelQueued('legacy-1'),true);
  assert.equal(db.prepare('SELECT state FROM goal_chat_requests WHERE request_id=?').get('legacy-1').state,'cancelled');
  assert.equal(chat.claim(2000),null);
});
