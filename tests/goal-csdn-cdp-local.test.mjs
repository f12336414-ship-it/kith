import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {resolveLocalBrowserBinary} from '../dist/adapters/browser/browser-launch-config.js';
import {createCsdnCdpTransport} from '../dist/adapters/browser/goal-csdn-cdp-transport.js';
import {GoalCsdnWriter} from '../dist/adapters/browser/goal-csdn-writer.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalBrowserResources} from '../dist/adapters/storage/sqlite-goal-browser-resources.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {bindGoalTool} from '../dist/runtime/goal-tool-boundary.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const CHROME_BIN=process.env.KITH_GOAL_BROWSER_BIN||resolveLocalBrowserBinary();
const ACCOUNT='local_fixture_user';
const MARKDOWN='# 本地实测标题\n\n这是一段通过真实 Google Chrome CDP DOM.setFileInputFiles 上传的 Markdown 正文内容，用于验证保存草稿、发布弹窗填标签摘要专栏和读回响应体。';
const SUMMARY='用于本地真实 Chrome CDP 端到端测试的技术文章摘要。';

const escapeHtml=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

function startMockCsdnServer(t){
  let nextId=173299901;
  const saved=[],published=[],replies=[];
  const articles=new Map();
  const state={nextSaveStatus:200,forceEmptyStoredBody:false};
  const server=http.createServer(async(req,res)=>{
    const u=new URL(req.url,'http://127.0.0.1');
    if(req.method==='POST'&&u.pathname==='/blog-console-api/v3/mdeditor/saveArticle'){
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(state.nextSaveStatus!==200){
        const st=state.nextSaveStatus;state.nextSaveStatus=200;
        res.writeHead(st,{'content-type':'application/json'}).end(JSON.stringify({code:st,message:'mock failure'}));
        return;
      }
      const id=body.articleId&&articles.has(body.articleId)?body.articleId:String(nextId++);
      const storedBody=state.forceEmptyStoredBody?'':body.markdownContent;
      const rec={articleId:id,status:body.status,title:body.title,markdownContent:storedBody,rawSubmittedBody:body.markdownContent,tags:body.tags??[],summary:body.summary??'',column:body.column??'',url:`http://127.0.0.1:${server.address().port}/${ACCOUNT}/article/details/${id}`};
      articles.set(id,rec);
      if(body.status===2)saved.push(rec);else published.push(rec);
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({code:200,data:{id}}));
      return;
    }
    if(req.method==='GET'&&u.pathname==='/community/home-api/v1/get-business-list'){
      const list=published.map(a=>({articleId:a.articleId,title:a.title,url:a.url}));
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({code:200,data:{list}}));
      return;
    }
    if(req.method==='POST'&&u.pathname==='/phoenix/web/v1/comment/submit'){
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const rep={commentId:'rep_'+Date.now(),parentCommentId:String(body.commentId),articleId:String(body.articleId),userName:ACCOUNT,content:String(body.content)};
      replies.push(rep);
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({code:200,data:rep}));
      return;
    }
    const cmtList=/^\/phoenix\/web\/v1\/comment\/list\/(\d+)$/.exec(u.pathname);
    if(req.method==='GET'&&cmtList){
      const sub=replies.filter(r=>r.articleId===cmtList[1]).map(r=>({commentId:r.commentId,userName:r.userName,content:r.content}));
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({code:200,data:{list:[{info:{commentId:'99001',userName:'reader_a',content:'写得好'},sub}]}}));
      return;
    }
    if(req.method==='GET'&&u.pathname==='/md/'){
      const existingId=u.searchParams.get('articleId')??'';
      const existing=articles.get(existingId);
      const initTitle=JSON.stringify(existing?.title??'');
      const initBody=existing?.markdownContent??'';
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(`<!doctype html><html><body>
        <input id="import-markdown-file-input" type="file" accept=".md">
        <input class="article-bar__title" placeholder="请输入文章标题" value="">
        <div class="editor__inner" contenteditable="true">${escapeHtml(initBody)}</div>
        <button id="btn-save">保存草稿</button>
        <button id="btn-open-pub">发布文章</button>
        <div id="modal" style="display:none">
          <button class="tag__btn-tag" id="btn-add-tag">添加文章标签</button>
          <div id="tag-box" style="display:none"><input class="el-input__inner" placeholder="请输入文字搜索，Enter键入可添加自定义标签"></div>
          <textarea class="el-textarea__inner" placeholder="本内容会在各展现列表中展示"></textarea>
          <label class="tag__option-label"><input type="checkbox" value="测试专栏"><span class="spanIsAgree">测试专栏</span></label>
          <div class="modal__button-bar publish-article-modal__footer"><button id="btn-submit-pub" class="button btn-b-red" data-csdn-modal-submit>发布文章</button></div>
        </div>
        <script>
          let mdContent=${JSON.stringify(initBody)};const tags=[];
          const initialArticleId=${JSON.stringify(existingId)};
          document.querySelector('.article-bar__title').value=${initTitle};
          document.querySelector('#import-markdown-file-input').addEventListener('change',e=>{
            const f=e.target.files[0];if(!f)return;
            const r=new FileReader();r.onload=()=>{
              mdContent=String(r.result||'');
              document.querySelector('.editor__inner').textContent=mdContent;
              document.querySelector('.article-bar__title').value=f.name.replace(/\.md$/i,'');
            };r.readAsText(f);
          });
          document.querySelector('#btn-add-tag').addEventListener('click',()=>{document.querySelector('#tag-box').style.display='block';});
          document.querySelector('input[placeholder*="Enter键入"]').addEventListener('keydown',e=>{
            if(e.key==='Enter'){const v=e.target.value.trim();if(v){tags.push(v);e.target.value='';}}
          });
          document.querySelector('#btn-save').addEventListener('click',async()=>{
            const title=document.querySelector('.article-bar__title').value;
            await fetch('/blog-console-api/v3/mdeditor/saveArticle',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({articleId:initialArticleId||undefined,status:2,title,markdownContent:mdContent})});
          });
          document.querySelector('#btn-open-pub').addEventListener('click',()=>{document.querySelector('#modal').style.display='block';});
          document.querySelector('#btn-submit-pub').addEventListener('click',async()=>{
            const title=document.querySelector('.article-bar__title').value;
            const summary=document.querySelector('textarea.el-textarea__inner').value;
            const checked=document.querySelector('input[type=checkbox]:checked');
            const column=checked?checked.value:'';
            await fetch('/blog-console-api/v3/mdeditor/saveArticle',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({articleId:initialArticleId||undefined,status:0,title,markdownContent:mdContent,tags,summary,column})});
          });
        </script>
      </body></html>`);
      return;
    }
    const detail=/^\/[^/]+\/article\/details\/(\d+)$/.exec(u.pathname);
    if(req.method==='GET'&&detail){
      const art=articles.get(detail[1]);
      res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end(`<!doctype html><html><body>
        <h1>${escapeHtml(art?.title??'文章')}</h1>
        <div id="content_views" class="markdown_views">${escapeHtml(art?.markdownContent??'')}</div>
        <div id="comment_99001" data-commentid="99001"><button class="reply-btn">回复</button></div>
        <textarea class="comment-content"></textarea>
        <button class="btn-comment">提交</button>
        <script>
          let activeComment='99001';
          document.querySelector('#comment_99001 .reply-btn').addEventListener('click',()=>{activeComment='99001';});
          document.querySelector('.btn-comment').addEventListener('click',async()=>{
            const content=document.querySelector('.comment-content').value;
            await fetch('/phoenix/web/v1/comment/submit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({articleId:'${detail[1]}',commentId:activeComment,content})});
          });
        </script>
      </body></html>`);
      return;
    }
    res.writeHead(404).end('not found');
  });
  return new Promise(resolve=>{
    server.listen(0,'127.0.0.1',()=>{
      t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
      resolve({base:`http://127.0.0.1:${server.address().port}`,saved,published,replies,articles,state});
    });
  });
}

test('real local Google Chrome CDP executes CSDN saveDraft, publish (with tags/summary/column + body articleId), idempotency, and replyComment end-to-end',{skip:!CHROME_BIN,timeout:45000},async t=>{
  const mock=await startMockCsdnServer(t);
  const dir=mkdtempSync(join(tmpdir(),'kith-csdn-local-cdp-'));
  const listener=net.createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));
  const cdpPort=listener.address().port;await new Promise(r=>listener.close(r));
  const chrome=spawn(CHROME_BIN,['--headless=new','--no-sandbox','--use-mock-keychain','--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port='+cdpPort,'--user-data-dir='+dir,'about:blank'],{stdio:'ignore'});
  const endpoint='http://127.0.0.1:'+cdpPort;
  const db=new DatabaseSync(':memory:');
  t.after(async()=>{
    chrome.kill('SIGTERM');await Promise.race([new Promise(r=>chrome.once('exit',r)),sleep(2000)]);
    if(chrome.exitCode===null)chrome.kill('SIGKILL');
    db.close();rmSync(dir,{recursive:true,force:true});
  });
  let ready=false;
  for(let i=0;i<150;i++){try{if((await fetch(endpoint+'/json/version',{signal:AbortSignal.timeout(300)})).ok){ready=true;break;}}catch{}await sleep(100);}
  assert.equal(ready,true,'local Chrome CDP unavailable');
  const verifiedWs=(await fetch(endpoint+'/json/version').then(r=>r.json())).webSocketDebuggerUrl;
  const countPages=async()=>((await fetch(endpoint+'/json/list').then(r=>r.json())).filter(x=>x.type==='page')).length;
  const baseTabs=await countPages();

  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);
  new SqliteGoalResources(db);
  const journal=new SqliteGoalBrowserResources(db,(c,n)=>port.attemptActive(c.attemptId,c.leaseToken,n));
  const profile={account:ACCOUNT,profile:'',defaultColumn:'测试专栏',dailyLimits:{publish:3,draft:10,reply:20},connect:async()=>({endpoint,verifiedWs})};
  const writer=new GoalCsdnWriter(journal,Date.now,p=>createCsdnCdpTransport(p,journal,Date.now,{editorOrigin:mock.base,blogOrigin:mock.base,apiPathHint:'saveArticle'}));
  const tools=writer.tools(profile),binding=tools[0].binding;
  const caps=['csdn.save_draft','csdn.publish','csdn.reply_comment'];
  const manifest={...binding,health:'available',tools:tools.map((tool,i)=>({name:tool.name,provides:[caps[i]]}))};
  const now=Date.now(),goalId='g-local-csdn';
  kernel.createGoal({id:goalId,kind:'recurring',title:'CSDN 本地真浏览器实测',objective:'e2e',acceptance:['ok'],constraints:[],authorizationRef:'root-local',triggerSpec:[{id:'manual',kind:'manual',overlap:'queue'}]});
  kernel.registerWorker({id:'w-local',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:false,bindings:{skills:[],mcp:[binding]}},{skills:[],mcp:[manifest]},now);
  const rules=caps.map((cap,i)=>({id:'r-'+i,capability:cap,target:'csdn:'+ACCOUNT,targetMatch:'exact',maxRisk:'high',mode:'notify'}));
  assert.equal(authority.installOwnerAuthorization({id:'root-local',revision:1,goalId,goalRevision:1,validFrom:now-1000,validUntil:now+10*86_400_000,revokedAt:null,rules}),true);

  const runAttempt=(key)=>{
    const t0=Date.now();
    const run=kernel.trigger(goalId,key,[{key:'t1',objective:'csdn',acceptance:['ok'],capabilities:caps,dependsOn:[],effectRisk:'possible_write',maxAttempts:1}],t0);
    const task=port.listTasks(run.id)[0];
    assert.equal(authority.restrictToTask({id:'grant-'+key,rootId:'root-local',rootRevision:1,goalId,goalRevision:1,runId:run.id,taskId:task.id,ruleIds:rules.map(r=>r.id),maxRisk:'high',validUntil:t0+86_400_000,revokedAt:null},t0),true);
    const attempt=port.claim(task.id,t0,60_000).attempt;
    const invoke=(name,args)=>bindGoalTool(tools.find(x=>x.name===name),attempt,'grant-'+key,{
      authorize:r=>authority.authorize(r),active:r=>port.operationActive(r),settle:(id,a,p,n)=>port.settleEffect(id,a,p,n),
      read:()=>null,pending:()=>{},sanitize:x=>x,now:Date.now,
    }).invoke(args,AbortSignal.timeout(20_000));
    const finish=()=>{const n=Date.now();port.observe(attempt.id,attempt.leaseToken,'done',n);port.confirmStopped(attempt.id,'stopped',n);port.acceptTask(task.id,attempt.id,'verified',n);port.acceptRun(run.id,'accepted',n);};
    return {invoke,finish};
  };

  // 1. Draft save + CDP read-back
  const r1=runAttempt('local-1');
  const d=await r1.invoke('csdn_save_draft',{articleKey:'local-draft-1',title:'本地草稿实测标题',markdownContent:MARKDOWN,tags:['人工智能','架构']});
  assert.equal(d.status,'confirmed',JSON.stringify(d));
  assert.equal(mock.saved.length,1);
  assert.equal(mock.saved[0].title,'本地草稿实测标题');
  assert.equal(mock.saved[0].markdownContent,MARKDOWN);
  assert.equal(await countPages(),baseTabs,'draft tabs leaked');

  // 2. Publish with tags, summary, column + JSON body articleId + HTTP read-back
  const p=await r1.invoke('csdn_publish',{articleKey:'local-pub-1',title:'本地发布实测标题',markdownContent:MARKDOWN,summary:SUMMARY,tags:['人工智能','架构','node.js']});
  assert.equal(p.status,'confirmed',JSON.stringify(p));
  assert.equal(mock.published.length,1);
  assert.equal(mock.published[0].title,'本地发布实测标题');
  assert.equal(mock.published[0].markdownContent,MARKDOWN);
  assert.deepEqual(mock.published[0].tags,['人工智能','架构','node.js']);
  assert.equal(mock.published[0].summary,SUMMARY);
  assert.equal(mock.published[0].column,'测试专栏');
  assert.equal(await countPages(),baseTabs,'publish tabs leaked');
  r1.finish();

  // 3. Duplicate publish blocked across runs
  const r2=runAttempt('local-2');
  const dup=await r2.invoke('csdn_publish',{articleKey:'local-pub-1',title:'本地发布实测标题',markdownContent:MARKDOWN,summary:SUMMARY,tags:['人工智能','架构','node.js']});
  assert.equal(dup.status,'uncertain');
  assert.equal(mock.published.length,1);

  // 4. Reply comment + HTTP read-back
  const rep=await r2.invoke('csdn_reply_comment',{articleId:mock.published[0].articleId,commentId:'99001',content:'谢谢支持，已补充本地真浏览器验证。'});
  assert.equal(rep.status,'confirmed',JSON.stringify(rep));
  assert.equal(mock.replies.length,1);
  assert.equal(mock.replies[0].content,'谢谢支持，已补充本地真浏览器验证。');
  assert.equal(await countPages(),baseTabs,'reply tabs leaked');

  // 5. HTTP 503 save with an existing articleId must fail closed (never fall back to stale input.articleId or URL ID)
  const existingDraftId=mock.saved[0].articleId;
  mock.state.nextSaveStatus=503;
  const fail503=await r2.invoke('csdn_save_draft',{articleKey:'local-draft-503',articleId:existingDraftId,title:'HTTP503应失败',markdownContent:MARKDOWN,tags:['ai']});
  assert.equal(fail503.status,'uncertain',JSON.stringify(fail503));
  assert.equal(mock.saved.length,1,'503 response must not be recorded as a saved draft');
  const attempt503=db.prepare("SELECT status FROM goal_csdn_write_attempts WHERE logical_key LIKE 'csdn:draft:local-draft-503:%'").get();
  assert.equal(attempt503?.status,'active','post-submit 503 must remain active and consume daily cap');
  assert.equal(await countPages(),baseTabs,'503 draft tabs leaked');

  // 6. Duplicate draft blocked across runs
  const dupDraft=await r2.invoke('csdn_save_draft',{articleKey:'local-draft-1',title:'本地草稿实测标题',markdownContent:MARKDOWN,tags:['人工智能','架构']});
  assert.equal(dupDraft.status,'uncertain',JSON.stringify(dupDraft));
  assert.equal(mock.saved.length,1,'duplicate draft must be blocked');

  // 7. 0-length saved body must fail verification for both draft editor and published detail page
  mock.state.forceEmptyStoredBody=true;
  const emptyDraft=await r2.invoke('csdn_save_draft',{articleKey:'local-draft-empty',title:'空正文草稿测试',markdownContent:MARKDOWN,tags:['ai']});
  assert.equal(emptyDraft.status,'unknown',JSON.stringify(emptyDraft));
  const emptyPub=await r2.invoke('csdn_publish',{articleKey:'local-pub-empty',title:'空正文发布测试',markdownContent:MARKDOWN,summary:SUMMARY,tags:['ai']});
  assert.equal(emptyPub.status,'unknown',JSON.stringify(emptyPub));
  mock.state.forceEmptyStoredBody=false;
  assert.equal(await countPages(),baseTabs,'empty-body tabs leaked');
  r2.finish();
});
