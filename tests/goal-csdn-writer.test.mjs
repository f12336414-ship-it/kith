import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalBrowserResources} from '../dist/adapters/storage/sqlite-goal-browser-resources.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {bindGoalTool} from '../dist/runtime/goal-tool-boundary.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {GoalCsdnWriter,utc8DayStartMs} from '../dist/adapters/browser/goal-csdn-writer.js';

const ACCOUNT='fixture_user';
const VALID_BODY='# 测试标题\n\n这是一篇足够长的真实技术正文，用于验证受控 CSDN 写入适配器的质检规则、幂等性、每日限额和写后回读核验逻辑。';
const VALID_SUMMARY='一篇用于验证受控 CSDN 写入适配器的技术文章摘要，长度远小于 256 字符限制。';

function setupHarness(t,opts={}){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  let clock=opts.now??Date.parse('2026-12-29T04:00:00.000Z'); // 2026-12-29 12:00 CST
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);
  new SqliteGoalResources(db);
  const journal=new SqliteGoalBrowserResources(db,(c,n)=>port.attemptActive(c.attemptId,c.leaseToken,n));
  const calls={draft:0,publish:0,reply:0,verifyArticle:0,verifyReply:0};
  const verifiedArticles=new Map(),verifiedReplies=new Map();
  let nextId=173200001;
  const transport={
    async saveDraft(input){
      calls.draft++;
      if(opts.failDraftWith)throw Error(opts.failDraftWith);
      const id=input.articleId??String(nextId++);
      const body=opts.emptyDraftBody?'':input.markdownContent;
      verifiedArticles.set(id,{title:input.title,body,published:false});
      return {articleId:id,url:'https://editor.csdn.net/md/?articleId='+id};
    },
    async publishArticle(input){
      calls.publish++;
      if(opts.failPublishWith)throw Error(opts.failPublishWith);
      const id=String(nextId++);
      if(!opts.skipPublishReadback)verifiedArticles.set(id,{title:input.title,body:opts.emptyPublishBody?'':input.markdownContent,published:true});
      return {articleId:id,url:'https://blog.csdn.net/'+ACCOUNT+'/article/details/'+id};
    },
    async replyComment(input){calls.reply++;verifiedReplies.set(input.articleId+':'+input.commentId,{snippet:input.content.slice(0,24),replyId:'rep_'+input.commentId});return {articleId:input.articleId,commentId:input.commentId};},
    async verifyArticle(_acct,articleId,expectedTitle,expectPublished,_signal,expectedBody){
      calls.verifyArticle++;
      const rec=verifiedArticles.get(articleId);
      if(!rec||rec.published!==expectPublished||!rec.title.includes(expectedTitle.slice(0,24)))return {confirmed:false};
      const norm=s=>String(s??'').replace(/^\s{0,3}#+\s+.*$/gm,'').replace(/[#*_`>~|[\]\s]/g,'').toLowerCase();
      const actual=norm(rec.body);
      if(actual.length<10)return {confirmed:false};
      if(expectedBody){
        if(typeof expectedBody==='object'){
          if(expectedBody.length>0&&actual.length<Math.max(10,Math.floor(expectedBody.length*0.85)))return {confirmed:false};
          let cursor=0;
          for(const seg of expectedBody.segments??[]){
            const idx=actual.indexOf(seg,cursor);
            if(idx<0)return {confirmed:false};
            cursor=idx;
          }
        }else if(expectedBody.trim()&&!actual.includes(norm(expectedBody).slice(0,32)))return {confirmed:false};
      }
      return {confirmed:true,url:'https://blog.csdn.net/'+ACCOUNT+'/article/details/'+articleId};
    },
    async verifyCommentReply(_acct,articleId,parentCommentId,snippet){calls.verifyReply++;const rec=verifiedReplies.get(articleId+':'+parentCommentId);return rec&&rec.snippet.includes(snippet.slice(0,16))?{confirmed:true,replyId:rec.replyId}:{confirmed:false};},
  };
  const writer=new GoalCsdnWriter(journal,()=>clock,()=>transport);
  const profile={account:ACCOUNT,profile:'',defaultColumn:'测试专栏',dailyLimits:opts.dailyLimits??{publish:3,draft:10,reply:20},connect:async()=>({endpoint:'http://127.0.0.1:9222',verifiedWs:'ws://127.0.0.1:9222/devtools/browser/fixture'})};
  const tools=writer.tools(profile);
  const binding=tools[0].binding;
  const manifest={...binding,health:'available',tools:tools.map((tool,i)=>({name:tool.name,provides:[['csdn.save_draft','csdn.publish','csdn.reply_comment'][i]]}))};
  const goalId='g-csdn-auto',caps=['csdn.save_draft','csdn.publish','csdn.reply_comment'];
  kernel.createGoal({id:goalId,kind:'recurring',title:'CSDN 自主运营',objective:'自主写入测试',acceptance:['proof'],constraints:[],authorizationRef:'root-csdn',triggerSpec:[{id:'manual',kind:'manual',overlap:'queue'}]});
  kernel.registerWorker({id:'w-csdn',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:false,bindings:{skills:[],mcp:[binding]}},{skills:[],mcp:[manifest]},clock);
  const rules=caps.map((cap,i)=>({id:'r-'+i,capability:cap,target:'csdn:'+ACCOUNT,targetMatch:'exact',maxRisk:'high',mode:opts.modes?.[cap]??'notify'}));
  if(opts.extraRules)rules.push(...opts.extraRules);
  assert.equal(authority.installOwnerAuthorization({id:'root-csdn',revision:1,goalId,goalRevision:1,validFrom:clock-1000,validUntil:clock+10*86_400_000,revokedAt:null,rules}),true);
  function runTool(key){
    const run=kernel.trigger(goalId,key,[{key:'t1',objective:'write',acceptance:['ok'],capabilities:caps,dependsOn:[],effectRisk:'possible_write',maxAttempts:2}],clock);
    const task=port.listTasks(run.id)[0];
    assert.equal(authority.restrictToTask({id:'grant-'+key,rootId:'root-csdn',rootRevision:1,goalId,goalRevision:1,runId:run.id,taskId:task.id,ruleIds:rules.map(r=>r.id),maxRisk:'high',validUntil:clock+86_400_000,revokedAt:null},clock),true);
    const claim=port.claim(task.id,clock,60_000);
    if(!claim)return {run,task,attempt:null,invoke:null};
    const attempt=claim.attempt;
    const invoke=(toolName,args)=>{
      const tool=tools.find(x=>x.name===toolName);
      assert.ok(tool);
      const bound=bindGoalTool(tool,attempt,'grant-'+key,{
        authorize:r=>authority.authorize(r),active:r=>port.operationActive(r),settle:(id,a,p,n)=>port.settleEffect(id,a,p,n),
        read:()=>null,pending:()=>{},sanitize:x=>x,now:()=>clock,
      });
      return bound.invoke(args,AbortSignal.timeout(5000));
    };
    const finish=()=>{
      port.observe(attempt.id,attempt.leaseToken,'done',clock+1);
      port.confirmStopped(attempt.id,'stopped',clock+2);
      port.acceptTask(task.id,attempt.id,'verified',clock+3);
      port.acceptRun(run.id,'accepted',clock+4);
    };
    return {run,task,attempt,invoke,finish};
  }
  return {db,port,journal,tools,calls,verifiedArticles,runTool,setClock:v=>{clock=v;},getClock:()=>clock};
}

test('CSDN writer QA hard gates reject incomplete or malformed payloads and expose no delete/account tools',t=>{
  const h=setupHarness(t);
  assert.deepEqual(h.tools.map(x=>x.name).sort(),['csdn_publish','csdn_reply_comment','csdn_save_draft']);
  const pub=h.tools.find(x=>x.name==='csdn_publish'),draft=h.tools.find(x=>x.name==='csdn_save_draft');
  assert.equal(pub.classify({articleKey:'k1',title:'【无标题】测试',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']}),null);
  assert.equal(pub.classify({articleKey:'k1',title:'正常标题',markdownContent:VALID_BODY+' [配图位]',summary:VALID_SUMMARY,tags:['ai']}),null);
  assert.equal(pub.classify({articleKey:'k1',title:'正常标题',markdownContent:VALID_BODY+' [TODO]',summary:VALID_SUMMARY,tags:['ai']}),null);
  assert.equal(pub.classify({articleKey:'k1',title:'正常标题',markdownContent:VALID_BODY,summary:'x'.repeat(257),tags:['ai']}),null);
  assert.equal(pub.classify({articleKey:'k1',title:'正常标题',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['a','b','c','d','e','f']}),null);
  assert.equal(pub.classify({articleKey:'k1',title:'正常标题',markdownContent:VALID_BODY,tags:['ai']}),null,'publish requires summary');
  assert.equal(pub.classify({articleKey:'bad key!',title:'正常标题',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']}),null);
  assert.equal(draft.classify({articleKey:'k1',title:'正常标题',markdownContent:VALID_BODY,tags:['ai'],articleId:'abc'}),null);
  assert.ok(draft.classify({articleKey:'k1',title:'正常标题',markdownContent:VALID_BODY,tags:['ai'],articleId:'173151941'}));
});

test('Option B autonomous notify mode executes draft, publish, and reply with read-back proof and notice events',async t=>{
  const h=setupHarness(t);
  const {run,invoke}=h.runTool('auto-run-1');
  const d=await invoke('csdn_save_draft',{articleKey:'s2e06',title:'Kith 第二季 06 草稿',markdownContent:VALID_BODY,tags:['人工智能','架构']});
  assert.equal(d.status,'confirmed');assert.match(d.receipt,/^csdn_draft:\d+$/);
  const p=await invoke('csdn_publish',{articleKey:'s2e06',title:'Kith 第二季 06 正式版',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['人工智能','架构','node.js']});
  assert.equal(p.status,'confirmed');assert.match(p.receipt,/^csdn_published:\d+$/);
  const r=await invoke('csdn_reply_comment',{articleId:'173151941',commentId:'99001',content:'感谢反馈，下一期会补充完整代码。'});
  assert.equal(r.status,'confirmed');assert.equal(r.receipt,'csdn_reply:rep_99001');
  assert.deepEqual({d:h.calls.draft,p:h.calls.publish,r:h.calls.reply},{d:1,p:1,r:1});
  const notices=h.db.prepare("SELECT count(*) n FROM goal_events WHERE run_id=? AND type='authority.notice'").get(run.id);
  assert.equal(Number(notices.n),3);
});

test('cross-run idempotency blocks duplicate publish of same articleKey and duplicate reply of same comment',async t=>{
  const h=setupHarness(t);
  const r1=h.runTool('idem-1');
  assert.equal((await r1.invoke('csdn_publish',{articleKey:'s2e07',title:'重复发布测试 A',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']})).status,'confirmed');
  assert.equal((await r1.invoke('csdn_reply_comment',{articleId:'173151941',commentId:'12345',content:'首次回复内容'})).status,'confirmed');
  r1.finish();

  const r2=h.runTool('idem-2');
  const dupPub=await r2.invoke('csdn_publish',{articleKey:'s2e07',title:'重复发布测试 A',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']});
  assert.equal(dupPub.status,'uncertain');
  const dupRep=await r2.invoke('csdn_reply_comment',{articleId:'173151941',commentId:'12345',content:'重复回复内容'});
  assert.equal(dupRep.status,'uncertain');
  assert.equal(h.calls.publish,1);assert.equal(h.calls.reply,1);

  const okOther=await r2.invoke('csdn_publish',{articleKey:'s2e08',title:'不同文章允许发布',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']});
  assert.equal(okOther.status,'confirmed');assert.equal(h.calls.publish,2);
});

test('UTC+8 daily hard cap blocks 3rd publish on same day and resets after Beijing midnight',async t=>{
  // 2026-12-29 23:30:00 CST = 2026-12-29T15:30:00.000Z
  const beforeMidnight=Date.parse('2026-12-29T15:30:00.000Z');
  assert.equal(utc8DayStartMs(beforeMidnight),Date.parse('2026-12-28T16:00:00.000Z'));
  const h=setupHarness(t,{now:beforeMidnight,dailyLimits:{publish:2,draft:10,reply:20}});
  const r=h.runTool('cap-1');
  assert.equal((await r.invoke('csdn_publish',{articleKey:'day1-a',title:'当日第一篇技术文章',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']})).status,'confirmed');
  assert.equal((await r.invoke('csdn_publish',{articleKey:'day1-b',title:'当日第二篇技术文章',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']})).status,'confirmed');
  const third=await r.invoke('csdn_publish',{articleKey:'day1-c',title:'当日第三篇应被拦截',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']});
  assert.equal(third.status,'uncertain');
  assert.equal(h.calls.publish,2);
  r.finish();

  // Advance 40 minutes -> 2026-12-30 00:10:00 CST
  h.setClock(beforeMidnight+40*60_000);
  const rNext=h.runTool('cap-2');
  const nextDay=await rNext.invoke('csdn_publish',{articleKey:'day2-a',title:'次日允许发布的技术文章',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']});
  assert.equal(nextDay.status,'confirmed');
  assert.equal(h.calls.publish,3);
});

test('reconcileEffect settles unknown publish to confirmed after external read-back without re-publishing',async t=>{
  const h=setupHarness(t,{skipPublishReadback:true});
  const r=h.runTool('rec-1');
  const res=await r.invoke('csdn_publish',{articleKey:'s2e09',title:'崩溃恢复对账测试文章',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']});
  assert.equal(res.status,'unknown');
  const rec=h.journal.findCsdnWrite('csdn:publish:s2e09');
  assert.ok(rec?.actionId);assert.ok(rec?.externalId);assert.equal(rec.state,'unknown');
  // Now external platform finishes publishing before reconcile runs.
  h.verifiedArticles.set(rec.externalId,{title:'崩溃恢复对账测试文章',body:VALID_BODY,published:true});
  const pub=h.tools.find(x=>x.name==='csdn_publish');
  const op=pub.classify({articleKey:'s2e09',title:'崩溃恢复对账测试文章',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']}).operation;
  assert.equal(pub.matchesEffect(op),true);
  const proof=await pub.reconcileEffect(op,rec.actionId,AbortSignal.timeout(5000),()=>true);
  assert.equal(proof.state,'confirmed');
  assert.equal(proof.evidenceRef,'csdn_published:'+rec.externalId);
  assert.equal(h.journal.findCsdnWrite('csdn:publish:s2e09').state,'confirmed');
  assert.equal(h.calls.publish,1,'reconcile must never re-publish');
});

test('duplicate csdn_save_draft is blocked across runs when already reserved, unknown, or confirmed',async t=>{
  const h=setupHarness(t);
  const draftArgs={articleKey:'dup-draft-1',title:'重复草稿幂等测试',markdownContent:VALID_BODY,tags:['ai','architecture']};
  const r1=h.runTool('dup-draft-run-1');
  const first=await r1.invoke('csdn_save_draft',draftArgs);
  assert.equal(first.status,'confirmed');
  r1.finish();

  const r2=h.runTool('dup-draft-run-2');
  const second=await r2.invoke('csdn_save_draft',draftArgs);
  assert.equal(second.status,'uncertain');
  assert.equal(h.calls.draft,1,'duplicate draft must not call remote saveDraft again');
  r2.finish();

  // Also block when prior state is unknown or reserved.
  const draftArgs2={articleKey:'dup-draft-2',title:'未知状态草稿拦截',markdownContent:VALID_BODY,tags:['ai']};
  const key2=h.tools.find(x=>x.name==='csdn_save_draft').classify(draftArgs2).logicalActionKey;
  h.journal.recordCsdnWrite({logicalKey:key2,capability:'csdn.save_draft',account:ACCOUNT,state:'reserved',externalId:null,at:h.getClock()});
  const r3=h.runTool('dup-draft-run-3');
  const blockedReserved=await r3.invoke('csdn_save_draft',draftArgs2);
  assert.equal(blockedReserved.status,'uncertain');
  assert.equal(h.calls.draft,1);

  h.journal.recordCsdnWrite({logicalKey:key2,capability:'csdn.save_draft',account:ACCOUNT,state:'unknown',externalId:'173299999',at:h.getClock()});
  r3.finish();
  const r4=h.runTool('dup-draft-run-4');
  const blockedUnknown=await r4.invoke('csdn_save_draft',draftArgs2);
  assert.equal(blockedUnknown.status,'uncertain');
  assert.equal(h.calls.draft,1);
});

test('daily cap=2 strictly blocks 3rd write even across UPSERT overwrites on logical_key and keeps prior-day reconcile isolated',async t=>{
  const day1=Date.parse('2026-12-29T04:00:00.000Z');
  const h=setupHarness(t,{now:day1,dailyLimits:{draft:2,publish:2,reply:2}});
  const r=h.runTool('draft-cap-1');

  // Attempt 1: save reserved -> failed_safe -> reserved again (same logical_key overwrites goal_csdn_writes, NOT attempts).
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'reserved',externalId:null,at:day1});
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'failed_safe',externalId:null,at:day1+1000});
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'reserved',externalId:null,at:day1+2000});
  assert.equal(h.journal.countCsdnWritesSince('csdn.save_draft',ACCOUNT,utc8DayStartMs(day1)),2);

  // Even though goal_csdn_writes has only 1 row, 3rd remote draft attempt must be blocked.
  const writeRowCount=Number(h.db.prepare('SELECT count(*) n FROM goal_csdn_writes').get().n);
  assert.equal(writeRowCount,1);
  const third=await r.invoke('csdn_save_draft',{articleKey:'draft-3',title:'当日第三篇草稿应被拦截',markdownContent:VALID_BODY,tags:['ai']});
  assert.equal(third.status,'uncertain');
  assert.equal(h.calls.draft,0);

  // Next day: reconciling day1 write updates goal_csdn_writes.at to day2, but must NOT consume day2 cap.
  r.finish();
  const day2=day1+86_400_000;
  h.setClock(day2);
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'confirmed',externalId:'173200111',at:day2});
  assert.equal(h.journal.countCsdnWritesSince('csdn.save_draft',ACCOUNT,utc8DayStartMs(day2)),0);

  const rNext=h.runTool('draft-cap-2');
  const d1=await rNext.invoke('csdn_save_draft',{articleKey:'day2-d1',title:'次日第一篇草稿允许保存',markdownContent:VALID_BODY,tags:['ai']});
  const d2=await rNext.invoke('csdn_save_draft',{articleKey:'day2-d2',title:'次日第二篇草稿允许保存',markdownContent:VALID_BODY,tags:['ai']});
  const d3=await rNext.invoke('csdn_save_draft',{articleKey:'day2-d3',title:'次日第三篇草稿应被拦截',markdownContent:VALID_BODY,tags:['ai']});
  assert.equal(d1.status,'confirmed');
  assert.equal(d2.status,'confirmed');
  assert.equal(d3.status,'uncertain');
  assert.equal(h.calls.draft,2);
});

test('0-length saved body and HTTP 503 save failure never settle as confirmed',async t=>{
  const hEmptyDraft=setupHarness(t,{emptyDraftBody:true});
  const rd=hEmptyDraft.runTool('empty-draft');
  const d=await rd.invoke('csdn_save_draft',{articleKey:'empty-d1',title:'空正文草稿不可确认',markdownContent:VALID_BODY,tags:['ai']});
  assert.equal(d.status,'unknown');

  const hEmptyPub=setupHarness(t,{emptyPublishBody:true});
  const rp=hEmptyPub.runTool('empty-pub');
  const p=await rp.invoke('csdn_publish',{articleKey:'empty-p1',title:'空正文发布不可确认',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']});
  assert.equal(p.status,'unknown');

  const h503=setupHarness(t,{failDraftWith:'CSDN save failed: HTTP 503'});
  const r503=h503.runTool('http-503');
  const failed=await r503.invoke('csdn_save_draft',{articleKey:'err-503',title:'503 失败不可确认',markdownContent:VALID_BODY,tags:['ai']});
  assert.equal(failed.status,'uncertain');
});

test('explicit deny rule blocks csdn.publish at claim time and at tool boundary',async t=>{
  // Only a deny rule -> blocked before worker claim.
  const h1=setupHarness(t,{modes:{'csdn.publish':'deny'}});
  assert.equal(h1.runTool('deny-claim').attempt,null);
  assert.equal(h1.calls.publish,0);
  // Coexisting notify + deny rules -> blocked with explicit_deny at tool boundary.
  const h2=setupHarness(t,{extraRules:[{id:'r-deny-pub',capability:'csdn.publish',target:'csdn:'+ACCOUNT,targetMatch:'exact',maxRisk:'high',mode:'deny'}]});
  const {invoke}=h2.runTool('deny-tool');
  const res=await invoke('csdn_publish',{articleKey:'s2e10',title:'被明确禁止的发布',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']});
  assert.equal(res.status,'denied');
  assert.equal(res.reason,'explicit_deny');
  assert.equal(h2.calls.publish,0);
});
