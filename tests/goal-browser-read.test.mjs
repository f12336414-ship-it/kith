import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {GoalBrowserReader,sameSiteHost} from '../dist/adapters/browser/goal-browser-reader.js';
import {
  evaluateReadNavigationTarget,
  GoalBrowserNavigationError,
  GoalBrowserScopeError,
  isBenignFetchRaceError,
} from '../dist/adapters/browser/goal-browser-scope.js';
import {SqliteGoalBrowserResources} from '../dist/adapters/storage/sqlite-goal-browser-resources.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalEvidence} from '../dist/adapters/storage/sqlite-goal-evidence.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {bindGoalTool} from '../dist/runtime/goal-tool-boundary.js';
import {goalRuleMatches} from '../dist/contracts/goal-authority-types.js';

const sleep=ms=>new Promise(r=>setTimeout(r,ms));

async function withTestBrowser(t,handler){
  const dir=mkdtempSync(join(tmpdir(),'kith-owned-browser-'));
  const db=new DatabaseSync(':memory:');
  const server=http.createServer(handler);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const listener=net.createServer();
  await new Promise(r=>listener.listen(0,'127.0.0.1',r));
  const cdpPort=listener.address().port;
  await new Promise(r=>listener.close(r));
  const chrome=spawn(process.env.KITH_GOAL_BROWSER_BIN,[
    '--headless=new','--no-sandbox','--use-mock-keychain','--disable-dev-shm-usage',
    '--no-first-run','--disable-background-networking',
    '--remote-debugging-address=127.0.0.1','--remote-debugging-port='+cdpPort,
    '--user-data-dir='+dir,'about:blank',
  ],{stdio:'ignore'});
  const endpoint='http://127.0.0.1:'+cdpPort;
  t.after(async()=>{
    chrome.kill('SIGTERM');
    await Promise.race([new Promise(r=>chrome.once('exit',r)),sleep(2000)]);
    chrome.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise(r=>server.close(r));
    db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  let ready=false;
  for(let i=0;i<200;i++){
    try{if((await fetch(endpoint+'/json/version',{signal:AbortSignal.timeout(300)})).ok){ready=true;break;}}catch{}
    await sleep(100);
  }
  assert.equal(ready,true,'Chromium CDP endpoint did not become ready');
  const port=new SqliteGoalKernel(db,reduceGoalTask);
  const kernel=new GoalKernel(port);
  const authority=new GoalAuthorityService(port);
  new SqliteGoalResources(db);
  const evidence=new SqliteGoalEvidence(db,x=>x);
  const journal=new SqliteGoalBrowserResources(db,(c,n)=>port.attemptActive(c.attemptId,c.leaseToken,n));
  const reader=new GoalBrowserReader(journal,()=>10);
  const verifiedWs=(await fetch(endpoint+'/json/version').then(r=>r.json())).webSocketDebuggerUrl;
  let expectedWs=verifiedWs;
  const profile={name:'fixture',origin,subresourceOrigins:[],connect:async()=>({endpoint,verifiedWs:expectedWs})};
  const tools=reader.tools(profile);
  const binding=tools[0].binding;
  kernel.createGoal({id:'g',kind:'once',title:'browser',objective:'read screenshot',acceptance:['proof'],constraints:[],authorizationRef:'root',triggerSpec:null});
  kernel.registerWorker({id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[],mcp:[binding]}},{skills:[],mcp:[{...binding,health:'available',tools:[{name:'read',provides:['browser.read']},{name:'screenshot',provides:['browser.screenshot']}]}]},0);
  const root={id:'root',goalId:'g',goalRevision:1,revision:1,validFrom:0,validUntil:1000,revokedAt:null,rules:['browser.read','browser.screenshot'].map((cap,i)=>({id:'r'+i,capability:cap,target:origin,targetMatch:'origin',maxRisk:'low',mode:'automatic'}))};
  assert.equal(authority.installOwnerAuthorization(root),true);
  const run=kernel.trigger('g','once',[{key:'browser',objective:'read page and capture',acceptance:['proof'],capabilities:['browser.read','browser.screenshot'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const task=port.listTasks(run.id)[0];
  assert.equal(authority.restrictToTask({id:'child',rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:run.id,taskId:task.id,ruleIds:['r0','r1'],maxRisk:'low',validUntil:900,revokedAt:null},2),true);
  const attempt=port.claim(task.id,3,800).attempt;
  const faults=[];
  const bound=tools.map(tool=>bindGoalTool(tool,attempt,'child',{
    authorize:r=>authority.authorize(r),
    active:r=>port.operationActive(r),
    readTargetAllowed:(r,u)=>port.readTargetAllowed(r,u),
    readTargetDenied:(r,u)=>port.readTargetDenied(r,u),
    settle:(id,a,p,n)=>port.settleEffect(id,a,p,n),
    read:r=>evidence.recordRead(r),
    pending:()=>assert.fail('unexpected approval'),
    scopePending:()=>assert.fail('unexpected scope'),
    incident:e=>faults.push(e.detail),
    sanitize:x=>x,
    now:()=>10,
  }));
  const baseline=(await fetch(endpoint+'/json/list').then(r=>r.json())).filter(tab=>tab.type==='page').map(tab=>tab.id);
  return {
    db,port,journal,reader,tools,bound,origin,endpoint,attempt,task,faults,baseline,
    setExpectedWs(ws){expectedWs=ws;},
    verifiedWs,
    context(extra={}){
      return {
        attemptId:attempt.id,
        taskId:attempt.taskId,
        leaseToken:attempt.leaseToken,
        canReadTarget:()=>true,
        ...extra,
      };
    },
  };
}

test('sameSiteHost allows same registrable root domain and rejects local/IP/spoofed hosts',()=>{
  assert.equal(sameSiteHost('blog.csdn.net','bizapi.csdn.net'),true);
  assert.equal(sameSiteHost('www.zhihu.com','static.zhihu.com'),true);
  assert.equal(sameSiteHost('foo.bar.com.cn','api.bar.com.cn'),true);
  assert.equal(sameSiteHost('a.com.cn','b.com.cn'),false);
  assert.equal(sameSiteHost('127.0.0.1','127.0.0.1'),false);
  assert.equal(sameSiteHost('localhost','localhost'),false);
  assert.equal(sameSiteHost('x.com','x.com.evil'),false);
  assert.equal(sameSiteHost('alice.github.io','bob.github.io'),false);
  assert.equal(sameSiteHost('site-a.pages.dev','site-b.pages.dev'),false);
  assert.equal(sameSiteHost('blog.csdn.net','rss.csdn.net'),true);
});

test('evaluateReadNavigationTarget permits non-sensitive same-site/authorized redirects and explains sensitive or cross-site blocks',()=>{
  const base={
    initialUrl:'https://blog.csdn.net/m0_59392335/rss/list',
    profileOrigin:'https://blog.csdn.net',
    canReadTarget:target=>target.startsWith('https://blog.csdn.net/')||target.startsWith('https://mp.csdn.net/'),
    isTargetDenied:target=>target.startsWith('https://blocked.csdn.net/'),
  };
  // Benign same-site subdomain redirect (e.g. blog.csdn.net -> rss.csdn.net) passes without interruption.
  assert.deepEqual(evaluateReadNavigationTarget('https://rss.csdn.net/m0_59392335/rss/map',base),{allowed:true});
  // Cross-origin redirect to another origin authorized in the same Goal passes.
  assert.deepEqual(evaluateReadNavigationTarget('https://mp.csdn.net/mp_blog/manage/article',base),{allowed:true});
  // Explicit deny always blocks with clear reason even on same-site subdomain.
  const denied=evaluateReadNavigationTarget('https://blocked.csdn.net/page',base);
  assert.equal(denied.allowed,false);
  assert.equal(denied.code,'explicit_deny');
  assert.match(denied.reason,/明确禁止规则.*blocked\.csdn\.net/);
  // Sensitive payment/account subdomain redirects are blocked with concrete target & reason.
  const pay=evaluateReadNavigationTarget('https://pay.csdn.net/order/1',base);
  assert.equal(pay.allowed,false);
  assert.equal(pay.code,'sensitive_redirect');
  assert.match(pay.reason,/敏感页面.*pay\.csdn\.net/);
  const sensitivePath=evaluateReadNavigationTarget('https://i.csdn.net/settings/security',base);
  assert.equal(sensitivePath.allowed,false);
  assert.equal(sensitivePath.code,'sensitive_redirect');
  assert.match(sensitivePath.reason,/敏感页面.*i\.csdn\.net\/settings\/security/);
  // Auth/login subdomain redirects are blocked with login-specific reason.
  const auth=evaluateReadNavigationTarget('https://passport.csdn.net/login',base);
  assert.equal(auth.allowed,false);
  assert.equal(auth.code,'auth_redirect');
  assert.match(auth.reason,/登录或认证页.*passport\.csdn\.net/);
  // Cross-site external redirects are blocked with concrete source & destination.
  const external=evaluateReadNavigationTarget('https://evil.example/steal',base);
  assert.equal(external.allowed,false);
  assert.equal(external.code,'cross_site_redirect');
  assert.match(external.reason,/跨站重定向.*blog\.csdn\.net.*evil\.example/);
  // Multi-tenant hosting sibling subdomain is treated as cross-site, never same-site.
  const multiTenant=evaluateReadNavigationTarget('https://bob.github.io/secret',{
    initialUrl:'https://alice.github.io/post',
    profileOrigin:'https://alice.github.io',
    canReadTarget:target=>target.startsWith('https://alice.github.io/'),
  });
  assert.equal(multiTenant.allowed,false);
  assert.equal(multiTenant.code,'cross_site_redirect');
  // Benign CDP fetch cancellation races are recognized and real disconnects are not.
  assert.equal(isBenignFetchRaceError(new Error('Invalid InterceptionId.')),true);
  assert.equal(isBenignFetchRaceError(new Error('Cannot find request with given id')),true);
  assert.equal(isBenignFetchRaceError(new Error('CDP WebSocket closed.')),false);
});

test('bindGoalTool returns concrete detail and avoids noisy mcp incidents for read-only scope/navigation rejections',async()=>{
  const incidents=[];
  const makeTool=(err)=>({
    name:'browser_read_test',
    description:'test',
    inputSchema:{type:'object',properties:{url:{type:'string'}},required:['url']},
    binding:{id:'browser-profile:default',version:'v1'},
    classify:args=>({
      logicalActionKey:'browser.read:test',
      operation:{adapterId:'browser-profile:default',capability:'browser.read',target:String(args.url),argumentDigest:'d',risk:'low',effect:'read',verified:true,systemBoundary:'permitted'},
    }),
    call:async()=>{throw err;},
  });
  const attempt={id:'att-1',taskId:'task-1',leaseToken:'lease-1',number:1};
  const hooks={
    authorize:()=>({admitted:true,reason:'authorized'}),
    active:()=>true,
    settle:()=>true,
    read:()=>'rcpt-1',
    pending:()=>{},
    incident:e=>incidents.push(e),
    sanitize:s=>s,
    now:()=>100,
  };
  const scopeTool=bindGoalTool(makeTool(new GoalBrowserScopeError('cross_site_redirect','已拦截跨站重定向：https://x.com/a -> https://evil.example/b')),attempt,'grant-1',hooks);
  const scopeRes=await scopeTool.invoke({url:'https://x.com/a'},AbortSignal.timeout(1000));
  assert.equal(scopeRes.status,'failed');
  assert.equal(scopeRes.reason,'navigation_scope_blocked');
  assert.match(scopeRes.detail,/已拦截跨站重定向.*evil\.example/);
  assert.equal(incidents.length,0,'read-only scope block should not file a noisy mcp adapter crash incident');

  const navTool=bindGoalTool(makeTool(new GoalBrowserNavigationError('net::ERR_TIMED_OUT','页面导航失败（net::ERR_TIMED_OUT）：https://x.com/a')),attempt,'grant-1',hooks);
  const navRes=await navTool.invoke({url:'https://x.com/a'},AbortSignal.timeout(1000));
  assert.equal(navRes.status,'failed');
  assert.equal(navRes.reason,'page_navigation_failed');
  assert.match(navRes.detail,/ERR_TIMED_OUT/);
  assert.equal(incidents.length,0,'routine read-only page navigation timeout should not file an mcp crash incident');

  const crashTool=bindGoalTool(makeTool(new Error('Browser identity changed since route review')),attempt,'grant-1',hooks);
  const crashRes=await crashTool.invoke({url:'https://x.com/a'},AbortSignal.timeout(1000));
  assert.equal(crashRes.status,'failed');
  assert.equal(crashRes.reason,'adapter_call_failed');
  assert.match(crashRes.detail,/Browser identity changed/);
  assert.equal(incidents.length,1,'real adapter fault must still record an incident');
});

test('origin rule matches only canonical in-scope read URLs and explicit deny still covers writes',()=>{
  const rule={id:'1',capability:'browser.read',target:'https://x.com',targetMatch:'origin',maxRisk:'low',mode:'automatic'};
  assert.equal(goalRuleMatches(rule,{capability:'browser.read',target:'https://x.com/home',effect:'read'}),true);
  assert.equal(goalRuleMatches(rule,{capability:'browser.read',target:'https://x.com.evil/home',effect:'read'}),false);
  assert.equal(goalRuleMatches(rule,{capability:'browser.read',target:'https://x.com/home',effect:'write'}),false);
  assert.equal(goalRuleMatches({...rule,mode:'deny'},{capability:'browser.read',target:'https://x.com/home',effect:'write'}),true);
});

test('read tool validates readyWhen regex safety, schema bounds, and rejects unsafe patterns before launch',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const journal=new SqliteGoalBrowserResources(db,()=>true);
  const reader=new GoalBrowserReader(journal,()=>10);
  const origin='http://127.0.0.1:9999';
  const [readTool,shotTool]=reader.tools({
    name:'unit',
    origin,
    subresourceOrigins:[],
    connect:async()=>{throw new Error('should not connect for rejected args');},
  });

  const unsafePatterns=[
    '(a+)+',
    '(a*)*',
    '((a+)b)+',
    '(a|aa)+',
    '(\\d+){2,}',
    '(?:a+)+',
    '(?:a?)+',
    '([a-z]+)+$',
    'a++',
    'a*+',
    'a\\1',
    '[unclosed',
    '(unclosed',
    'a'.repeat(121),
    'a{3,1}',
  ];
  for(const linkPattern of unsafePatterns){
    assert.equal(readTool.classify({url:origin+'/',readyWhen:{linkPattern}}),null,`expected unsafe pattern rejected: ${linkPattern}`);
    await assert.rejects(()=>readTool.call({url:origin+'/',readyWhen:{linkPattern}},AbortSignal.timeout(1000),()=>true,{attemptId:'a',taskId:'t',leaseToken:'l'}),/denied/i);
  }

  const safePatterns=[
    '/status/\\d+',
    '/(posts|status)/\\d+',
    '^https://example\\.com/p/[a-z0-9-]+$',
    '(?:\\d)+',
    '[^/]+/\\d+',
    '[a+b]+',
    '(a|b)?',
  ];
  for(const linkPattern of safePatterns){
    assert.ok(readTool.classify({url:origin+'/',readyWhen:{linkPattern}}),`expected safe pattern accepted: ${linkPattern}`);
  }

  assert.equal(readTool.classify({url:origin+'/',readyWhen:{requiredText:Array.from({length:9},(_,i)=>'t'+i)}}),null);
  assert.equal(readTool.classify({url:origin+'/',readyWhen:{unknown:1}}),null);
  assert.equal(readTool.classify({url:origin+'/',clickText:'发布'}),null);
  assert.equal(readTool.classify({url:origin+'/',captureScreenshot:'yes'}),null);
  assert.equal(readTool.classify({url:origin+'/',timeoutMs:Number.NaN}),null);
  assert.equal(shotTool.classify({url:origin+'/',captureScreenshot:true}),null);
  assert.equal(shotTool.classify({url:origin+'/',readyWhen:{minArticles:1}}),null);

  const clampedLow=readTool.classify({url:origin+'/',timeoutMs:100});
  const clampedMin=readTool.classify({url:origin+'/',timeoutMs:1000});
  assert.ok(clampedLow);
  assert.equal(clampedLow.operation.argumentDigest,clampedMin.operation.argumentDigest);

  const clampedHigh=readTool.classify({url:origin+'/',timeoutMs:99999});
  const clampedMax=readTool.classify({url:origin+'/',timeoutMs:20000});
  assert.ok(clampedHigh);
  assert.equal(clampedHigh.operation.argumentDigest,clampedMax.operation.argumentDigest);

  const withShot=readTool.classify({url:origin+'/',captureScreenshot:true});
  const withoutShot=readTool.classify({url:origin+'/',captureScreenshot:false});
  assert.notEqual(withShot.operation.argumentDigest,withoutShot.operation.argumentDigest);
});

test('real Chromium owned-page security guards, origin lock, POST block, streaming SPA, and tab cleanup',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:65000},async t=>{
  let writes=0,otherCalls=0;
  const other=http.createServer((req,res)=>{if(req.url!=='/favicon.ico')otherCalls++;res.end('outside');});
  await new Promise(r=>other.listen(0,'127.0.0.1',r));
  const outside='http://127.0.0.1:'+other.address().port;
  t.after(async()=>{other.closeAllConnections();await new Promise(r=>other.close(r));});
  const env=await withTestBrowser(t,(req,res)=>{
    if(req.method==='POST'){writes++;res.end('unexpected');return;}
    if(req.url==='/redirect'){res.writeHead(302,{Location:outside+'/forbidden'}).end();return;}
    if(req.url==='/spa-data'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({heading:'hydrated spa data'}));return;}
    if(req.url==='/spa'){
      res.setHeader('Content-Type','text/html');
      res.end('<html><title>SPA</title><body><div id="app">loading</div><script>setTimeout(()=>fetch("/spa-data").then(r=>r.json()).then(d=>{document.getElementById("app").innerHTML="<h1>"+d.heading+"</h1>";}),1100)</script></body></html>');
      return;
    }
    if(req.url==='/slow-poll'){res.setHeader('Content-Type','text/plain');res.writeHead(200);return;}
    if(req.url==='/streaming-spa'){
      res.setHeader('Content-Type','text/html');
      const filler='Streaming hydrated content block. '.repeat(16);
      res.end(`<html><title>Streaming</title><body><main><article><h1>streaming ready</h1><p>${filler}</p></article></main><script>fetch("/slow-poll").catch(()=>{});for(let i=0;i<6;i++){const c=new AbortController();fetch("/spa-data?burst="+i,{signal:c.signal}).catch(()=>{});setTimeout(()=>c.abort(),i);}</script></body></html>`);
      return;
    }
    res.setHeader('Content-Type','text/html');
    res.end('<html><title>Fixture</title><body><h1>verified read fixture</h1><script>fetch("/write",{method:"POST",body:"bad"}).catch(()=>{})</script></body></html>');
  });
  const signal=AbortSignal.timeout(45000);

  env.setExpectedWs(env.verifiedWs.replace(/[^/]+$/,'previous-browser-id'));
  const denied=await env.bound[0].invoke({url:env.origin+'/never-admitted'},signal);
  assert.equal(denied.status,'failed');
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM goal_browser_resources').get().n,0);
  env.setExpectedWs(env.verifiedWs);

  const read=await env.bound[0].invoke({url:env.origin+'/page'},signal);
  assert.equal(read.status,'completed',JSON.stringify(env.faults));
  const readPayload=JSON.parse(read.result);
  assert.match(readPayload.text,/verified read fixture/);
  assert.equal(readPayload.observedAt,10);

  const shot=await env.bound[1].invoke({url:env.origin+'/page'},signal);
  assert.equal(shot.status,'completed',JSON.stringify(env.faults));
  const shotPayload=JSON.parse(shot.result);
  assert.ok(shotPayload.artifactId);
  assert.equal(shotPayload.observedAt,10);
  assert.ok(shotPayload.status);
  const artifacts=env.journal.listArtifacts(env.task.id);
  assert.equal(artifacts.length,1);
  assert.ok(env.journal.getArtifact(artifacts[0].id).byteLength>100);

  const spa=await env.bound[0].invoke({url:env.origin+'/spa',readyWhen:{requiredText:['hydrated spa data']}},signal);
  assert.equal(spa.status,'completed',JSON.stringify(env.faults));
  const spaPayload=JSON.parse(spa.result);
  assert.equal(spaPayload.status,'CONTENT_READY');
  assert.match(spaPayload.text,/hydrated spa data/);

  const streamStart=Date.now();
  const streamSpa=await env.bound[0].invoke({url:env.origin+'/streaming-spa'},signal);
  const streamElapsed=Date.now()-streamStart;
  assert.equal(streamSpa.status,'completed',JSON.stringify(env.faults));
  assert.equal(JSON.parse(streamSpa.result).status,'CONTENT_READY');
  assert.match(streamSpa.result,/streaming ready/);
  assert.ok(streamElapsed<5000,`expected streaming-spa early exit <5000ms, got ${streamElapsed}ms`);

  const redirect=await env.bound[0].invoke({url:env.origin+'/redirect'},signal);
  assert.equal(redirect.status,'failed');
  assert.equal(redirect.reason,'navigation_scope_blocked');
  assert.match(redirect.detail,/跨站重定向/);
  assert.ok(redirect.detail.includes(outside),`expected blocked redirect target in detail, got: ${redirect.detail}`);
  assert.equal(otherCalls,0);
  // Aborted SPA subresource fetch must not trigger a spurious filterFailed / out-of-scope error.
  const sameGoalRedirect=await env.tools[0].call(
    {url:env.origin+'/redirect'},
    signal,
    ()=>true,
    env.context({canReadTarget:target=>target.startsWith(outside)}),
  );
  assert.equal(sameGoalRedirect.url,outside+'/forbidden');
  assert.match(sameGoalRedirect.text,/outside/);
  assert.equal(otherCalls,1);
  assert.equal(writes,0);
  assert.equal(env.port.pendingApprovals().length,0);
  assert.equal(env.journal.outstanding().length,0);
  const owned=env.db.prepare('SELECT target_id FROM goal_browser_resources WHERE target_id IS NOT NULL').all().map(r=>r.target_id);
  assert.equal(owned.length,6);
  const after=(await fetch(env.endpoint+'/json/list').then(r=>r.json())).filter(tab=>tab.type==='page');
  assert.ok(env.baseline.every(id=>after.some(tab=>tab.id===id)));
  assert.ok(owned.every(id=>!after.some(tab=>tab.id===id)));
  assert.ok(after.every(tab=>!String(tab.url).startsWith(env.origin)&&!String(tab.url).startsWith('about:blank#kith-goal-')));
  assert.equal(env.port.observe(env.attempt.id,env.attempt.leaseToken,'read+capture',11),true);
  assert.equal(env.port.confirmStopped(env.attempt.id,'browser tabs stopped',12),true);
});

test('real Chromium delayed SPA readiness, timeout never EMPTY_CONFIRMED, empty-state, clickText, and login wall',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:90000},async t=>{
  const env=await withTestBrowser(t,(req,res)=>{
    res.setHeader('Content-Type','text/html; charset=utf-8');
    if(req.url==='/delayed-2600'||req.url==='/delayed-5000'||req.url==='/delayed-no-rw'){
      const delay=req.url==='/delayed-5000'?5000:(req.url==='/delayed-2600'?2600:1800);
      const bodyFiller=req.url==='/delayed-no-rw'?'Delayed SPA body without readyWhen. '.repeat(10):`Actual post body rendered after ${delay}ms.`;
      res.end(`<html><title>Delayed Feed</title><body><div id="app"><p>loading</p></div><script>
        setTimeout(()=>{
          document.getElementById('app').innerHTML='<main><article><a href="/status/123456">Delayed post #123456</a><p>${bodyFiller}</p></article></main>';
        },${delay});
      </script></body></html>`);
      return;
    }
    if(req.url==='/empty-el'){
      res.end('<html><title>Drafts</title><body><main><div class="el-empty"><p>暂无草稿</p></div></main></body></html>');
      return;
    }
    if(req.url==='/tab-drafts'){
      res.setHeader('Content-Type','application/json');
      res.end(JSON.stringify({items:['draft-item-alpha']}));
      return;
    }
    if(req.url==='/tabs'){
      res.end(`<html><title>Tabs</title><body>
        <button role="tab" aria-selected="true" id="t-all">全部(20)</button>
        <button role="tab" aria-selected="false" id="t-draft" onclick="
          document.getElementById('t-all').setAttribute('aria-selected','false');
          this.setAttribute('aria-selected','true');
          fetch('/tab-drafts').then(r=>r.json()).then(d=>{
            document.getElementById('list').innerHTML='<article><a href=&quot;/draft/1&quot;>'+d.items.join(',')+'</a><p>Draft content loaded cleanly.</p></article>';
          });
        ">草稿箱(2)</button>
        <main id="list"><p>published-only</p></main>
      </body></html>`);
      return;
    }
    if(req.url==='/login'){
      res.end('<html><title>Sign in</title><body><form><input type="text" placeholder="user"><input type="password" placeholder="password"><button type="submit">Sign in</button></form></body></html>');
      return;
    }
    if(req.url==='/logged-in-with-header'){
      const filler='Authenticated dashboard content entry. '.repeat(12);
      res.end(`<html><title>Dashboard</title><body><header><a href="/login">登录</a></header><main><article><p>${filler}</p></article></main></body></html>`);
      return;
    }
    res.end('<html><title>OK</title><body><p>ok</p></body></html>');
  });
  const signal=AbortSignal.timeout(70000);

  // Delayed SPA post at ~1.8s WITHOUT readyWhen MUST NOT exit early at ~508ms.
  const delayedNoRw=await env.bound[0].invoke({
    url:env.origin+'/delayed-no-rw',
  },signal);
  assert.equal(delayedNoRw.status,'completed',JSON.stringify(env.faults));
  const dnr=JSON.parse(delayedNoRw.result);
  assert.equal(dnr.status,'CONTENT_READY');
  assert.equal(dnr.timedOut,false);
  assert.match(dnr.text,/Delayed post #123456/);

  // Delayed SPA post at ~2.6s with readyWhen MUST NOT exit early on networkSettled.
  const delayed26=await env.bound[0].invoke({
    url:env.origin+'/delayed-2600',
    readyWhen:{minArticles:1,linkPattern:'/status/\\d+'},
    timeoutMs:8000,
  },signal);
  assert.equal(delayed26.status,'completed',JSON.stringify(env.faults));
  const d26=JSON.parse(delayed26.result);
  assert.equal(d26.status,'CONTENT_READY');
  assert.equal(d26.timedOut,false);
  assert.match(d26.text,/Delayed post #123456/);

  // Delayed SPA post at ~5s with timeoutMs: 8000.
  const delayed50=await env.bound[0].invoke({
    url:env.origin+'/delayed-5000',
    readyWhen:{minArticles:1,linkPattern:'/status/\\d+'},
    timeoutMs:8000,
  },signal);
  assert.equal(delayed50.status,'completed',JSON.stringify(env.faults));
  const d50=JSON.parse(delayed50.result);
  assert.equal(d50.status,'CONTENT_READY');
  assert.equal(d50.timedOut,false);
  assert.match(d50.text,/rendered after 5000ms/);

  // Delayed SPA timing out before content arrives -> PARTIAL_CONTENT or LOAD_TIMEOUT, NEVER EMPTY_CONFIRMED.
  const timedOut=await env.bound[0].invoke({
    url:env.origin+'/delayed-5000',
    readyWhen:{minArticles:1,linkPattern:'/status/\\d+'},
    timeoutMs:1200,
  },signal);
  assert.equal(timedOut.status,'completed',JSON.stringify(env.faults));
  const toPayload=JSON.parse(timedOut.result);
  assert.ok(toPayload.status==='PARTIAL_CONTENT'||toPayload.status==='LOAD_TIMEOUT',`unexpected status: ${toPayload.status}`);
  assert.notEqual(toPayload.status,'EMPTY_CONFIRMED');
  assert.equal(toPayload.timedOut,true);
  assert.equal(toPayload.emptySignal,null);

  // Explicit empty-state DOM -> EMPTY_CONFIRMED with emptySignal.
  const emptyRes=await env.bound[0].invoke({url:env.origin+'/empty-el',timeoutMs:5000},signal);
  assert.equal(emptyRes.status,'completed',JSON.stringify(env.faults));
  const emptyPayload=JSON.parse(emptyRes.result);
  assert.equal(emptyPayload.status,'EMPTY_CONFIRMED');
  assert.ok(emptyPayload.emptySignal&&emptyPayload.emptySignal.includes('.el-empty'),`unexpected emptySignal: ${emptyPayload.emptySignal}`);

  // Forbidden clickText denied.
  const deniedClick=await env.bound[0].invoke({url:env.origin+'/tabs',clickText:'发布'},signal);
  assert.equal(deniedClick.status,'denied');

  // clickText hit switching tab -> applied: true, domChanged: true, CONTENT_READY.
  const tabHit=await env.bound[0].invoke({url:env.origin+'/tabs',clickText:'草稿箱'},signal);
  assert.equal(tabHit.status,'completed',JSON.stringify(env.faults));
  const hitPayload=JSON.parse(tabHit.result);
  assert.equal(hitPayload.status,'CONTENT_READY');
  assert.equal(hitPayload.clickResult.applied,true);
  assert.equal(hitPayload.clickResult.domChanged,true);
  assert.match(hitPayload.text,/draft-item-alpha/);

  // clickText miss -> TAB_NOT_FOUND, applied: false, current page still included.
  const tabMiss=await env.bound[0].invoke({url:env.origin+'/tabs',clickText:'不存在的标签'},signal);
  assert.equal(tabMiss.status,'completed',JSON.stringify(env.faults));
  const missPayload=JSON.parse(tabMiss.result);
  assert.equal(missPayload.status,'TAB_NOT_FOUND');
  assert.equal(missPayload.clickResult.applied,false);
  assert.match(missPayload.text,/published-only/);

  // Login wall -> LOGIN_REQUIRED.
  const loginRes=await env.bound[0].invoke({url:env.origin+'/login'},signal);
  assert.equal(loginRes.status,'completed',JSON.stringify(env.faults));
  assert.equal(JSON.parse(loginRes.result).status,'LOGIN_REQUIRED');

  // Logged-in page with header 登录 link -> NOT LOGIN_REQUIRED.
  const headerRes=await env.bound[0].invoke({url:env.origin+'/logged-in-with-header'},signal);
  assert.equal(headerRes.status,'completed',JSON.stringify(env.faults));
  assert.equal(JSON.parse(headerRes.result).status,'CONTENT_READY');

  assert.equal(env.journal.outstanding().length,0);
  assert.equal(env.port.observe(env.attempt.id,env.attempt.leaseToken,'read states verified',11),true);
  assert.equal(env.port.confirmStopped(env.attempt.id,'browser tabs stopped',12),true);
});

test('real Chromium same-page captureScreenshot respects independent authorization boundary',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:65000},async t=>{
  let pageHits=0;
  const env=await withTestBrowser(t,(req,res)=>{
    if(req.url==='/same')pageHits++;
    res.setHeader('Content-Type','text/html');
    const filler='Screenshot same-page verification content. '.repeat(12);
    res.end(`<html><title>Same Page</title><body><main><article><h1>same-page capture</h1><p>${filler}</p></article></main></body></html>`);
  });
  const signal=AbortSignal.timeout(45000);
  const readTool=env.tools[0];

  // Denied when canCaptureScreenshot is absent.
  const deniedAbsent=await readTool.call(
    {url:env.origin+'/same',captureScreenshot:true},
    signal,
    ()=>true,
    env.context(),
  );
  assert.equal(deniedAbsent.status,'CONTENT_READY');
  assert.equal(deniedAbsent.screenshot,null);
  assert.equal(deniedAbsent.screenshotDenied,true);
  assert.equal(env.journal.listArtifacts(env.task.id).length,0);

  // Denied when canCaptureScreenshot returns false.
  const deniedFalse=await readTool.call(
    {url:env.origin+'/same',captureScreenshot:true},
    signal,
    ()=>true,
    env.context({canCaptureScreenshot:()=>false}),
  );
  assert.equal(deniedFalse.status,'CONTENT_READY');
  assert.equal(deniedFalse.screenshot,null);
  assert.equal(deniedFalse.screenshotDenied,true);
  assert.equal(env.journal.listArtifacts(env.task.id).length,0);

  // Allowed when canCaptureScreenshot returns true: single navigation + onScreenshotCaptured invoked.
  const hitsBefore=pageHits;
  const capturedCalls=[];
  const allowed=await readTool.call(
    {url:env.origin+'/same',captureScreenshot:true},
    signal,
    ()=>true,
    env.context({
      canCaptureScreenshot:target=>target===env.origin+'/same',
      onScreenshotCaptured:info=>{capturedCalls.push(info);return 'rcpt-shot-1';},
    }),
  );
  assert.equal(pageHits-hitsBefore,1,'expected single navigation for read+screenshot');
  assert.equal(allowed.status,'CONTENT_READY');
  assert.equal(allowed.screenshotDenied,undefined);
  assert.ok(allowed.screenshot?.artifactId);
  assert.equal(allowed.screenshot.mimeType,'image/jpeg');
  assert.equal(allowed.screenshot.target,env.origin+'/same');
  assert.equal(capturedCalls.length,1);
  assert.equal(capturedCalls[0].artifactId,allowed.screenshot.artifactId);
  assert.equal(capturedCalls[0].target,env.origin+'/same');
  assert.equal(capturedCalls[0].mimeType,'image/jpeg');
  const artifacts=env.journal.listArtifacts(env.task.id);
  assert.equal(artifacts.length,1);
  assert.ok(env.journal.getArtifact(artifacts[0].id).byteLength>100);

  // When onScreenshotCaptured returns null (receipt fenced), do not return screenshot object.
  const fenced=await readTool.call(
    {url:env.origin+'/same',captureScreenshot:true},
    signal,
    ()=>true,
    env.context({
      canCaptureScreenshot:()=>true,
      onScreenshotCaptured:()=>null,
    }),
  );
  assert.equal(fenced.status,'CONTENT_READY');
  assert.equal(fenced.screenshot,null);
  assert.equal(fenced.screenshotDenied,true);

  assert.equal(env.journal.outstanding().length,0);
  assert.equal(env.port.observe(env.attempt.id,env.attempt.leaseToken,'same-page shot verified',11),true);
  assert.equal(env.port.confirmStopped(env.attempt.id,'browser tabs stopped',12),true);
});
