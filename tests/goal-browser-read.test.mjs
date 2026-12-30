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
test('sameSiteHost allows same registrable root domain and rejects local/IP/spoofed hosts',()=>{
  assert.equal(sameSiteHost('blog.csdn.net','bizapi.csdn.net'),true);
  assert.equal(sameSiteHost('www.zhihu.com','static.zhihu.com'),true);
  assert.equal(sameSiteHost('foo.bar.com.cn','api.bar.com.cn'),true);
  assert.equal(sameSiteHost('a.com.cn','b.com.cn'),false);
  assert.equal(sameSiteHost('127.0.0.1','127.0.0.1'),false);
  assert.equal(sameSiteHost('localhost','localhost'),false);
  assert.equal(sameSiteHost('x.com','x.com.evil'),false);
});
test('origin rule matches only canonical in-scope read URLs and explicit deny still covers writes',()=>{
  const rule={id:'1',capability:'browser.read',target:'https://x.com',targetMatch:'origin',maxRisk:'low',mode:'automatic'};
  assert.equal(goalRuleMatches(rule,{capability:'browser.read',target:'https://x.com/home',effect:'read'}),true);
  assert.equal(goalRuleMatches(rule,{capability:'browser.read',target:'https://x.com.evil/home',effect:'read'}),false);
  assert.equal(goalRuleMatches(rule,{capability:'browser.read',target:'https://x.com/home',effect:'write'}),false);
  assert.equal(goalRuleMatches({...rule,mode:'deny'},{capability:'browser.read',target:'https://x.com/home',effect:'write'}),true);
});
test('real Chromium owned-page read and screenshot use one goal origin grant, block cross-origin navigation and POST, close owned tabs',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:65000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kith-owned-browser-')),db=new DatabaseSync(':memory:');
  let writes=0,otherCalls=0;
  const other=http.createServer((req,res)=>{otherCalls++;res.end('outside');});
  await new Promise(r=>other.listen(0,'127.0.0.1',r));
  const outside='http://127.0.0.1:'+other.address().port;
  const server=http.createServer((req,res)=>{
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
      res.end(`<html><title>Streaming</title><body><main><article><h1>streaming ready</h1><p>${filler}</p></article></main><script>fetch("/slow-poll").catch(()=>{})</script></body></html>`);
      return;
    }
    if(req.url==='/tab-drafts'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({items:['draft-item-alpha']}));return;}
    if(req.url==='/tabs'){
      res.setHeader('Content-Type','text/html; charset=utf-8');
      res.end('<html><title>Tabs</title><body><button role="tab" id="t-all">全部(20)</button><button role="tab" id="t-draft" onclick="fetch(\'/tab-drafts\').then(r=>r.json()).then(d=>{document.getElementById(\'list\').innerText=d.items.join(\',\');})">草稿箱(2)</button><div id="list">published-only</div></body></html>');
      return;
    }
    res.setHeader('Content-Type','text/html');
    res.end('<html><title>Fixture</title><body><h1>verified read fixture</h1><script>fetch("/write",{method:"POST",body:"bad"}).catch(()=>{})</script></body></html>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const listener=net.createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));
  const cdpPort=listener.address().port;await new Promise(r=>listener.close(r));
  const chrome=spawn(process.env.KITH_GOAL_BROWSER_BIN,['--headless=new','--no-sandbox','--use-mock-keychain','--disable-dev-shm-usage','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port='+cdpPort,'--user-data-dir='+dir,'about:blank'],{stdio:'ignore'});
  const endpoint='http://127.0.0.1:'+cdpPort;
  t.after(async()=>{chrome.kill('SIGTERM');await Promise.race([new Promise(r=>chrome.once('exit',r)),sleep(2000)]);chrome.kill('SIGKILL');server.closeAllConnections();other.closeAllConnections();await Promise.all([new Promise(r=>server.close(r)),new Promise(r=>other.close(r))]);db.close();rmSync(dir,{recursive:true,force:true});});
  let ready=false;for(let i=0;i<200;i++){try{if((await fetch(endpoint+'/json/version',{signal:AbortSignal.timeout(300)})).ok){ready=true;break;}}catch{}await sleep(100);}
  assert.equal(ready,true);
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);new SqliteGoalResources(db);
  const evidence=new SqliteGoalEvidence(db,x=>x),journal=new SqliteGoalBrowserResources(db,(c,n)=>port.attemptActive(c.attemptId,c.leaseToken,n)),reader=new GoalBrowserReader(journal,()=>10);
  const verifiedWs=(await fetch(endpoint+'/json/version').then(r=>r.json())).webSocketDebuggerUrl;
  let expectedWs=verifiedWs;
  const tools=reader.tools({name:'fixture',origin,subresourceOrigins:[],connect:async()=>({endpoint,verifiedWs:expectedWs})});
  const binding=tools[0].binding;
  kernel.createGoal({id:'g',kind:'once',title:'browser',objective:'read screenshot',acceptance:['proof'],constraints:[],authorizationRef:'root',triggerSpec:null});
  kernel.registerWorker({id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[],mcp:[binding]}},{skills:[],mcp:[{...binding,health:'available',tools:[{name:'read',provides:['browser.read']},{name:'screenshot',provides:['browser.screenshot']}]}]},0);
  const root={id:'root',goalId:'g',goalRevision:1,revision:1,validFrom:0,validUntil:1000,revokedAt:null,rules:['browser.read','browser.screenshot'].map((cap,i)=>({id:'r'+i,capability:cap,target:origin,targetMatch:'origin',maxRisk:'low',mode:'automatic'}))};
  assert.equal(authority.installOwnerAuthorization(root),true);
  const run=kernel.trigger('g','once',[{key:'browser',objective:'read page and capture',acceptance:['proof'],capabilities:['browser.read','browser.screenshot'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1),task=port.listTasks(run.id)[0];
  assert.equal(authority.restrictToTask({id:'child',rootId:'root',rootRevision:1,goalId:'g',goalRevision:1,runId:run.id,taskId:task.id,ruleIds:['r0','r1'],maxRisk:'low',validUntil:900,revokedAt:null},2),true);
  const attempt=port.claim(task.id,3,800).attempt;
  const faults=[];
  const bound=tools.map(tool=>bindGoalTool(tool,attempt,'child',{authorize:r=>authority.authorize(r),active:r=>port.operationActive(r),readTargetAllowed:(r,u)=>port.readTargetAllowed(r,u),settle:(id,a,p,n)=>port.settleEffect(id,a,p,n),read:r=>evidence.recordRead(r),pending:()=>assert.fail('unexpected approval'),scopePending:()=>assert.fail('unexpected scope'),incident:e=>faults.push(e.detail),sanitize:x=>x,now:()=>10}));
  const baseline=(await fetch(endpoint+'/json/list').then(r=>r.json())).filter(t=>t.type==='page').map(t=>t.id),signal=AbortSignal.timeout(30000);
  expectedWs=verifiedWs.replace(/[^/]+$/,'previous-browser-id');
  const denied=await bound[0].invoke({url:origin+'/never-admitted'},signal);
  assert.equal(denied.status,'failed');assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goal_browser_resources').get().n,0);
  expectedWs=verifiedWs;
  const read=await bound[0].invoke({url:origin+'/page'},signal);
  assert.equal(read.status,'completed',JSON.stringify(faults));assert.match(read.result,/verified read fixture/);
  const shot=await bound[1].invoke({url:origin+'/page'},signal);
  assert.equal(shot.status,'completed',JSON.stringify(faults));const artifacts=journal.listArtifacts(task.id);assert.equal(artifacts.length,1);assert.ok(journal.getArtifact(artifacts[0].id).byteLength>100);
  const spa=await bound[0].invoke({url:origin+'/spa'},signal);
  assert.equal(spa.status,'completed',JSON.stringify(faults));assert.match(spa.result,/hydrated spa data/);
  const streamStart=Date.now();
  const streamSpa=await bound[0].invoke({url:origin+'/streaming-spa'},signal);
  const streamElapsed=Date.now()-streamStart;
  assert.equal(streamSpa.status,'completed',JSON.stringify(faults));
  assert.match(streamSpa.result,/streaming ready/);
  assert.ok(streamElapsed<5000,`expected streaming-spa early exit <5000ms, got ${streamElapsed}ms`);
  const deniedClick=await bound[0].invoke({url:origin+'/tabs',clickText:'发布'},signal);
  assert.equal(deniedClick.status,'denied');
  const tabRead=await bound[0].invoke({url:origin+'/tabs',clickText:'草稿箱'},signal);
  assert.equal(tabRead.status,'completed',JSON.stringify(faults));
  assert.match(tabRead.result,/draft-item-alpha/);
  const redirect=await bound[0].invoke({url:origin+'/redirect'},signal);
  assert.equal(redirect.status,'failed');assert.equal(otherCalls,0);assert.equal(writes,0);
  assert.equal(port.pendingApprovals().length,0);assert.equal(journal.outstanding().length,0);
  const owned=db.prepare('SELECT target_id FROM goal_browser_resources WHERE target_id IS NOT NULL').all().map(r=>r.target_id);
  assert.equal(owned.length,6);
  const after=(await fetch(endpoint+'/json/list').then(r=>r.json())).filter(t=>t.type==='page');
  assert.ok(baseline.every(id=>after.some(t=>t.id===id)));
  assert.ok(owned.every(id=>!after.some(t=>t.id===id)));
  assert.ok(after.every(t=>!String(t.url).startsWith(origin)&&!String(t.url).startsWith('about:blank#kith-goal-')));
  assert.equal(port.observe(attempt.id,attempt.leaseToken,'read+capture',11),true);
  assert.equal(port.confirmStopped(attempt.id,'browser tabs stopped',12),true);
});
