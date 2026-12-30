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
import {buildCsdnBodyProof,CsdnPreSubmitError} from '../dist/adapters/browser/goal-csdn-cdp-transport.js';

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
  let failDraftWith=opts.failDraftWith??null;
  let failPublishWith=opts.failPublishWith??null;
  let failReplyWith=opts.failReplyWith??null;
  const throwIf=(err)=>{if(err)throw err instanceof Error?err:Error(String(err));};
  const transport={
    async saveDraft(input){
      calls.draft++;
      throwIf(failDraftWith);
      const id=input.articleId??String(nextId++);
      const body=opts.emptyDraftBody?'':input.markdownContent;
      verifiedArticles.set(id,{title:input.title,body,published:false});
      return {articleId:id,url:'https://editor.csdn.net/md/?articleId='+id};
    },
    async publishArticle(input){
      calls.publish++;
      throwIf(failPublishWith);
      const id=String(nextId++);
      if(!opts.skipPublishReadback)verifiedArticles.set(id,{title:input.title,body:opts.emptyPublishBody?'':input.markdownContent,published:true});
      return {articleId:id,url:'https://blog.csdn.net/'+ACCOUNT+'/article/details/'+id};
    },
    async replyComment(input){
      calls.reply++;
      throwIf(failReplyWith);
      verifiedReplies.set(input.articleId+':'+input.commentId,{snippet:input.content.slice(0,24),replyId:'rep_'+input.commentId});
      return {articleId:input.articleId,commentId:input.commentId};
    },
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
  return {db,port,journal,tools,calls,verifiedArticles,runTool,setClock:v=>{clock=v;},getClock:()=>clock,setFailDraft:v=>{failDraftWith=v;},setFailPublish:v=>{failPublishWith=v;},setFailReply:v=>{failReplyWith=v;}};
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

  // Attempt 1: reserved -> failed_safe frees daily cap; subsequent reserved -> unknown -> reserved counts as 2 active attempts.
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'reserved',externalId:null,actionId:'a-fs',at:day1});
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'failed_safe',externalId:null,actionId:'a-fs',at:day1+500});
  assert.equal(h.journal.countCsdnWritesSince('csdn.save_draft',ACCOUNT,utc8DayStartMs(day1)),0);
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'reserved',externalId:null,actionId:'a-1',at:day1+1000});
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'unknown',externalId:null,actionId:'a-1',at:day1+1500});
  h.journal.recordCsdnWrite({logicalKey:'csdn:draft:reuse:000000000001',capability:'csdn.save_draft',account:ACCOUNT,state:'reserved',externalId:null,actionId:'a-2',at:day1+2000});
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

test('P1-3a dense multi-anchor body proof rejects 1500+ char middle-section edit while head/25%/75%/tail stay identical',async t=>{
  // Construct 36 distinct ~46-char sections (~1656 normalized chars total) so 0%/25%/50%/75%/100% are distinct.
  const sections=Array.from({length:36},(_,i)=>`第${String(i+1).padStart(2,'0')}节系统边界校验内容${String.fromCharCode(65+(i%26)).repeat(4)}关于架构一致性幂等性与状态机收敛的独立描述文本${String(i*73+19).padStart(4,'0')}完毕。`);
  const originalBody='# 深度技术长文\n\n'+sections.join('\n\n');
  const editedSections=[...sections];
  // Alter only the middle (~50%) section while keeping head, 25%, 75%, and tail untouched and total length identical.
  editedSections[17]=sections[17].replace(/独立描述文本\d{4}/,'篡改中间段落9999');
  editedSections[18]=sections[18].replace(/独立描述文本\d{4}/,'篡改中间段落8888');
  const editedBody='# 深度技术长文\n\n'+editedSections.join('\n\n');

  const proof=buildCsdnBodyProof(originalBody);
  assert.ok(proof.length>=1500,`expected >=1500 chars, got ${proof.length}`);
  assert.ok(proof.segments.length>=7&&proof.segments.length<=12,`expected 7..12 segments, got ${proof.segments.length}`);
  assert.equal(new Set(proof.segments).size,proof.segments.length,'segments must be unique');
  const normalizedOrig=sections.join('').replace(/\s+/g,'').toLowerCase();
  const normalizedEdit=editedSections.join('').replace(/\s+/g,'').toLowerCase();
  const midStart=Math.floor((normalizedOrig.length-32)/2);
  assert.ok(proof.segments.includes(normalizedOrig.slice(0,32)),'head anchor required');
  assert.ok(proof.segments.includes(normalizedOrig.slice(midStart,midStart+32)),'50% midpoint anchor required');
  assert.ok(proof.segments.includes(normalizedOrig.slice(normalizedOrig.length-32)),'tail anchor required');
  // Confirm head, 25%, 75%, and tail regions remain identical in editedBody.
  const q1=Math.floor(normalizedOrig.length*0.25),q3=Math.floor(normalizedOrig.length*0.75)-16;
  assert.equal(normalizedEdit.slice(0,32),normalizedOrig.slice(0,32));
  assert.equal(normalizedEdit.slice(q1,q1+32),normalizedOrig.slice(q1,q1+32));
  assert.equal(normalizedEdit.slice(q3,q3+32),normalizedOrig.slice(q3,q3+32));
  assert.equal(normalizedEdit.slice(-32),normalizedOrig.slice(-32));

  const h=setupHarness(t);
  const pub=h.tools.find(x=>x.name==='csdn_publish');
  const r=h.runTool('mid-edit-run');
  const pubArgs={articleKey:'mid-edit-1',title:'深度技术长文',markdownContent:originalBody,summary:VALID_SUMMARY,tags:['架构']};
  const callRes=await pub.call(pubArgs,AbortSignal.timeout(5000),()=>true,{attemptId:r.attempt.id,taskId:r.task.id,leaseToken:r.attempt.leaseToken,actionId:'act-mid-edit'});
  // Replace stored body with middle-tampered version before verifyEffect and reconcileEffect.
  h.verifiedArticles.set(callRes.articleId,{title:pubArgs.title,body:editedBody,published:true});
  assert.equal((await pub.verifyEffect(pubArgs,callRes,AbortSignal.timeout(5000))).state,'unknown');
  assert.equal((await pub.reconcileEffect(pub.classify(pubArgs).operation,'act-mid-edit',AbortSignal.timeout(5000),()=>true)).state,'unknown');
  // Restoring original intact body passes verification.
  h.verifiedArticles.set(callRes.articleId,{title:pubArgs.title,body:originalBody,published:true});
  assert.equal((await pub.verifyEffect(pubArgs,callRes,AbortSignal.timeout(5000))).state,'confirmed');
  assert.equal((await pub.reconcileEffect(pub.classify(pubArgs).operation,'act-mid-edit',AbortSignal.timeout(5000),()=>true)).state,'confirmed');
});

test('P1-3b CsdnPreSubmitError records failed_safe, does not burn daily cap, allows retry, and settles reconcileEffect without browser read-back',async t=>{
  const h=setupHarness(t,{dailyLimits:{publish:1,draft:1,reply:1}});
  const pubArgs={articleKey:'pre-sub-pub',title:'提交前失败重试测试',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']};
  const draftArgs={articleKey:'pre-sub-draft',title:'草稿提交前失败重试',markdownContent:VALID_BODY,tags:['ai']};
  const replyArgs={articleId:'173200099',commentId:'88001',content:'回复提交前失败测试内容'};

  h.setFailPublish(new CsdnPreSubmitError('CSDN final publish button not found'));
  h.setFailDraft(new CsdnPreSubmitError('CSDN title input not found'));
  h.setFailReply(new CsdnPreSubmitError('CSDN comment reply controls not found'));

  const r1=h.runTool('pre-submit-1');
  assert.equal((await r1.invoke('csdn_publish',pubArgs)).status,'uncertain');
  assert.equal((await r1.invoke('csdn_save_draft',draftArgs)).status,'uncertain');
  assert.equal((await r1.invoke('csdn_reply_comment',replyArgs)).status,'uncertain');

  const pubKey=h.tools.find(x=>x.name==='csdn_publish').classify(pubArgs).logicalActionKey;
  const draftKey=h.tools.find(x=>x.name==='csdn_save_draft').classify(draftArgs).logicalActionKey;
  const replyKey=h.tools.find(x=>x.name==='csdn_reply_comment').classify(replyArgs).logicalActionKey;
  const pubRec=h.journal.findCsdnWrite(pubKey);
  const draftRec=h.journal.findCsdnWrite(draftKey);
  const replyRec=h.journal.findCsdnWrite(replyKey);
  assert.equal(pubRec?.state,'failed_safe');
  assert.equal(draftRec?.state,'failed_safe');
  assert.equal(replyRec?.state,'failed_safe');

  // Daily cap must NOT be burned by failed_safe pre-submit attempts.
  const dayStart=utc8DayStartMs(h.getClock());
  assert.equal(h.journal.countCsdnWritesSince('csdn.publish',ACCOUNT,dayStart),0);
  assert.equal(h.journal.countCsdnWritesSince('csdn.save_draft',ACCOUNT,dayStart),0);
  assert.equal(h.journal.countCsdnWritesSince('csdn.reply_comment',ACCOUNT,dayStart),0);

  // reconcileEffect must settle directly to failed_safe with zero read-back calls.
  const beforeVerify={a:h.calls.verifyArticle,r:h.calls.verifyReply};
  const pubTool=h.tools.find(x=>x.name==='csdn_publish');
  const draftTool=h.tools.find(x=>x.name==='csdn_save_draft');
  const replyTool=h.tools.find(x=>x.name==='csdn_reply_comment');
  assert.deepEqual(await pubTool.reconcileEffect(pubTool.classify(pubArgs).operation,pubRec.actionId,AbortSignal.timeout(5000),()=>true),{state:'failed_safe',evidenceRef:'csdn_pre_submit_failed_safe'});
  assert.deepEqual(await draftTool.reconcileEffect(draftTool.classify(draftArgs).operation,draftRec.actionId,AbortSignal.timeout(5000),()=>true),{state:'failed_safe',evidenceRef:'csdn_pre_submit_failed_safe'});
  assert.deepEqual(await replyTool.reconcileEffect(replyTool.classify(replyArgs).operation,replyRec.actionId,AbortSignal.timeout(5000),()=>true),{state:'failed_safe',evidenceRef:'csdn_pre_submit_failed_safe'});
  assert.deepEqual({a:h.calls.verifyArticle,r:h.calls.verifyReply},beforeVerify,'reconcileEffect must skip browser read-back for failed_safe');
  r1.finish();

  // Retrying the exact same articleKey / comment after fixing the pre-submit condition succeeds within cap=1.
  h.setFailPublish(null);
  h.setFailDraft(null);
  h.setFailReply(null);
  const r2=h.runTool('pre-submit-2');
  assert.equal((await r2.invoke('csdn_publish',pubArgs)).status,'confirmed');
  assert.equal((await r2.invoke('csdn_save_draft',draftArgs)).status,'confirmed');
  assert.equal((await r2.invoke('csdn_reply_comment',replyArgs)).status,'confirmed');
  assert.equal(h.journal.countCsdnWritesSince('csdn.publish',ACCOUNT,dayStart),1);
  assert.equal(h.journal.countCsdnWritesSince('csdn.save_draft',ACCOUNT,dayStart),1);
  assert.equal(h.journal.countCsdnWritesSince('csdn.reply_comment',ACCOUNT,dayStart),1);
});

test('P1-3b post-submit HTTP 503 stays uncertain/unknown and consumes daily cap, and legacy attempts table migrates cleanly',async t=>{
  // Post-submit HTTP 503 (non-CsdnPreSubmitError) consumes cap and blocks retry.
  const h=setupHarness(t,{dailyLimits:{publish:1,draft:1,reply:1},failPublishWith:'CSDN publish failed: HTTP 503'});
  const pubArgs={articleKey:'post-503-pub',title:'提交后 503 保持不确定',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['ai']};
  const r1=h.runTool('post-503-1');
  const first=await r1.invoke('csdn_publish',pubArgs);
  assert.equal(first.status,'uncertain');
  const pubTool=h.tools.find(x=>x.name==='csdn_publish');
  const pubKey=pubTool.classify(pubArgs).logicalActionKey;
  const rec=h.journal.findCsdnWrite(pubKey);
  assert.notEqual(rec?.state,'failed_safe');
  assert.equal(h.journal.countCsdnWritesSince('csdn.publish',ACCOUNT,utc8DayStartMs(h.getClock())),1);
  const reconciled=await pubTool.reconcileEffect(pubTool.classify(pubArgs).operation,rec.actionId,AbortSignal.timeout(5000),()=>true);
  assert.equal(reconciled.state,'unknown');
  r1.finish();

  h.setFailPublish(null);
  const r2=h.runTool('post-503-2');
  const retry=await r2.invoke('csdn_publish',pubArgs);
  assert.equal(retry.status,'uncertain');
  assert.equal(h.calls.publish,1,'post-submit 503 must block blind retry of same articleKey');

  // Legacy migration: existing goal_csdn_write_attempts without status column upgrades cleanly to DEFAULT 'active'.
  const legacyDb=new DatabaseSync(':memory:');
  t.after(()=>legacyDb.close());
  legacyDb.exec(`CREATE TABLE goal_csdn_writes(logical_key TEXT PRIMARY KEY,capability TEXT NOT NULL,account TEXT NOT NULL,state TEXT NOT NULL,external_id TEXT,action_id TEXT,meta TEXT,at INTEGER NOT NULL);
    CREATE TABLE goal_csdn_write_attempts(id INTEGER PRIMARY KEY AUTOINCREMENT,logical_key TEXT NOT NULL,capability TEXT NOT NULL,account TEXT NOT NULL,action_id TEXT,at INTEGER NOT NULL);
    INSERT INTO goal_csdn_write_attempts(logical_key,capability,account,action_id,at) VALUES('legacy:k1','csdn.publish','${ACCOUNT}','leg-1',1000);`);
  const migrated=new SqliteGoalBrowserResources(legacyDb,()=>true);
  assert.equal(migrated.countCsdnWritesSince('csdn.publish',ACCOUNT,0),1);
  migrated.recordCsdnWrite({logicalKey:'legacy:k1',capability:'csdn.publish',account:ACCOUNT,state:'failed_safe',externalId:null,actionId:'leg-1',at:2000});
  assert.equal(migrated.countCsdnWritesSince('csdn.publish',ACCOUNT,0),0);
});

test('P1-3b failed_safe never downgrades confirmed/unknown writes or wipes prior attempts on the same logical_key',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const journal=new SqliteGoalBrowserResources(db,()=>true);

  // Repro 1: actionId null/undefined branch with prior unknown + externalId must not wipe prior attempts.
  journal.recordCsdnWrite({logicalKey:'k1',capability:'csdn.publish',account:'a1',state:'reserved',externalId:null,actionId:null,meta:null,at:100});
  journal.recordCsdnWrite({logicalKey:'k1',capability:'csdn.publish',account:'a1',state:'unknown',externalId:'art1',actionId:null,meta:null,at:110});
  journal.recordCsdnWrite({logicalKey:'k1',capability:'csdn.publish',account:'a1',state:'reserved',externalId:null,actionId:null,meta:null,at:120});
  journal.recordCsdnWrite({logicalKey:'k1',capability:'csdn.publish',account:'a1',state:'failed_safe',externalId:null,actionId:null,meta:null,at:130});
  assert.equal(journal.findCsdnWrite('k1')?.state,'unknown');
  assert.equal(journal.findCsdnWrite('k1')?.externalId,'art1');
  assert.ok(journal.countCsdnWritesSince('csdn.publish','a1',0)>=1);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM goal_csdn_write_attempts WHERE logical_key='k1' AND status='failed_safe'").get().n),0);

  // Repro 2 (A): same actionId already unknown with externalId must not transition to failed_safe or drop count.
  journal.recordCsdnWrite({logicalKey:'k2',capability:'csdn.publish',account:'a1',state:'reserved',externalId:null,actionId:'act1',meta:null,at:200});
  journal.recordCsdnWrite({logicalKey:'k2',capability:'csdn.publish',account:'a1',state:'unknown',externalId:'art3',actionId:'act1',meta:null,at:210});
  journal.recordCsdnWrite({logicalKey:'k2',capability:'csdn.publish',account:'a1',state:'failed_safe',externalId:null,actionId:'act1',meta:null,at:220});
  assert.equal(journal.findCsdnWrite('k2')?.state,'unknown');
  assert.equal(journal.findCsdnWrite('k2')?.externalId,'art3');
  assert.equal(Number(db.prepare("SELECT count(*) n FROM goal_csdn_write_attempts WHERE logical_key='k2' AND status='active'").get().n),1);

  // Repro 3 (B): confirmed (act1, art2) followed by reserved (act2) -> failed_safe (act2) must not downgrade confirmed.
  journal.recordCsdnWrite({logicalKey:'k3',capability:'csdn.publish',account:'a1',state:'reserved',externalId:null,actionId:'act1',meta:null,at:300});
  journal.recordCsdnWrite({logicalKey:'k3',capability:'csdn.publish',account:'a1',state:'confirmed',externalId:'art2',actionId:'act1',meta:null,at:310});
  journal.recordCsdnWrite({logicalKey:'k3',capability:'csdn.publish',account:'a1',state:'reserved',externalId:null,actionId:'act2',meta:null,at:320});
  journal.recordCsdnWrite({logicalKey:'k3',capability:'csdn.publish',account:'a1',state:'failed_safe',externalId:null,actionId:'act2',meta:null,at:330});
  assert.equal(journal.findCsdnWrite('k3')?.state,'confirmed');
  assert.equal(journal.findCsdnWrite('k3')?.externalId,'art2');
  assert.equal(journal.findCsdnWrite('k3')?.actionId,'act1');
  assert.equal(Number(db.prepare("SELECT count(*) n FROM goal_csdn_write_attempts WHERE logical_key='k3' AND action_id='act1' AND status='active'").get().n),1);

  // Repro 4: when actionId is null on a pure reserved row (no externalId), failed_safe marks only the single latest active row.
  journal.recordCsdnWrite({logicalKey:'k4',capability:'csdn.publish',account:'a1',state:'reserved',externalId:null,actionId:null,meta:null,at:400});
  journal.recordCsdnWrite({logicalKey:'k4',capability:'csdn.publish',account:'a1',state:'reserved',externalId:null,actionId:null,meta:null,at:410});
  journal.recordCsdnWrite({logicalKey:'k4',capability:'csdn.publish',account:'a1',state:'failed_safe',externalId:null,actionId:null,meta:null,at:420});
  assert.equal(Number(db.prepare("SELECT count(*) n FROM goal_csdn_write_attempts WHERE logical_key='k4' AND status='active'").get().n),1);
  assert.equal(Number(db.prepare("SELECT count(*) n FROM goal_csdn_write_attempts WHERE logical_key='k4' AND status='failed_safe'").get().n),1);
});

test('CSDN publish reconciles missing externalId via findPublishedArticle and accepts optional articleId',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const clock=Date.parse('2026-12-30T06:00:00.000Z');
  const journal=new SqliteGoalBrowserResources(db,()=>true);
  let capturedArticleId=null,foundCount=0;
  const transport={
    async saveDraft(){throw Error('unused');},
    async publishArticle(input){
      capturedArticleId=input.articleId??null;
      throw Error('CSDN articleId not observed after submit');
    },
    async replyComment(){throw Error('unused');},
    async verifyArticle(){return {confirmed:false};},
    async findPublishedArticle(_acct,title,_sig,bodyProof){
      foundCount++;
      assert.match(title,/可对账发布/);
      assert.ok(bodyProof&&typeof bodyProof==='object');
      return {confirmed:true,articleId:'173299999',url:'https://blog.csdn.net/'+ACCOUNT+'/article/details/173299999'};
    },
    async verifyCommentReply(){return {confirmed:false};},
  };
  const writer=new GoalCsdnWriter(journal,()=>clock,()=>transport);
  const pubTool=writer.tools({account:ACCOUNT,profile:'',connect:async()=>({endpoint:'http://127.0.0.1:9222',verifiedWs:'ws://127.0.0.1:9222/devtools/browser/x'})}).find(x=>x.name==='csdn_publish');
  const args={articleKey:'reconcile-pub-1',title:'可对账发布标题',markdownContent:VALID_BODY,summary:VALID_SUMMARY,tags:['Kith'],articleId:'173294254'};
  const classified=pubTool.classify(args);
  assert.ok(classified);
  await assert.rejects(()=>pubTool.call(args,new AbortController().signal,()=>true,{attemptId:'a1',leaseToken:'l1',actionId:'act-pub-1'}),/CSDN articleId not observed/);
  assert.equal(capturedArticleId,'173294254');

  // Simulate post-submit record with externalId=null (as when submit timed out without draft articleId)
  journal.recordCsdnWrite({logicalKey:'csdn:publish:reconcile-pub-null',capability:'csdn.publish',account:ACCOUNT,state:'reserved',externalId:null,actionId:'act-pub-null',meta:JSON.stringify({title:'可对账发布标题',bodyProof:buildCsdnBodyProof(VALID_BODY)}),at:clock});
  const proof=await pubTool.reconcileEffect(classified.operation,'act-pub-null',new AbortController().signal,()=>true);
  assert.equal(foundCount,1);
  assert.deepEqual(proof,{state:'confirmed',evidenceRef:'csdn_published:173299999'});
  const saved=journal.findCsdnWrite('csdn:publish:reconcile-pub-null');
  assert.equal(saved?.state,'confirmed');
  assert.equal(saved?.externalId,'173299999');
});

test('CSDN publish can publish a Kith-confirmed draft by articleId without re-uploading markdownContent and rejects unconfirmed draft IDs',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const clock=Date.parse('2026-12-30T07:00:00.000Z');
  const journal=new SqliteGoalBrowserResources(db,()=>true);
  let publishInput=null,verifiedBodyProof=null;
  const transport={
    async saveDraft(){return {articleId:'173295178',url:'https://blog.csdn.net/'+ACCOUNT+'/article/details/173295178'};},
    async publishArticle(input){publishInput=input;return {articleId:input.articleId??'173295178',url:'https://blog.csdn.net/'+ACCOUNT+'/article/details/'+(input.articleId??'173295178')};},
    async replyComment(){throw Error('unused');},
    async verifyArticle(_acct,_id,_title,expectPublished,_sig,expectedBody){
      if(expectPublished)verifiedBodyProof=expectedBody;
      return {confirmed:true};
    },
    async verifyCommentReply(){return {confirmed:false};},
  };
  const writer=new GoalCsdnWriter(journal,()=>clock,()=>transport);
  const tools=writer.tools({account:ACCOUNT,profile:'',connect:async()=>({endpoint:'http://127.0.0.1:9222',verifiedWs:'ws://127.0.0.1:9222/devtools/browser/x'})});
  const draftTool=tools.find(x=>x.name==='csdn_save_draft');
  const pubTool=tools.find(x=>x.name==='csdn_publish');

  // Unconfirmed draft ID without markdownContent must fail safe and never burn daily cap.
  const badArgs={articleKey:'pub-unconfirmed',title:'未确认草稿标题',summary:VALID_SUMMARY,tags:['Kith'],articleId:'999999999'};
  assert.ok(pubTool.classify(badArgs));
  await assert.rejects(()=>pubTool.call(badArgs,new AbortController().signal,()=>true,{attemptId:'a1',leaseToken:'l1',actionId:'act-bad'}),/confirmed draft articleId/);
  assert.equal(journal.countCsdnWritesSince('csdn.publish',ACCOUNT,0),0);

  // Confirmed Kith draft can be published by articleId alone and carries over multi-anchor bodyProof.
  const draftArgs={articleKey:'draft-for-pub',title:'已确认草稿标题',markdownContent:VALID_BODY,tags:['Kith']};
  const draftRes=await draftTool.call(draftArgs,new AbortController().signal,()=>true,{attemptId:'a2',leaseToken:'l2',actionId:'act-draft'});
  const draftProof=await draftTool.verifyEffect(draftArgs,draftRes,new AbortController().signal);
  assert.equal(draftProof.state,'confirmed');

  const okArgs={articleKey:'pub-confirmed-draft',title:'已确认草稿标题',summary:VALID_SUMMARY,tags:['Kith'],articleId:'173295178'};
  const pubRes=await pubTool.call(okArgs,new AbortController().signal,()=>true,{attemptId:'a3',leaseToken:'l3',actionId:'act-pub'});
  assert.equal(publishInput.markdownContent,undefined);
  assert.equal(publishInput.articleId,'173295178');
  const pubProof=await pubTool.verifyEffect(okArgs,pubRes,new AbortController().signal);
  assert.deepEqual(pubProof,{state:'confirmed',evidenceRef:'csdn_published:173295178'});
  assert.ok(verifiedBodyProof&&typeof verifiedBodyProof==='object'&&verifiedBodyProof.segments.length>=1);
});
