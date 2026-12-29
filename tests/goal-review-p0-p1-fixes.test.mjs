import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createCsdnCdpTransport,buildCsdnBodyProof} from '../dist/adapters/browser/goal-csdn-cdp-transport.js';
import {GoalCsdnWriter} from '../dist/adapters/browser/goal-csdn-writer.js';
import {SqliteGoalBrowserResources} from '../dist/adapters/storage/sqlite-goal-browser-resources.js';
import {SqliteGoalMemory} from '../dist/adapters/storage/sqlite-goal-memory.js';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalProviderHealth} from '../dist/adapters/storage/sqlite-goal-provider-health.js';
import {createGoalControlPlaneReader} from '../dist/adapters/storage/sqlite-goal-control-plane-read.js';
import {GoalMemoryBridge} from '../dist/runtime/goal-memory-bridge.js';
import {GoalMemoryOwner} from '../dist/runtime/goal-memory-owner.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalMainChat} from '../dist/runtime/goal-main-chat.js';
import {QqBotChannel} from '../dist/adapters/channels/qqbot-channel.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {parseOwnerGoalSchedule,ownerGoalTriggers} from '../dist/domain/goals/goal-intake-schedule.js';

function startMockPublishServer(t,storedHtmlByArticleId){
  const server=http.createServer((req,res)=>{
    const u=new URL(req.url,'http://127.0.0.1');
    if(u.pathname==='/community/home-api/v1/get-business-list'){
      const list=Object.entries(storedHtmlByArticleId).map(([articleId,v])=>({
        articleId,title:v.title,url:`http://127.0.0.1:${server.address().port}/acct/article/details/${articleId}`,
      }));
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({code:200,data:{list}}));
      return;
    }
    const m=/^\/acct\/article\/details\/(\d+)$/.exec(u.pathname);
    if(m&&storedHtmlByArticleId[m[1]]){
      const item=storedHtmlByArticleId[m[1]];
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(`<html><body><h1>${item.title}</h1><div id="content_views">${item.body}</div></body></html>`);
      return;
    }
    const cmt=/^\/phoenix\/web\/v1\/comment\/list\/(\d+)$/.exec(u.pathname);
    if(cmt&&storedHtmlByArticleId[cmt[1]]?.comments){
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({code:200,data:{list:storedHtmlByArticleId[cmt[1]].comments}}));
      return;
    }
    res.writeHead(404).end('not found');
  });
  return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>{
    t.after(()=>{server.closeAllConnections();server.close();});
    resolve(`http://127.0.0.1:${server.address().port}`);
  }));
}

test('P0-1 CSDN verifyEffect and reconcileEffect reject tail edits and truncation, accept complete matching body',async t=>{
  const head='这是开头段落用于测试完整正文核验机制是否可靠，前三十个字符完全相同。';
  const bodyA=`# 对比方案\n\n${head}\n\n中间技术细节说明与实测指标记录保持一致，用于模拟修订场景。\n\n最终结论：采用方案甲，保留旧版部署流程并观察一周稳定性。`;
  const bodyB=`# 对比方案\n\n${head}\n\n中间技术细节说明与实测指标记录保持一致，用于模拟修订场景。\n\n最终结论：采用方案乙，切换新版调度策略并启用灰度监控。`;
  const longBody='# 长文发布\n\n'+Array.from({length:20},(_,i)=>`第${i+1}段详细阐述系统边界与可靠性验证方法，确保正文完整落库。`).join('\n\n');
  const truncated=longBody.replace(/^# 长文发布\s+/,'').slice(0,85);

  const stored={
    '10001':{title:'对比方案',body:bodyA.replace(/^# 对比方案\s+/,'')},
    '10002':{title:'长文发布',body:truncated},
    '10003':{title:'对比方案',body:bodyB.replace(/^# 对比方案\s+/,'')},
    '10004':{
      title:'评论测试',
      body:bodyB,
      comments:[{info:{commentId:'99001'},sub:[{commentId:'r1',userName:'acct',content:'前半段完全一致但是后半段完全不同的测试内容说明'}]}],
    },
  };
  const origin=await startMockPublishServer(t,stored);
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const journal=new SqliteGoalBrowserResources(db,()=>true);
  const realTransport=createCsdnCdpTransport({account:'acct',profile:'default',connect:async()=>{throw Error('unused');}},journal,()=>10,{editorOrigin:origin,blogOrigin:origin});
  const writer=new GoalCsdnWriter(journal,()=>10,()=>({
    ...realTransport,
    publishArticle:async input=>({articleId:input.articleKey==='k-tail'?'10001':input.articleKey==='k-trunc'?'10002':'10003',url:origin}),
    saveDraft:async input=>({articleId:'10001',url:origin}),
    replyComment:async input=>({articleId:input.articleId,commentId:input.commentId}),
  }));
  const tools=writer.tools({account:'acct',profile:'default',connect:async()=>{throw Error('unused');}});
  const pub=tools.find(x=>x.name==='csdn_publish');
  const reply=tools.find(x=>x.name==='csdn_reply_comment');
  const sig=AbortSignal.timeout(5000);

  // Tail mismatch (方案甲 stored vs 方案乙 submitted) fails both verifyEffect and reconcileEffect.
  const argsTail={articleKey:'k-tail',title:'对比方案',markdownContent:bodyB,summary:'s',tags:['test']};
  const callTail=await pub.call(argsTail,sig,()=>true,{attemptId:'a1',taskId:'t1',leaseToken:'l1',actionId:'act-tail'});
  assert.equal((await pub.verifyEffect(argsTail,callTail,sig)).state,'unknown');
  assert.equal((await pub.reconcileEffect(pub.classify(argsTail).operation,'act-tail',sig,()=>true)).state,'unknown');

  // Truncated body (524+ chars submitted, 85 chars stored) fails both verifyEffect and reconcileEffect.
  const argsTrunc={articleKey:'k-trunc',title:'长文发布',markdownContent:longBody,summary:'s',tags:['test']};
  const callTrunc=await pub.call(argsTrunc,sig,()=>true,{attemptId:'a2',taskId:'t2',leaseToken:'l2',actionId:'act-trunc'});
  assert.equal((await pub.verifyEffect(argsTrunc,callTrunc,sig)).state,'unknown');
  assert.equal((await pub.reconcileEffect(pub.classify(argsTrunc).operation,'act-trunc',sig,()=>true)).state,'unknown');

  // Complete matching body succeeds.
  const argsOk={articleKey:'k-ok',title:'对比方案',markdownContent:bodyB,summary:'s',tags:['test']};
  const callOk=await pub.call(argsOk,sig,()=>true,{attemptId:'a3',taskId:'t3',leaseToken:'l3',actionId:'act-ok'});
  assert.equal((await pub.verifyEffect(argsOk,callOk,sig)).state,'confirmed');
  assert.equal((await pub.reconcileEffect(pub.classify(argsOk).operation,'act-ok',sig,()=>true)).state,'confirmed');

  // Comment reply checks full normalized content, not only first 24 chars.
  const replyArgs={articleId:'10004',commentId:'99001',content:'前半段完全一致但是后半段完全不同的测试内容说明_额外尾部校验'};
  const callReply=await reply.call(replyArgs,sig,()=>true,{attemptId:'a4',taskId:'t4',leaseToken:'l4',actionId:'act-rep'});
  assert.equal((await reply.verifyEffect(replyArgs,callReply,sig)).state,'unknown');
  assert.equal((await reply.reconcileEffect(reply.classify(replyArgs).operation,'act-rep',sig,()=>true)).state,'unknown');

  const proof=buildCsdnBodyProof(longBody);
  assert.ok(proof.segments.length>=3);
  assert.match(proof.sha256,/^[a-f0-9]{64}$/);
});

test('P0-2 cross-client external event deletion pulled during idle sync and checked on rebind prevents resurrection',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const chat=new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  for(let i=1;i<=6;i++)chat.submit('r'+i,'消息内容-'+i,1000+i);

  let activeGen='gen-1';
  const db1Events=new Map();
  const db1Changes=[];
  let db1Seq=0;
  const db2Events=new Map();
  const db2Tombstoned=new Set();

  const makeClient=()=>({
    health:async()=>({ok:true,datasetId:'ds',epoch:1,generationId:activeGen,committedSeq:db1Seq}),
    syncEvents:async req=>{
      const target=activeGen==='gen-1'?db1Events:db2Events;
      const results=req.events.map(ev=>{
        if(activeGen==='gen-2'&&db2Tombstoned.has(ev.sourceEventId))return {sourceEventId:ev.sourceEventId,status:'tombstoned'};
        const eid='ev-'+ev.sourceEventId;
        target.set(ev.sourceEventId,{eventId:eid,body:ev.body});
        if(activeGen==='gen-1'){
          db1Seq++;
          db1Changes.push({ownerId:'o',seq:db1Seq,targetKind:'event',targetId:eid,revision:null,operation:'event_created',tombstoneKeyHash:null,recordedAt:ev.occurredAt});
        }
        return {sourceEventId:ev.sourceEventId,status:'inserted',eventId:eid,seq:db1Seq};
      });
      return {ok:true,datasetId:'ds',epoch:1,generationId:activeGen,committedSeq:db1Seq,results};
    },
    listChanges:async(afterSeq)=>{
      if(activeGen==='gen-1'){
        return {datasetId:'ds',epoch:1,generationId:'gen-1',committedSeq:db1Seq,changes:db1Changes.filter(c=>c.seq>afterSeq)};
      }
      return {datasetId:'ds',epoch:1,generationId:'gen-2',committedSeq:0,changes:[]};
    },
    checkEvents:async req=>({
      datasetId:'ds',epoch:1,generationId:activeGen,committedSeq:0,
      present:[],missing:req.sourceEventIds.filter(id=>!db2Tombstoned.has(id)),
      tombstoned:req.sourceEventIds.filter(id=>db2Tombstoned.has(id)),
    }),
  });

  const client=makeClient();
  const conn={identity:'ep',sourceId:'kith',client,signal:AbortSignal.timeout(5000)};
  const cfg=()=>conn;
  const bridge=new GoalMemoryBridge(store,cfg,()=>2000);
  const owner=new GoalMemoryOwner(store,cfg,()=>2000);

  // Sync all 6 messages to DB #1.
  await bridge.sync();
  assert.equal(db1Events.size,6);

  // Simulate another client (Codex/AGY/API) deleting event #2 directly on DB #1.
  const deletedRemoteId='ev-goal-chat:'+chat.history(10).find(m=>m.text==='消息内容-2').id;
  db1Seq++;
  db1Changes.push({ownerId:'o',seq:db1Seq,targetKind:'event',targetId:deletedRemoteId,revision:null,operation:'event_deleted',tombstoneKeyHash:null,recordedAt:new Date(2500).toISOString()});

  // With ZERO pending local messages, bridge.sync() still pulls the remote deletion tombstone.
  assert.equal(store.pending(3000).length,0);
  await bridge.sync();
  assert.equal(store.health().counts.forgotten,1);

  // Switch to blank DB #2 and explicitly rebind with generationId='gen-2'.
  // DB #2 also reports event #3 as externally tombstoned via checkEvents.
  const msg3Sid='goal-chat:'+chat.history(10).find(m=>m.text==='消息内容-3').id;
  db2Tombstoned.add(msg3Sid);
  activeGen='gen-2';
  const rebound=await owner.rebind('gen-2');
  assert.equal(rebound.state,'confirmed');
  await bridge.sync();

  // Only 4/6 survive: #2 pulled from DB #1 change feed, #3 caught by DB #2 checkEvents.
  assert.equal(db2Events.size,4);
  assert.equal(store.health().counts.forgotten,2);
  assert.equal(store.health().counts.blocked??0,0);
});

test('memory recall balances structured preferences, latest user utterances and task receipts',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  new SqliteGoalChat(db);
  const store=new SqliteGoalMemory(db);
  let items=[];
  const conn={
    identity:'ep',sourceId:'kith',signal:AbortSignal.timeout(5000),
    client:{
      health:async()=>({ok:true,datasetId:'ds',epoch:1,generationId:'g1',committedSeq:10}),
      recall:async()=>({items,activeConstraints:[],recentUnextractedEvents:[],suppressedStaleMemoryIds:[],committedSeq:10,indexedThrough:10,extractedThrough:10,indexLagSeq:0,tailScanned:true,engineStatus:'ok',degraded:false}),
    },
  };
  const cfg=()=>conn;
  const bridge=new GoalMemoryBridge(store,cfg,()=>5000);
  const task=(id,minsAgo)=>({targetKind:'event',id,kind:'goal.run.accepted',text:'历史任务回执 '+id,basis:'event_record',historicalOnly:false,sourceEventIds:[],artifactIds:[],occurredAt:new Date(100000-minsAgo*60000).toISOString(),source:'primary'});

  // Case 1: 5 older tasks + 1 newer plain user utterance ("我希望以纯文本格式交付").
  items=[
    {targetKind:'event',id:'u1',kind:'chat.user',text:'我希望以纯文本格式交付',basis:'event_record',historicalOnly:false,sourceEventIds:[],artifactIds:[],occurredAt:new Date(100000).toISOString(),source:'primary'},
    task('t1',10),task('t2',20),task('t3',30),task('t4',40),task('t5',50),
  ];
  const r1=await bridge.recall('纯文本',AbortSignal.timeout(2000));
  assert.equal(r1.length,4);
  assert.equal(r1[0].id,'u1');

  // Case 2: 1 older task + 6 newer same-topic chat messages -> task delivery still keeps a reserved slot.
  items=[
    ...Array.from({length:6},(_,i)=>({targetKind:'event',id:'c'+i,kind:'chat.user',text:'闲聊 '+i,basis:'event_record',historicalOnly:false,sourceEventIds:[],artifactIds:[],occurredAt:new Date(200000-i*1000).toISOString(),source:'primary'})),
    task('important-task',60),
  ];
  const r2=await bridge.recall('任务',AbortSignal.timeout(2000));
  assert.equal(r2.length,4);
  assert.ok(r2.some(x=>x.id==='important-task'));

  // Case 3: structured preference ranks #1 ahead of tasks and chats.
  items=[
    task('t1',1),
    {targetKind:'event',id:'u2',kind:'chat.user',text:'随便聊聊',basis:'event_record',historicalOnly:false,sourceEventIds:[],artifactIds:[],occurredAt:new Date(300000).toISOString(),source:'primary'},
    {targetKind:'memory',id:'m1',kind:'preference',text:'交付偏好：纯文本',basis:'user_explicit',historicalOnly:false,sourceEventIds:[],artifactIds:[],occurredAt:new Date(100000).toISOString(),source:'primary'},
  ];
  const r3=await bridge.recall('偏好',AbortSignal.timeout(2000));
  assert.equal(r3[0].id,'m1');
});

test('schedule parsing handles standalone times, post-negation, and blocks unsupported/invalid schedules with clarification',async t=>{
  assert.equal(parseOwnerGoalSchedule('每天晚上8点整理日报',1000,'UTC').triggers[1].scheduleLocalTime,'20:00');
  assert.equal(parseOwnerGoalSchedule('每天8点半整理日报',1000,'UTC').triggers[1].scheduleLocalTime,'08:30');
  assert.equal(parseOwnerGoalSchedule('每天晚上八点半整理日报',1000,'UTC').triggers[1].scheduleLocalTime,'20:30');
  assert.equal(parseOwnerGoalSchedule('每天整理周报，时间定在20:00',1000,'UTC').triggers[1].scheduleLocalTime,'20:00');

  const negated=parseOwnerGoalSchedule('帮我整理一次今天的周报，每天跑就算了',1000,'UTC');
  assert.equal(negated.clarificationReason,undefined);
  assert.deepEqual(negated.triggers.map(x=>x.kind),['manual']);

  assert.equal(parseOwnerGoalSchedule('每周一早上8点整理周报',1000,'UTC').clarificationReason,'unsupported_cadence');
  assert.equal(parseOwnerGoalSchedule('每天25:70整理周报',1000,'UTC').clarificationReason,'invalid_time');
  assert.equal(parseOwnerGoalSchedule('每天晚上整理周报',1000,'UTC').clarificationReason,'ambiguous_time_of_day');
  assert.deepEqual(ownerGoalTriggers('每天25:70整理周报',1000,'UTC').map(x=>x.kind),['manual']);

  // GoalMainChat returns a clarification reply and creates ZERO goals for unsupported or invalid schedule.
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask);
  const kernel=new GoalKernel(port);
  const chatStore=new SqliteGoalChat(db);
  const main=new GoalMainChat({
    chat:chatStore,port,createGoal:g=>kernel.createGoal(g),
    knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>1000,
    model:()=>({
      pin:{connectionId:'m',version:1,name:'m',model:'m',source:'worker'},
      prompt:async()=>({text:JSON.stringify({kind:'goal',title:'周报',goalKind:'recurring',acceptance:['done'],capabilities:['goal.compute']}),stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:1,outputTokens:1,durationMs:1}),
      stop:async()=>({confirmed:true,evidence:'ok'}),
    }),
  });
  t.after(()=>main.dispose());
  const r1=await main.ask('sched-1','每周一早上8点整理周报',3000);
  const r2=await main.ask('sched-2','每天25:70整理周报',3000);
  assert.match(r1.reply,/不支持每周/);
  assert.match(r2.reply,/时间无效/);
  assert.equal(port.listGoals().length,0);
  assert.equal(port.listOccurrences(10).length,0);
});

test('once-goal resume re-enqueues initial occurrence when missing without duplicating existing occurrences',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask);
  const kernel=new GoalKernel(port);
  kernel.createGoal({id:'once-recover',kind:'once',title:'once',objective:'once',acceptance:['ok'],constraints:[],authorizationRef:null,triggerSpec:null});
  assert.equal(port.listOccurrences(10).length,0);
  assert.ok(port.pauseGoal('once-recover',true,1,100));
  assert.ok(port.pauseGoal('once-recover',false,1,200));
  const occs=port.listOccurrences(10);
  assert.equal(occs.length,1);
  assert.equal(occs[0].key,'initial');
  assert.equal(occs[0].state,'queued');
  assert.ok(port.pauseGoal('once-recover',true,1,300));
  assert.ok(port.pauseGoal('once-recover',false,1,400));
  assert.equal(port.listOccurrences(10).length,1);
});

test('QQ channel passes deterministic requestId so cross-restart redelivery creates only one Goal',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask);
  const kernel=new GoalKernel(port);
  const chatStore=new SqliteGoalChat(db);
  const createMain=()=>new GoalMainChat({
    chat:chatStore,port,createGoal:g=>kernel.createGoal(g),
    knownCapabilities:()=>['goal.compute'],sanitize:x=>x,now:()=>1000,
    model:()=>({
      pin:{connectionId:'m',version:1,name:'m',model:'m',source:'worker'},
      prompt:async()=>({text:JSON.stringify({kind:'goal',title:'QQ 任务',goalKind:'once',acceptance:['ok'],capabilities:['goal.compute']}),stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:1,outputTokens:1,durationMs:1}),
      stop:async()=>({confirmed:true,evidence:'ok'}),
    }),
  });
  const settings={get:()=>({im:{qqBot:{enabled:true,appId:'102001234',appSecretName:'QQ',allowedOpenIds:['user-1'],mode:'webhook',groupAllowlist:[]}}})};
  const secrets={get:()=> 'secret'};
  const makeChannel=main=>new QqBotChannel({
    settings,secrets,sendMessage:(text,requestId)=>main.ask(requestId??'qq-'+crypto.randomUUID(),text,3000),
    stopActive:async()=>({stopped:false}),
    fetchImpl:async()=>new Response(JSON.stringify({access_token:'tok',expires_in:7200}),{status:200,headers:{'content-type':'application/json'}}),
  });
  const event={id:'evt-fixed-1',t:'C2C_MESSAGE_CREATE',d:{id:'msg-fixed-1',content:'帮我写一份计划',author:{user_openid:'user-1'},timestamp:new Date().toISOString()}};

  const m1=createMain();
  const c1=makeChannel(m1);
  await c1.handleDispatch(event.t,event.d,event.id);
  await new Promise(r=>setTimeout(r,300));
  await m1.dispose();
  assert.equal(port.listGoals().length,1);

  // Recreate fresh GoalMainChat & QqBotChannel against the same persisted DB (simulating restart).
  const m2=createMain();
  const c2=makeChannel(m2);
  await c2.handleDispatch(event.t,event.d,event.id);
  await new Promise(r=>setTimeout(r,300));
  await m2.dispose();
  assert.equal(port.listGoals().length,1);
});

test('scoped nativeExecutionVerified ignores unrelated provider cooldowns and honors matching connection cooldown',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE goal_aux_acp_resources(id TEXT PRIMARY KEY,slot_id TEXT,image_id TEXT,auth_volume_json TEXT,start_admitted INTEGER,execution_stopped INTEGER,cleaned INTEGER,prompt_succeeded INTEGER);`);
  const imageId='a'.repeat(64);
  const volProfile='vol-1';
  db.prepare('INSERT INTO goal_aux_acp_resources VALUES(?,?,?,?,1,1,1,1)').run('row-1','slot-1',imageId,JSON.stringify({profile:volProfile}));
  const health=new SqliteGoalProviderHealth(db);
  const reader=createGoalControlPlaneReader(db,'/tmp');
  const now=Date.now();
  // Unrelated API connection cooldown must NOT mark AGY unverified.
  health.block({pin:{connectionId:'other-api',version:1,name:'other',model:'gpt',source:'worker'},executionKind:'api'},'provider_unavailable',now);
  assert.equal(reader.nativeExecutionVerified(imageId,volProfile,'croa'),true);
  // Matching AGY connection cooldown MUST mark it unverified.
  health.block({pin:{connectionId:'croa',version:1,name:'croa',model:'gemini',source:'worker'},executionKind:'native-acp',executionImageId:imageId},'native_login_unavailable',now);
  assert.equal(reader.nativeExecutionVerified(imageId,volProfile,'croa'),false);
});
