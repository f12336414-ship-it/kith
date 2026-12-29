import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalScheduling} from '../dist/adapters/storage/sqlite-goal-scheduling.js';
import {SqliteGoalSkills} from '../dist/adapters/storage/sqlite-goal-skills.js';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {SqliteGoalBrowserResources} from '../dist/adapters/storage/sqlite-goal-browser-resources.js';
import {GoalBrowserReader} from '../dist/adapters/browser/goal-browser-reader.js';
import {GoalCsdnWriter} from '../dist/adapters/browser/goal-csdn-writer.js';
import {GoalEmailPool} from '../dist/adapters/email/goal-email-pool.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {GoalRuntimeScheduler} from '../dist/runtime/goal-runtime-scheduler.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {decideGoalSkill} from '../dist/domain/goals/goal-skill-evaluation.js';
import {validateWorker} from '../dist/domain/goals/worker-capabilities.js';
import {createGoalWorkerCatalog,fingerprint} from '../dist/wiring/goal-worker-catalog.js';

const testPin={connectionId:'order-model',version:1,name:'order-model',model:'fixed-model',source:'worker'};

function setupKernel(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask);
  const store=new SqliteGoalScheduling(db);
  const kernel=new GoalKernel(port);
  const skills=new SqliteGoalSkills(db,decideGoalSkill);
  const auth=new GoalAuthorityService(port);
  return {db,port,store,kernel,skills,auth};
}

test('validateWorker enforces resourceLocks shape, uniqueness and length',()=>{
  const base={
    id:'w1',revision:'r1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:false,
    capabilities:{bindings:{skills:[],mcp:[]},available:[],unavailable:[]},
  };
  assert.doesNotThrow(()=>validateWorker({...base,resourceLocks:['csdn-account:m0_59392335','browser-write:default']}));
  assert.throws(()=>validateWorker({...base,resourceLocks:['dup','dup']}),/resource locks/i);
  assert.throws(()=>validateWorker({...base,resourceLocks:['bad lock with space']}),/resource locks/i);
  assert.throws(()=>validateWorker({...base,resourceLocks:Array.from({length:17},(_,i)=>'lock:'+i)}),/resource locks/i);
});

test('browser read workers converge by profile, keep origin allowlists, retire legacy browser workers and keep offline MCP recovery',t=>{
  const {db,port,kernel,skills}=setupKernel(t);
  const journal=new SqliteGoalBrowserResources(db,()=>true);
  const browserReader=new GoalBrowserReader(journal,()=>10);
  const dummyConnect=async()=>({endpoint:'http://127.0.0.1:9222',verifiedWs:'ws://127.0.0.1:9222/devtools/browser/test'});
  const browserProfiles=()=>[
    {name:'X · 浏览 [default]',origin:'https://x.com',profile:'default',subresourceOrigins:[],connect:dummyConnect},
    {name:'CSDN · 浏览 [default]',origin:'https://blog.csdn.net',profile:'default',subresourceOrigins:[],connect:dummyConnect},
    {name:'CSDN · 主页 [default]',origin:'https://www.csdn.net',profile:'default',subresourceOrigins:[],connect:dummyConnect},
    {name:'CSDN · 创作者中心 [default]',origin:'https://mp.csdn.net',profile:'default',subresourceOrigins:[],connect:dummyConnect},
    {name:'Work Docs [work]',origin:'https://docs.example.com',profile:'work',subresourceOrigins:[],connect:dummyConnect},
  ];
  let mcpHealth='available';
  const mcpTool={name:'lookup',description:'lookup',inputSchema:{type:'object'},binding:{id:'fixture',version:'v1'},classify:()=>null,call:async()=>null};
  const mcpPool=()=>[{manifest:{id:'fixture',version:'v1',health:mcpHealth,tools:[{name:'lookup',provides:['fixture.read']}]},tools:mcpHealth==='available'?[mcpTool]:[]}];

  // Seed a superseded legacy per-origin browser permanent worker.
  const legacyId='browser:'+fingerprint('CSDN · 浏览 [default]').slice(0,24);
  kernel.registerWorker({
    id:legacyId,displayName:'CSDN · 浏览 [default]',role:'受控网页读取与截图',revision:'legacy-r1',
    lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,
    modelPin:testPin,bindings:{skills:[],mcp:[{id:'browser:legacy',version:'v1'}]},
  },{skills:[],mcp:[{id:'browser:legacy',version:'v1',health:'available',tools:[{name:'read',provides:['browser.read']}]}]},1);

  const catalog=createGoalWorkerCatalog(
    {model:()=>({pin:testPin,catalogRevision:1,capacity:3}),browserProfiles,mcpPool},
    {port,kernel,skills,pool:{scan:()=>[]},browserReader,now:()=>10},
  );
  assert.equal(catalog.refresh(),true);
  port.reconcileWorkers(11);

  const workers=port.workers();
  const eligibleBrowsers=workers.filter(w=>w.state==='eligible'&&w.registration.id.startsWith('browser-read:'));
  assert.equal(eligibleBrowsers.length,2);
  assert.ok(eligibleBrowsers.some(w=>w.registration.id==='browser-read:default'));
  const workWorker=eligibleBrowsers.find(w=>w.registration.id!=='browser-read:default');
  assert.ok(workWorker);
  assert.equal(workWorker.registration.displayName,'受控网页只读 [work]');

  // Legacy per-origin browser worker is retired and reclaimed; version audit remains readable.
  const legacy=workers.find(w=>w.registration.id===legacyId);
  assert.equal(legacy.state,'reclaimed');
  assert.ok(port.workerVersion(legacyId,'legacy-r1'));

  // Grouped tools enforce per-profile origin boundaries strictly.
  const defaultBlueprint=catalog.current().find(b=>b.id==='browser-read:default');
  const readTool=defaultBlueprint.tools.find(tool=>tool.name.startsWith('browser_read_'));
  assert.equal(readTool.acceptsTarget({capability:'browser.read',target:'https://blog.csdn.net/article',targetMatch:'origin'}),true);
  assert.equal(readTool.acceptsTarget({capability:'browser.read',target:'https://x.com/home',targetMatch:'origin'}),true);
  assert.equal(readTool.acceptsTarget({capability:'browser.read',target:'https://docs.example.com/page',targetMatch:'origin'}),false);
  assert.equal(readTool.acceptsTarget({capability:'browser.read',target:'https://evil.example/page',targetMatch:'origin'}),false);
  assert.ok(readTool.classify({url:'https://mp.csdn.net/mp_blog/creation/editor'}));
  assert.equal(readTool.classify({url:'https://docs.example.com/page'}),null);
  assert.equal(readTool.classify({url:'https://x.com/home',extra:true}),null);

  // Offline MCP permanent worker stays eligible with empty capabilities and recovers cleanly.
  mcpHealth='offline';
  catalog.refresh();
  const mcpWorker=()=>port.workers().find(w=>w.registration.id==='mcp:fixture');
  assert.equal(mcpWorker().state,'eligible');
  assert.deepEqual(mcpWorker().registration.capabilities.available,[]);
  mcpHealth='available';
  catalog.refresh();
  assert.equal(mcpWorker().state,'eligible');
  assert.deepEqual(mcpWorker().registration.capabilities.available,['fixture.read']);
});

test('3-tier scheduling lanes prioritize P0 approvals > P1 once/manual > P2 recurring while keeping fairness within tier',t=>{
  const {db,port,store,kernel,auth}=setupKernel(t);
  // Seed goals: earlier P2 daily, later P1 once, later P1 manual recurring, and P2 interval for P0 approval resume.
  kernel.createGoal({
    id:'p2-daily',kind:'recurring',title:'daily',objective:'daily',acceptance:['ok'],constraints:[],authorizationRef:null,
    triggerSpec:[{id:'daily-1',kind:'daily',startAt:100,scheduleLocalTime:'09:00',scheduleTimeZone:'UTC',overlap:'skip'}],
  });
  kernel.createGoal({
    id:'p2-interval',kind:'recurring',title:'interval',objective:'interval',acceptance:['ok'],constraints:[],authorizationRef:'auth-p0',
    triggerSpec:[{id:'int-1',kind:'interval',startAt:110,intervalMs:60000,overlap:'skip'}],
  });
  kernel.createGoal({
    id:'p1-once',kind:'once',title:'once',objective:'once',acceptance:['ok'],constraints:[],authorizationRef:null,
    triggerSpec:null,
  });
  kernel.createGoal({
    id:'p1-manual',kind:'recurring',title:'manual-rec',objective:'manual',acceptance:['ok'],constraints:[],authorizationRef:null,
    triggerSpec:[
      {id:'manual-btn',kind:'manual',overlap:'skip'},
      {id:'daily-2',kind:'daily',startAt:100,scheduleLocalTime:'09:00',scheduleTimeZone:'UTC',overlap:'skip'},
    ],
  });
  assert.ok(auth.installOwnerAuthorization({
    id:'auth-p0',goalId:'p2-interval',goalRevision:1,revision:1,validFrom:0,validUntil:100000,revokedAt:null,
    rules:[{id:'r1',capability:'goal.compute',target:'local',maxRisk:'low',mode:'automatic'}],
  }));

  // Queue occurrences: P2 earliest (at=100), P1 later (at=200, 210).
  port.enqueue('p2-daily','k-daily','daily-1',100);
  port.enqueue('p2-interval','k-int','int-1',110);
  port.enqueue('p1-once','k-once','manual',200);
  port.enqueue('p1-manual','k-man','manual-btn',210);

  // claimPlan picks P1 once (at=200) -> P1 manual (at=210) -> P2 daily (at=100) -> P2 interval (at=110).
  const p1a=store.claimPlan(500,60000);
  assert.equal(p1a.occurrence.goalId,'p1-once');
  const p1b=store.claimPlan(500,60000);
  assert.equal(p1b.occurrence.goalId,'p1-manual');
  const p2a=store.claimPlan(500,60000);
  assert.equal(p2a.occurrence.goalId,'p2-daily');
  const p2b=store.claimPlan(500,60000);
  assert.equal(p2b.occurrence.goalId,'p2-interval');

  const spec=(key)=>({key,objective:key,acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2});
  const rDaily=port.startRun('p2-daily','k-daily',[spec('d1'),spec('d2')],501);
  const rInt=port.startRun('p2-interval','k-int',[spec('i-app'),spec('i-scope')],501);
  const rOnce=port.startRun('p1-once','k-once',[spec('o1'),spec('o2')],501);
  const rMan=port.startRun('p1-manual','k-man',[spec('m1')],501);

  const intTasks=port.listTasks(rInt.id);
  const tApproved=intTasks.find(x=>x.key==='i-app');
  const tScope=intTasks.find(x=>x.key==='i-scope');
  // Attach an approved unused goal_approval to tApproved.
  db.prepare("INSERT INTO goal_approvals(id,task_id,root_id,root_revision,child_id,operation_key,operation_json,state,expires_at,used_at,created_at) VALUES('app1',?,'auth-p0',1,'c1','op1','{}','approved',99999,NULL,500)").run(tApproved.id);
  // Attach an approved goal_scope_request matching current attempt_count for tScope.
  const workerSkill={id:'goal-compute',version:'v1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  kernel.registerWorker({id:'goal-compute',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:5,readOnly:true,bindings:{skills:[{id:'goal-compute',version:'v1'}],mcp:[]}},{skills:[workerSkill],mcp:[]},1);
  const claimScope=port.claim(tScope.id,502,10000);
  assert.ok(claimScope);
  db.prepare("INSERT INTO goal_scope_requests(id,task_id,attempt_id,root_id,root_revision,operation_json,state,created_at,checkpoint_id) VALUES('sr1',?,?,'auth-p0',1,'{}','approved',502,NULL)").run(tScope.id,claimScope.attempt.id);
  // Return tScope to ready so it appears in runnableTasks as P0 scope-approved resume.
  assert.ok(port.interrupt(claimScope.attempt.id,claimScope.attempt.leaseToken,503,true));
  assert.ok(port.confirmStopped(claimScope.attempt.id,'stopped',504));

  const runnable=store.runnableTasks(20).map(r=>r.taskId);
  const dailyIds=port.listTasks(rDaily.id).map(x=>x.id);
  const onceIds=port.listTasks(rOnce.id).map(x=>x.id);
  const manId=port.listTasks(rMan.id)[0].id;

  // First two must be P0 (tApproved & tScope).
  assert.deepEqual(new Set(runnable.slice(0,2)),new Set([tApproved.id,tScope.id]));
  // Next tier must be P1 round-robin (position 1 of rOnce & rMan, then position 2 of rOnce).
  assert.deepEqual(new Set(runnable.slice(2,4)),new Set([onceIds[0],manId]));
  assert.equal(runnable[4],onceIds[1]);
  // Last tier must be P2 (rDaily tasks).
  assert.deepEqual(runnable.slice(5),dailyIds);

  // claimVerification prioritizes P1 task ahead of P2 task even though P2 task row was inserted earlier.
  const cDaily=port.claim(dailyIds[0],510,10000);
  assert.ok(port.observe(cDaily.attempt.id,cDaily.attempt.leaseToken,'daily obs',511));
  assert.ok(port.confirmStopped(cDaily.attempt.id,'stopped',512));
  const cOnce=port.claim(onceIds[0],513,10000);
  assert.ok(port.observe(cOnce.attempt.id,cOnce.attempt.leaseToken,'once obs',514));
  assert.ok(port.confirmStopped(cOnce.attempt.id,'stopped',515));
  const vClaim=store.claimVerification('task',520,60000);
  assert.equal(vClaim.id,onceIds[0]);
});

test('conservative interactive yielding stops new admissions without aborting running tasks or setting provider blocker, and SqliteGoalChat.hasPending tracks waitability',async t=>{
  const {db,port,store,kernel}=setupKernel(t);
  const chat=new SqliteGoalChat(db);
  assert.equal(chat.hasPending(100),false);
  chat.submit('r1','hello',100);
  assert.equal(chat.hasPending(100),true);
  const claimed=chat.claim(101);
  assert.ok(claimed);
  assert.equal(chat.hasPending(102),false);
  assert.ok(chat.defer(claimed,500));
  assert.equal(chat.hasPending(499),false);
  assert.equal(chat.hasPending(500),true);
  const reclaimed=chat.claim(500);
  assert.ok(reclaimed);
  assert.equal(chat.hasPending(50000),false);
  assert.equal(chat.hasPending(reclaimed.leaseUntil??(500+60000)),true);
  assert.ok(chat.finish(reclaimed,'done',null,501));
  assert.equal(chat.hasPending(999999),false);

  const skill={id:'goal-compute',version:'v1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  kernel.registerWorker({id:'goal-compute',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:2,readOnly:true,bindings:{skills:[{id:'goal-compute',version:'v1'}],mcp:[]}},{skills:[skill],mcp:[]},1);
  kernel.createGoal({id:'g-yield',kind:'once',title:'y',objective:'y',acceptance:['ok'],constraints:[],authorizationRef:null,triggerSpec:null});
  const run=kernel.trigger('g-yield','k1',[
    {key:'t1',objective:'t1',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2},
    {key:'t2',objective:'t2',acceptance:['ok'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2},
  ],1);
  let yielding=true;
  let aborted=false;
  const started=[];
  let releaseTask;
  const gate=new Promise(r=>{releaseTask=r;});
  const sched=new GoalRuntimeScheduler({
    port,store,shouldYield:()=>yielding,maxConcurrent:2,
    plan:async()=>null,
    execute:async(claim,signal)=>{
      started.push(claim.task.key);
      signal.addEventListener('abort',()=>{aborted=true;});
      await gate;
    },
    verify:async()=>null,
    now:()=>100,
    intervalMs:60000,
  });
  t.after(async()=>{releaseTask();await sched.dispose();});

  // While yielding, queued tasks are NOT admitted and NOT marked blocker='provider'.
  await sched.tick();
  assert.equal(started.length,0);
  assert.equal(port.listTasks(run.id).every(x=>x.state==='ready'&&x.blocker===null),true);

  // Stop yielding -> tasks claim immediately.
  yielding=false;
  await sched.tick();
  await new Promise(r=>setImmediate(r));
  assert.equal(started.length,2);

  // Yielding again does NOT abort already-running tasks.
  yielding=true;
  await sched.tick();
  assert.equal(aborted,false);
  releaseTask();
});

test('cross-Goal write resource locks serialize same CSDN account across permanent and temporary composite workers without blocking other accounts or read-only tasks',t=>{
  const {db,port,kernel,skills,auth}=setupKernel(t);
  const journal=new SqliteGoalBrowserResources(db,()=>true);
  const browserReader=new GoalBrowserReader(journal,()=>10);
  const csdnWriter=new GoalCsdnWriter(journal,()=>10,()=>({
    saveDraft:async()=>({articleId:'1',confirmed:true}),
    publish:async()=>({articleId:'1',url:'https://blog.csdn.net/a/article/details/1',confirmed:true}),
    replyComment:async()=>({replyId:'1',confirmed:true}),
  }));
  const dummyConnect=async()=>({endpoint:'http://127.0.0.1:9222',verifiedWs:'ws://127.0.0.1:9222/devtools/browser/test'});
  const csdnWriteProfiles=()=>[
    {account:'m0_59392335',profile:'p1',connect:dummyConnect},
    {account:'other_acct',profile:'p2',connect:dummyConnect},
  ];
  const browserProfiles=()=>[
    {name:'CSDN · 浏览 [default]',origin:'https://blog.csdn.net',profile:'default',subresourceOrigins:[],connect:dummyConnect},
  ];
  const catalog=createGoalWorkerCatalog(
    {model:()=>({pin:testPin,catalogRevision:1,capacity:3}),browserProfiles,csdnWriteProfiles},
    {port,kernel,skills,pool:{scan:()=>[]},browserReader,csdnWriter,now:()=>10},
  );
  assert.equal(catalog.refresh(),true);

  const installAuth=(goalId,authId,rules)=>{
    assert.ok(auth.installOwnerAuthorization({id:authId,goalId,goalRevision:1,revision:1,validFrom:0,validUntil:10000,revokedAt:null,rules}));
  };
  // Goal A: permanent csdn-writer on m0_59392335
  kernel.createGoal({id:'g-a',kind:'once',title:'A',objective:'A',acceptance:['ok'],constraints:[],authorizationRef:'auth-a',triggerSpec:null});
  installAuth('g-a','auth-a',[{id:'ra',capability:'csdn.save_draft',target:'csdn:m0_59392335',maxRisk:'medium',mode:'automatic'}]);
  const rA=kernel.trigger('g-a','once',[{key:'write-a',objective:'write A',acceptance:['ok'],capabilities:['csdn.save_draft'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],1);
  const tA=port.listTasks(rA.id)[0];

  // Goal B: temporary composite worker needing BOTH csdn.save_draft + browser.read on m0_59392335
  kernel.createGoal({id:'g-b',kind:'once',title:'B',objective:'B',acceptance:['ok'],constraints:[],authorizationRef:'auth-b',triggerSpec:null});
  installAuth('g-b','auth-b',[
    {id:'rb1',capability:'csdn.save_draft',target:'csdn:m0_59392335',maxRisk:'medium',mode:'automatic'},
    {id:'rb2',capability:'browser.read',target:'https://blog.csdn.net',targetMatch:'origin',maxRisk:'low',mode:'automatic'},
  ]);
  const rB=kernel.trigger('g-b','once',[{key:'write-b',objective:'write B',acceptance:['ok'],capabilities:['csdn.save_draft','browser.read'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],1);
  const tB=port.listTasks(rB.id)[0];

  // Goal C: different account (other_acct)
  kernel.createGoal({id:'g-c',kind:'once',title:'C',objective:'C',acceptance:['ok'],constraints:[],authorizationRef:'auth-c',triggerSpec:null});
  installAuth('g-c','auth-c',[{id:'rc',capability:'csdn.save_draft',target:'csdn:other_acct',maxRisk:'medium',mode:'automatic'}]);
  const rC=kernel.trigger('g-c','once',[{key:'write-c',objective:'write C',acceptance:['ok'],capabilities:['csdn.save_draft'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],1);
  const tC=port.listTasks(rC.id)[0];

  // Goal D: read-only task on browser-read:default
  kernel.createGoal({id:'g-d',kind:'once',title:'D',objective:'D',acceptance:['ok'],constraints:[],authorizationRef:'auth-d',triggerSpec:null});
  installAuth('g-d','auth-d',[{id:'rd',capability:'browser.read',target:'https://blog.csdn.net',targetMatch:'origin',maxRisk:'low',mode:'automatic'}]);
  const rD=kernel.trigger('g-d','once',[{key:'read-d',objective:'read D',acceptance:['ok'],capabilities:['browser.read'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const tD=port.listTasks(rD.id)[0];

  assert.equal(catalog.ensureWorker(rA.id,tA.id),true);
  assert.equal(catalog.ensureWorker(rB.id,tB.id),true);
  assert.equal(catalog.ensureWorker(rC.id,tC.id),true);
  assert.equal(catalog.ensureWorker(rD.id,tD.id),true);

  // Confirm temporary composite worker for Goal B inherited the write resource locks.
  const tempB=port.workers().find(w=>w.registration.lifecycle==='temporary'&&w.registration.runId===rB.id);
  assert.ok(tempB);
  assert.ok(tempB.registration.resourceLocks.includes('csdn-account:m0_59392335'));

  // Claim A (holds csdn-account:m0_59392335).
  const cA=port.claim(tA.id,10,10000,catalog.eligibleWorkers(rA.id,tA.id));
  assert.ok(cA);
  // B targeting same account is BLOCKED even with capacity=3 and a distinct temporary worker!
  assert.equal(port.claim(tB.id,10,10000,catalog.eligibleWorkers(rB.id,tB.id)),null);
  // C targeting a different account and D (read_only) are NOT blocked!
  const cC=port.claim(tC.id,10,10000,catalog.eligibleWorkers(rC.id,tC.id));
  const cD=port.claim(tD.id,10,10000,catalog.eligibleWorkers(rD.id,tD.id));
  assert.ok(cC);
  assert.ok(cD);

  // Observing A alone does NOT release the lock until physical stop is confirmed.
  assert.ok(port.observe(cA.attempt.id,cA.attempt.leaseToken,'draft saved',11));
  assert.equal(port.claim(tB.id,12,10000,catalog.eligibleWorkers(rB.id,tB.id)),null);

  // Once A is physically stopped, B claims immediately.
  assert.ok(port.confirmStopped(cA.attempt.id,'stopped',13));
  const cB=port.claim(tB.id,14,10000,catalog.eligibleWorkers(rB.id,tB.id));
  assert.ok(cB);
  assert.equal(cB.worker.id,tempB.registration.id);
});

test('composite worker selection scopes catalog per Goal for multi-profile browser, multi-account email, CSDN combos and partial-capability blueprints',t=>{
  const {db,port,kernel,skills,auth}=setupKernel(t);
  const journal=new SqliteGoalBrowserResources(db,()=>true);
  const browserReader=new GoalBrowserReader(journal,()=>10);
  const csdnWriter=new GoalCsdnWriter(journal,()=>10,()=>({
    saveDraft:async()=>({articleId:'1',confirmed:true}),
    publish:async()=>({articleId:'1',url:'https://blog.csdn.net/a/article/details/1',confirmed:true}),
    replyComment:async()=>({replyId:'1',confirmed:true}),
  }));
  const dummyConnect=async()=>({endpoint:'http://127.0.0.1:9222',verifiedWs:'ws://127.0.0.1:9222/devtools/browser/test'});
  const browserProfiles=()=>[
    {name:'CSDN · 浏览 [default]',origin:'https://blog.csdn.net',profile:'default',subresourceOrigins:[],connect:dummyConnect},
    {name:'Work Docs [work]',origin:'https://docs.example.com',profile:'work',subresourceOrigins:[],connect:dummyConnect},
  ];
  const csdnWriteProfiles=()=>[
    {account:'m0_59392335',profile:'default',connect:dummyConnect},
    {account:'other_acct',profile:'work',connect:dummyConnect},
  ];
  const emailAccounts=['a','b'].map(id=>({id,email:id+'@example.test',label:id,imapSecure:true,lastVerifiedAt:'2026-01-01',secretKey:'fixture',imapHost:'fixture',imapPort:993}));
  const emailPool=new GoalEmailPool(()=>emailAccounts,()=>'synthetic',{listMessages:async()=>({messages:[],total:0}),readMessage:async()=>({}),pollInbox:async()=>({})});
  const mcpPool=()=>[
    {
      manifest:{id:'a-combo',version:'v1',health:'available',tools:[{name:'combo_x',provides:['cap.x']},{name:'combo_y',provides:['cap.y']}]},
      tools:[
        {name:'combo_x',description:'x',inputSchema:{type:'object'},binding:{id:'a-combo',version:'v1'},acceptsTarget:r=>r.capability==='cap.x'&&r.target==='combo:x',classify:()=>null,call:async()=>null},
        {name:'combo_y',description:'y',inputSchema:{type:'object'},binding:{id:'a-combo',version:'v1'},acceptsTarget:r=>r.capability==='cap.y'&&r.target==='combo:y-blocked',classify:()=>null,call:async()=>null},
      ],
    },
    {
      manifest:{id:'b-other',version:'v1',health:'available',tools:[{name:'other_y',provides:['cap.y']}]},
      tools:[
        {name:'other_y',description:'y2',inputSchema:{type:'object'},binding:{id:'b-other',version:'v1'},acceptsTarget:r=>r.capability==='cap.y'&&r.target==='combo:y-allowed',classify:()=>null,call:async()=>null},
      ],
    },
  ];
  const catalog=createGoalWorkerCatalog(
    {model:()=>({pin:testPin,catalogRevision:1,capacity:4}),browserProfiles,csdnWriteProfiles,emailPool:()=>emailPool.snapshot(),mcpPool},
    {port,kernel,skills,pool:{scan:()=>[]},browserReader,csdnWriter,now:()=>10},
  );
  assert.equal(catalog.refresh(),true);

  const install=(goalId,authId,rules)=>{
    assert.ok(auth.installOwnerAuthorization({id:authId,goalId,goalRevision:1,revision:1,validFrom:0,validUntil:10000,revokedAt:null,rules}));
  };

  // 1. goal.compute + browser.read targeting 2nd profile `work` / `https://docs.example.com`.
  kernel.createGoal({id:'g-work-br',kind:'once',title:'work browser combo',objective:'read work docs',acceptance:['ok'],constraints:[],authorizationRef:'auth-work-br',triggerSpec:null});
  install('g-work-br','auth-work-br',[{id:'r-br',capability:'browser.read',target:'https://docs.example.com',targetMatch:'origin',maxRisk:'low',mode:'automatic'}]);
  const r1=kernel.trigger('g-work-br','once',[{key:'t1',objective:'read and summarize',acceptance:['ok'],capabilities:['goal.compute','browser.read'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const t1=port.listTasks(r1.id)[0];
  assert.equal(catalog.ensureWorker(r1.id,t1.id),true);
  const e1=catalog.eligibleWorkers(r1.id,t1.id);
  assert.equal(e1.length,1);
  const w1=port.workers().find(w=>w.registration.id===e1[0].id).registration;
  assert.equal(w1.lifecycle,'temporary');
  assert.deepEqual(w1.capabilities.bindings.mcp.map(m=>m.id),['browser-profile:work']);
  assert.deepEqual(w1.capabilities.bindings.skills.map(s=>s.id),['goal-compute']);
  assert.deepEqual(w1.resourceLocks??[],[]);
  const c1=port.claim(t1.id,10,10000,e1);
  assert.ok(c1);
  assert.equal(c1.worker.id,w1.id);

  // 2. goal.compute + email.read targeting 2nd mailbox `email:b`.
  kernel.createGoal({id:'g-mail-b',kind:'once',title:'email b combo',objective:'read mailbox b',acceptance:['ok'],constraints:[],authorizationRef:'auth-mail-b',triggerSpec:null});
  install('g-mail-b','auth-mail-b',[{id:'r-mail',capability:'email.read',target:'mailbox:b:INBOX',maxRisk:'medium',mode:'automatic'}]);
  const r2=kernel.trigger('g-mail-b','once',[{key:'t2',objective:'read and summarize inbox b',acceptance:['ok'],capabilities:['goal.compute','email.read'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const t2=port.listTasks(r2.id)[0];
  assert.equal(catalog.ensureWorker(r2.id,t2.id),true);
  const e2=catalog.eligibleWorkers(r2.id,t2.id);
  assert.equal(e2.length,1);
  const w2=port.workers().find(w=>w.registration.id===e2[0].id).registration;
  assert.equal(w2.lifecycle,'temporary');
  assert.deepEqual(w2.capabilities.bindings.mcp.map(m=>m.id),['email:b']);
  assert.deepEqual(w2.capabilities.bindings.skills.map(s=>s.id),['goal-compute']);
  assert.deepEqual(w2.resourceLocks??[],[]);
  const c2=port.claim(t2.id,10,10000,e2);
  assert.ok(c2);
  assert.equal(c2.worker.id,w2.id);

  // 3. browser.read + csdn.save_draft targeting 2nd profile `work` + 2nd CSDN account `other_acct`.
  kernel.createGoal({id:'g-csdn-2',kind:'once',title:'work csdn combo',objective:'draft on other_acct',acceptance:['ok'],constraints:[],authorizationRef:'auth-csdn-2',triggerSpec:null});
  install('g-csdn-2','auth-csdn-2',[
    {id:'r-br2',capability:'browser.read',target:'https://docs.example.com',targetMatch:'origin',maxRisk:'low',mode:'automatic'},
    {id:'r-csdn2',capability:'csdn.save_draft',target:'csdn:other_acct',maxRisk:'medium',mode:'automatic'},
  ]);
  const r3=kernel.trigger('g-csdn-2','once',[{key:'t3',objective:'read docs and save draft',acceptance:['ok'],capabilities:['browser.read','csdn.save_draft'],dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],1);
  const t3=port.listTasks(r3.id)[0];
  assert.equal(catalog.ensureWorker(r3.id,t3.id),true);
  const e3=catalog.eligibleWorkers(r3.id,t3.id);
  assert.equal(e3.length,1);
  const w3=port.workers().find(w=>w.registration.id===e3[0].id).registration;
  assert.equal(w3.lifecycle,'temporary');
  assert.deepEqual(w3.capabilities.bindings.mcp.map(m=>m.id).sort(),['browser-profile:work','csdn-writer:other_acct']);
  assert.deepEqual(w3.resourceLocks,['browser-write:work','csdn-account:other_acct']);
  const c3=port.claim(t3.id,10,10000,e3);
  assert.ok(c3);
  assert.equal(c3.worker.id,w3.id);

  // 4. Multi-capability blueprint partial authorization does not hide the second authorized blueprint.
  kernel.createGoal({id:'g-partial',kind:'once',title:'partial combo',objective:'combine partial caps',acceptance:['ok'],constraints:[],authorizationRef:'auth-partial',triggerSpec:null});
  install('g-partial','auth-partial',[
    {id:'r-x',capability:'cap.x',target:'combo:x',maxRisk:'low',mode:'automatic'},
    {id:'r-y',capability:'cap.y',target:'combo:y-allowed',maxRisk:'low',mode:'automatic'},
  ]);
  const r4=kernel.trigger('g-partial','once',[{key:'t4',objective:'use cap.x and cap.y',acceptance:['ok'],capabilities:['cap.x','cap.y'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const t4=port.listTasks(r4.id)[0];
  assert.equal(catalog.ensureWorker(r4.id,t4.id),true);
  const e4=catalog.eligibleWorkers(r4.id,t4.id);
  assert.equal(e4.length,1);
  const w4=port.workers().find(w=>w.registration.id===e4[0].id).registration;
  assert.deepEqual(w4.capabilities.bindings.mcp.map(m=>m.id).sort(),['a-combo','b-other']);
  assert.ok(port.claim(t4.id,10,10000,e4));
});
