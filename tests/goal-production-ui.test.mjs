// Mandatory real Chromium acceptance when verify:sandbox provides KITH_GOAL_BROWSER_BIN.
// No external provider, no user data, no old scheduler, no preconfigured model catalog.
import {test} from 'node:test';
import {verifyPairedProxySettings} from './helpers/goal-proxy-settings-ui.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CdpSessionClient} from '../dist/adapters/browser/cdp-session.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {migrateSyntheticWorkHistory} from './helpers/legacy-work-ui-fixture.mjs';
import {GoalAcpDockerCli} from '../dist/adapters/sandbox/goal-acp-docker-cli.js';
if(process.env.KITH_GOAL_REQUIRE_ONBOARDING_MATRIX==='1'){
  assert.ok(process.env.KITH_GOAL_BROWSER_BIN,'Release onboarding gate requires real Chromium');
  assert.match(process.env.KITH_GOAL_OPENCODE_IMAGE??'',/^(sha256:)?[a-f0-9]{64}$/,'Release onboarding gate requires the reviewed real OpenCode Docker image');
}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check,description,ms=12000){const limit=Date.now()+ms;let issue;while(Date.now()<limit){try{const value=await check();if(value)return value;}catch(e){issue=e;}await wait(75);}throw Error(description+(issue?': '+issue.message:''));}
function localModel(t,model,key){
  const seen=[];
  const server=http.createServer(async(req,res)=>{try{
    if(req.headers.authorization!=='Bearer '+key){res.writeHead(401,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'fixture unauthorized',type:'invalid_request_error'}}));return;}
    if(req.url?.endsWith('/models')){res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'list',data:[{id:model,object:'model'}]}));return;}
    const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString());
    const raw=body.messages?.at(-1)?.content,prompt=typeof raw==='string'?raw:JSON.stringify(raw??'');seen.push({model:body.model,prompt,authorized:true});
    let answer='OK';
    if(prompt.includes('You are Kith Main'))answer=prompt.includes('创建临时验收目标')?JSON.stringify({kind:'goal',title:'浏览器配置验收',goalKind:'once',acceptance:['marker 42'],capabilities:['goal.compute']}):JSON.stringify({kind:'reply',text:'配置验收通过'});
    else if(prompt.includes('You are the Goal planner'))answer=JSON.stringify({tasks:[{key:'check',objective:'produce marker 42',acceptance:['marker 42'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}]});
    else if(prompt.includes('Independently verify')){const d=JSON.parse(prompt.slice(prompt.lastIndexOf('\n')+1));answer=JSON.stringify({criteria:d.criteria.map((_,index)=>({index,passed:true,refs:[d.facts[0].ref],reason:'synthetic evidence'}))});}
    else if(prompt.includes('Owner Goal and current constraints:'))answer='marker 42';
    const base={id:'ui-fixture-'+seen.length,object:'chat.completion',created:1,model};
    if(body.stream){res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:answer},finish_reason:null}]})+'\n\n');res.end('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14}})+'\n\ndata: [DONE]\n\n');}
    else res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...base,choices:[{index:0,message:{role:'assistant',content:answer},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:4,total_tokens:14}}));
  }catch{res.writeHead(400).end('fixture request invalid');}});
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});return new Promise(r=>server.listen(0,'127.0.0.1',()=>r({url:'http://127.0.0.1:'+server.address().port+'/v1',seen,model})));
}
async function startBrowser(t,root){
  const listen=net.createServer();await new Promise(r=>listen.listen(0,'127.0.0.1',r));const port=listen.address().port;await new Promise(r=>listen.close(r));
  const child=spawn(process.env.KITH_GOAL_BROWSER_BIN,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port='+port,'--user-data-dir='+join(root,'chrome'),'about:blank'],{stdio:'ignore'});
  t.after(async()=>{child.kill('SIGTERM');if(child.exitCode===null)await Promise.race([new Promise(r=>child.once('exit',r)),wait(1500)]);if(child.exitCode===null)child.kill('SIGKILL');});
  const target=await until(async()=>{const r=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(800)});return (await r.json()).find(x=>x.type==='page');},'Chromium page not available',12000);
  const cdp=await CdpSessionClient.connect(target.webSocketDebuggerUrl);t.after(()=>cdp.close());
  const errors=[],notFound=[];cdp.onEvent('Runtime.exceptionThrown',e=>errors.push(e.exceptionDetails?.exception?.description??e.exceptionDetails?.text));cdp.onEvent('Network.responseReceived',e=>{if(e.response?.status===404&&e.response.url.includes('/api/'))notFound.push(e.response.url);});
  await cdp.send('Runtime.enable');await cdp.send('Page.enable');await cdp.send('Network.enable');await cdp.send('Network.setBlockedURLs',{urls:['https://*']});
  async function evaluate(code){const r=await cdp.send('Runtime.evaluate',{expression:code,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;}
  const visible=s=>`(()=>{const el=document.querySelector(${JSON.stringify(s)});return !!el&&el.getClientRects().length>0&&getComputedStyle(el).visibility!=='hidden'})()`;
  const see=async(s,ms)=>{try{return await until(()=>evaluate(visible(s)),'missing visible '+s,ms);}catch(e){let state;try{state=await evaluate(`({active:document.querySelector('.settings-tab.active')?.dataset.sec,notice:document.querySelector('#settings-dialog [role=status]')?.textContent,pane:document.querySelector('#settings-pane-content')?.innerText.slice(0,350)})`);}catch{}throw Error(e.message+' '+JSON.stringify({state,errors}));}};
  const click=async s=>{await see(s);const point=await until(async()=>{
      const hit=await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(s)});if(!el||el.disabled||el.closest('[inert]'))return null;el.scrollIntoView({block:'center',inline:'center',behavior:'instant'});const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,node=document.elementFromPoint(x,y);return node&&(node===el||el.contains(node))?{x,y}:null;})()`);
      if(!hit)return false;
      await cdp.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:hit.x,y:hit.y,button:'none',buttons:0});
      const stillReachable=await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(s)}),node=document.elementFromPoint(${hit.x},${hit.y});return !!el&&!el.disabled&&!el.closest('[inert]')&&!!node&&(node===el||el.contains(node))})()`);
      return stillReachable?hit:false;
    },'element is not mouse-reachable: '+s);
    // Only pre-press reachability can retry. Once pressed, never repeat a user action.
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',buttons:1,clickCount:1});await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x,y:point.y,button:'left',buttons:0,clickCount:1});};
  const fill=async (s,v)=>{await see(s);const tag=await evaluate(`document.querySelector(${JSON.stringify(s)}).tagName`);
    if(tag==='SELECT'){await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(s)});el.scrollIntoView({block:'center'});el.focus();el.value=${JSON.stringify(v)};el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));})()`);}
    else{await click(s);assert.equal(await evaluate(`document.activeElement===document.querySelector(${JSON.stringify(s)})`),true,'input focus '+s);await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});if(v)await cdp.send('Input.insertText',{text:v});else {await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});}}
    assert.equal(await evaluate(`document.querySelector(${JSON.stringify(s)}).value`),v,'input changed '+s);};
  const text=async(s,value)=>until(()=>evaluate(`document.querySelector(${JSON.stringify(s)})?.textContent.includes(${JSON.stringify(value)})`),'missing text '+value);
  const fetchJson=(url,opts={})=>evaluate(`fetch(${JSON.stringify(url)},${JSON.stringify(opts)}).then(async r=>({status:r.status,body:await r.json()}))`);
  const viewport=async(width,height)=>{
    await cdp.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    // CDP acknowledgement is not a guarantee that the renderer now has those dimensions.
    await until(()=>evaluate(`innerWidth===${width}&&innerHeight===${height}`),'renderer viewport not updated to '+width+'×'+height);
  };
  async function viewLayout(name,panelSelector,headingSelector){
    let latest,previous;
    const query=`(()=>{const nav=document.querySelector(${JSON.stringify('.nav-item[data-view='+name+']')}),panel=document.querySelector(${JSON.stringify(panelSelector)}),heading=panel?.querySelector(${JSON.stringify(headingSelector)});
      const rect=el=>{if(!el)return null;const r=el.getBoundingClientRect();return {top:r.top,width:r.width,height:r.height,visible:el.getClientRects().length>0&&getComputedStyle(el).visibility==='visible'};};
      return {pressed:nav?.getAttribute('aria-pressed'),hidden:panel?.hidden,active:panel?.classList.contains('active'),viewport:[innerWidth,innerHeight],panel:rect(panel),heading:rect(heading)};
    })()`;
    try{return await until(async()=>{
      latest=await evaluate(query);
      const displayed=latest.pressed==='true'&&latest.hidden===false&&latest.active&&[latest.panel,latest.heading].every(r=>r?.visible&&r.width>0&&r.height>0);
      if(!displayed){previous=undefined;return false;}
      // Observe stable rendered geometry; never wait on the acceptance thresholds themselves.
      const current=JSON.stringify(latest),stable=current===previous;
      previous=current;
      return stable?latest:false;
    },'active view did not acquire a stable layout: '+name);}catch(error){throw Error(error.message+' '+JSON.stringify(latest));}
  }
  const screenshot=async name=>{if(!process.env.KITH_UI_SCREENSHOT_DIR)return;mkdirSync(process.env.KITH_UI_SCREENSHOT_DIR,{recursive:true});const r=await cdp.send('Page.captureScreenshot',{format:'png'});writeFileSync(join(process.env.KITH_UI_SCREENSHOT_DIR,name+'.png'),Buffer.from(r.data,'base64'));};
  return {cdp,evaluate,visible,see,click,fill,text,fetchJson,viewport,viewLayout,screenshot,errors,notFound};
}

test('actual Goal homepage restores formal shell, owner settings, model changes, persona and mobile layout',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:150000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'kith-production-ui-')),workspace=join(root,'work'),home=join(root,'home');mkdirSync(workspace);mkdirSync(home);
  const chat=await localModel(t,'ui-chat-fixture','synthetic-ui-main-secret-9876'),task=await localModel(t,'ui-task-fixture','synthetic-ui-task-secret-9876');
  let processHandle,logs='';
  async function stop(){if(!processHandle||processHandle.exitCode!==null||processHandle.signalCode!==null)return;processHandle.kill('SIGTERM');await Promise.race([new Promise(r=>processHandle.once('exit',r)),wait(4000)]);if(processHandle.exitCode===null&&processHandle.signalCode===null){processHandle.kill('SIGKILL');await Promise.race([new Promise(r=>processHandle.once('exit',r)),wait(1500)]);}}
  t.after(async()=>{await stop();rmSync(root,{recursive:true,force:true});});
  async function launch(){logs='';const env={...process.env,HOME:home,KITH_WORKSPACE_DIR:workspace,KITH_PORT:'0',KITH_RUNTIME_MODE:'goal'};delete env.KITH_GOAL_ACP_IMAGE_ID;delete env.KITH_GOAL_NATIVE_CODEX_IMAGE_ID;
    processHandle=spawn(process.execPath,['dist/main.js'],{env,stdio:['ignore','pipe','pipe']});processHandle.stdout.on('data',c=>logs+=c);processHandle.stderr.on('data',c=>logs+=c);
    return until(()=>{if(processHandle.exitCode!==null)throw Error(logs);return /Goal runtime ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(logs)?.[1];},'actual Goal runtime failed to start');}
  let base=await launch();const sessions=new WebSessions(workspace,join(home,'.local','state','kith'));
  assert.ok([401,403].includes((await fetch(base+'/api/settings')).status),'unpaired settings must be denied');
  for(const endpoint of ['/api/settings','/api/models/routes','/api/secrets','/api/mcps'])assert.ok([401,403].includes((await fetch(base+endpoint,{method:'PUT',headers:{Origin:base,'Content-Type':'application/json'},body:'{}'})).status),'unpaired mutation '+endpoint);
  const browser=await startBrowser(t,root);const {cdp,evaluate,see,click,fill,text,fetchJson,viewport,viewLayout,screenshot}=browser;
  await viewport(1440,900);await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
  async function pair(){await cdp.send('Page.navigate',{url:base+'/'});await see('#code');await until(()=>evaluate("document.readyState==='complete'"),'pair form module not loaded');await fill('#code',sessions.issue());await click('#pair button');await see('.app-shell',16000);}
  // Separate display of the static shell from actual module readiness. Hold the real
  // startup module and the first real snapshot independently, just as a loaded CI host may.
  let heldModule,heldSnapshot;
  const holdStartup=cdp.onEvent('Fetch.requestPaused',e=>{
    if(e.request.url===base+'/goal-app.js'&&!heldModule)heldModule=e;
    else if(e.request.url===base+'/api/goal-runtime'&&!heldSnapshot)heldSnapshot=e;
    else void cdp.send('Fetch.continueRequest',{requestId:e.requestId});
  });
  await cdp.send('Fetch.enable',{patterns:[{urlPattern:base+'/goal-app.js',requestStage:'Request'},{urlPattern:base+'/api/goal-runtime',requestStage:'Request'}]});
  await pair();await until(()=>heldModule,'real startup module did not pause');
  await see('#goal-ui-startup');
  assert.deepEqual(await evaluate(`(()=>{const shell=document.querySelector('.app-shell'),nav=document.querySelector('.nav-item[data-view=growth]'),r=nav.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {inert:shell.inert,busy:shell.getAttribute('aria-busy'),hit:hit===nav||nav.contains(hit)}})()`),{inert:true,busy:'true',hit:false},'static shell must not expose an unbound interactive navigation');
  await cdp.send('Fetch.continueRequest',{requestId:heldModule.requestId});
  await until(()=>heldSnapshot,'initial snapshot request did not pause');
  await see('.app-shell:not([inert])[aria-busy=false]');
  assert.equal(await evaluate(browser.visible('#goal-ui-startup')),false,'handler readiness removes loading hint even while the first API is pending');
  const cookie=(await cdp.send('Network.getCookies',{urls:[base+'/']})).cookies.map(c=>c.name+'='+c.value).join('; ');assert.ok(cookie);
  assert.equal((await fetch(base+'/api/settings',{method:'PUT',headers:{Cookie:cookie,Origin:'https://untrusted.example','Content-Type':'application/json'},body:'{}'})).status,403,'cross-origin mutation denied');
  assert.equal(await evaluate("document.title"),'Kith — 长期共行的 AI 伙伴');
  await see('#btn-open-settings');await see('.nav-list .nav-item[data-view=tasks]');
  assert.ok(await evaluate("Boolean(document.querySelector('link[href=\"/styles.css\"]'))"));
  assert.equal(await evaluate("document.body.innerText.includes('目标执行候选环境')"),false);
  await viewport(2048,1060);
  // The hidden panel already contains the text “故障”; textContent alone cannot acknowledge navigation.
  assert.equal(await evaluate(browser.visible('#growth-panel')),false,'growth is initially hidden');
  // A real input action must arrive at the same active button, not merely be ACKed by CDP.
  await evaluate(`(()=>{const nav=document.querySelector('.nav-item[data-view=growth]');window.__growthPointerEvidence=[];for(const type of ['pointerdown','pointerup','click'])document.addEventListener(type,e=>{const target=e.target.closest('.nav-item');window.__growthPointerEvidence.push({type:e.type,trusted:e.isTrusted,target:target?.dataset.view,same:target===nav,viewport:[innerWidth,innerHeight]});},true);return true})()`);
  await click('.nav-item[data-view=growth]');
  await until(()=>evaluate('window.__growthPointerEvidence.length>=3'),'trusted growth mouse events did not reach the renderer');
  assert.deepEqual(await evaluate('window.__growthPointerEvidence'),['pointerdown','pointerup','click'].map(type=>({type,trusted:true,target:'growth',same:true,viewport:[2048,1060]})));
  // Navigation completed despite the outstanding first data request; let real data populate the visible view.
  assert.equal(await evaluate("document.querySelector('.nav-item[data-view=growth]').getAttribute('aria-pressed')"),'true','one trusted click navigates after handler readiness');
  await cdp.send('Fetch.continueRequest',{requestId:heldSnapshot.requestId});await cdp.send('Fetch.disable');holdStartup();
  await text('#growth-metrics','故障记录');
  const growth=await viewLayout('growth','#growth-panel','.growth-top');
  assert.deepEqual(growth.viewport,[2048,1060],'growth measured at requested desktop viewport');
  await text('#growth-panel','故障');
  assert.ok(growth.panel.top<200&&growth.panel.width>800&&growth.heading.top<200,'growth must use conventional top-aligned content, not vertically centered test page: '+JSON.stringify(growth));
  await screenshot('goal-growth-desktop');
  await click('#btn-open-settings');await see('#settings-dialog[open]');await see('#settings-root .settings-tab[data-sec=engines]');
  const labels=await evaluate("Array.from(document.querySelectorAll('#settings-root .settings-tab')).map(e=>e.innerText.trim())");
  for(const label of ['模型与连接','人设与语气','网站与账号','邮箱绑定','密钥管理','工具与插件','沙箱与观测','外观与体检'])assert.ok(labels.includes(label),label);
  await screenshot('settings-desktop-empty');
  await verifyPairedProxySettings({click,fill,see,evaluate,fetchJson,until});
  async function addConnection(item,name,key){
    await see('#settings-root [data-add]');await click('#settings-root [data-add]');await click('#settings-root [data-kind=api]');await fill('#settings-root input[name=name]',name);await fill('#settings-root select[name=provider]','openai-compatible');
    await fill('#settings-root input[name=url]',item.url);await fill('#settings-root input[name=model]',item.model);
    if(name==='合成对话模型'){await fill('#settings-root input[name=key]','synthetic-incorrect-key');await click('#settings-root form [data-test]');await until(()=>evaluate("document.querySelector('#settings-root [data-result]').classList.contains('model-alert')"),'incorrect secret not refused');assert.equal(await evaluate("document.querySelector('#settings-root form [data-save]').disabled"),true);}
    await fill('#settings-root input[name=key]',key);
    await click('#settings-root form [data-test]');await text('#settings-root [data-result]','验证成功');await click('#settings-root form [data-save]:not([disabled])');
    await until(async()=>{const r=await fetchJson('/api/models');return r.status===200&&r.body.connections.some(c=>c.name===name);},'connection was not really saved');
  }
  await addConnection(chat,'合成对话模型','synthetic-ui-main-secret-9876');await addConnection(task,'合成任务模型','synthetic-ui-task-secret-9876');
  const models=(await fetchJson('/api/models')).body;const mainId=models.connections.find(c=>c.name==='合成对话模型').id,taskId=models.connections.find(c=>c.name==='合成任务模型').id;
  assert.ok(!JSON.stringify(models).includes('synthetic-ui-main-secret-9876'));assert.ok(!JSON.stringify((await fetchJson('/api/settings')).body).includes('synthetic-ui-task-secret-9876'));
  await click('#settings-root .model-bar [data-tab=routes]');
  for(const [lane,id] of [['chat',mainId],['task',taskId]]){await click('#settings-root [data-slug=""][data-lane='+lane+']');await fill('#model-target',id);await click('#settings-root [data-apply]:not([disabled])');}
  await click('#settings-root .model-save [data-save]:not([disabled])');
  await until(async()=>{const r=(await fetchJson('/api/models')).body;return r.defaults?.chat?.connectionId===mainId&&r.defaults?.task?.connectionId===taskId;},'assigned models are not persisted');
  const stale=await fetchJson('/api/models/routes',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:models.revision-1,defaults:{chat:{connectionId:taskId,model:task.model},task:{connectionId:mainId,model:chat.model}},workstreams:{}})});assert.equal(stale.status,409,'stale assignment rejected');
  await screenshot('settings-desktop-configured');
  await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});await screenshot('settings-light');await cdp.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
  await click('#settings-root [data-sec=persona]');await fill('#set-persona-name','Kith 校验伙伴');await fill('#set-persona-user','合成用户');await fill('#set-persona-style','界面验收语气标记');await click('#persona-form button[type=submit]');
  await until(async()=>{const r=(await fetchJson('/api/settings')).body;return r.settings.persona?.stylePrompt==='界面验收语气标记';},'persona setting did not persist');
  await click('#settings-root [data-sec=sites]');await see('#add-site-form');await fill('#site-new-name','合成网站');await fill('#site-new-url','https://example.invalid/fixture');await fill('#site-new-prefix','UI_TEST_SITE');await click('#btn-add-site');
  await until(async()=>{const r=(await fetchJson('/api/settings')).body;return r.settings.sites?.some(x=>x.name==='合成网站'&&x.url.includes('example.invalid'));},'site config not saved');await text('#settings-pane-content','合成网站');
  // Hold a real backend model read, leave its owning pane, and then type into Email.
  let oldModelRequest,oldModelComplete=false;
  const unpause=cdp.onEvent('Fetch.requestPaused',e=>{if(!oldModelRequest){oldModelRequest=e;}else void cdp.send('Fetch.continueRequest',{requestId:e.requestId});});
  const complete=cdp.onEvent('Network.loadingFinished',e=>{if(e.requestId===oldModelRequest?.networkId)oldModelComplete=true;});
  await cdp.send('Fetch.enable',{patterns:[{urlPattern:base+'/api/models',requestStage:'Request'}]});
  await click('#settings-root [data-sec=engines]');await until(()=>oldModelRequest,'model pane request did not pause');
  await click('#settings-root [data-sec=emails]');await see('#add-email-form');await fill('#email-new-addr','fixture@example.invalid');await fill('#email-new-label','合成邮箱');await fill('#email-new-pwd','synthetic-ui-email-password-9876');
  if(!await evaluate(browser.visible('#email-new-imap-host')))await click('#email-adv-details > summary');
  await fill('#email-new-provider','custom');await fill('#email-new-imap-host','imap.example.invalid');await fill('#email-new-smtp-host','smtp.example.invalid');await evaluate("window.__ownedEmailForm=document.querySelector('#add-email-form');true");
  await cdp.send('Fetch.continueRequest',{requestId:oldModelRequest.requestId});await cdp.send('Fetch.disable');unpause();
  await until(()=>oldModelComplete,'old model response not received');complete();
  await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  const ownership=await evaluate("({same:window.__ownedEmailForm===document.querySelector('#add-email-form'),active:document.querySelector('.settings-tab.active')?.dataset.sec,modelPanel:!!document.querySelector('#settings-pane-content .model-bar')})");assert.deepEqual(ownership,{same:true,active:'emails',modelPanel:false},'late response must not replace active email form');
  const emailRequests=new Set(),emailStatuses=[];
  const requestUnsubscribe=cdp.onEvent('Network.requestWillBeSent',e=>{if(e.request.url===base+'/api/emails'&&e.request.method==='POST')emailRequests.add(e.requestId);});
  const responseUnsubscribe=cdp.onEvent('Network.responseReceived',e=>{if(emailRequests.has(e.requestId))emailStatuses.push(e.response.status);});
  await evaluate("window.__emailFormEvents=[];for(const type of ['submit','invalid'])document.querySelector('#add-email-form').addEventListener(type,e=>window.__emailFormEvents.push({type:e.type,id:e.target.id}),true);true");
  try{
    await click('#btn-email-save');
    await until(()=>emailStatuses.length>0,'email form did not complete a real POST');
    assert.deepEqual(emailStatuses,[200],'email binding HTTP result');
    assert.deepEqual(await evaluate('window.__emailFormEvents'),[{type:'submit',id:'add-email-form'}],'email binding is submitted exactly once with no invalid fields');
    await until(async()=>{const r=(await fetchJson('/api/emails')).body;return r.accounts?.some(x=>x.label==='合成邮箱'&&!x.lastVerifiedAt);},'unverified email config not saved');await text('#settings-pane-content','合成邮箱');
  }catch(error){
    const diagnostic=await evaluate("({events:window.__emailFormEvents,active:document.querySelector('.settings-tab.active')?.dataset.sec,formPresent:!!document.querySelector('#add-email-form'),invalid:[...(document.querySelector('#add-email-form')?.elements??[])].filter(e=>e.validity&&!e.validity.valid).map(e=>e.id)})");
    throw Error(error.message+' '+JSON.stringify({diagnostic,postRequests:emailRequests.size,statuses:emailStatuses}));
  }finally{requestUnsubscribe();responseUnsubscribe();}

  assert.ok(!JSON.stringify((await fetchJson('/api/emails')).body).includes('synthetic-ui-email-password-9876'));
  await click('#settings-root [data-sec=secrets]');await see('#secret-form');await fill('#sec-key','KITH_UI_SYNTHETIC_SECRET');await fill('#sec-val','synthetic-ui-extra-key-9876');await click('#secret-form button[type=submit]');
  await until(async()=>{const r=(await fetchJson('/api/secrets')).body;return r.secrets?.some(x=>x.key==='KITH_UI_SYNTHETIC_SECRET'&&x.configured);},'synthetic secret not saved');await text('#settings-pane-content','KITH_UI_SYNTHETIC_SECRET');assert.ok(!JSON.stringify((await fetchJson('/api/secrets')).body).includes('synthetic-ui-extra-key-9876'));
  await click('#settings-root [data-sec=mcps]');await see('#mcp-form');await fill('#mcp-name','ui-fixture-readonly');await fill('#mcp-transport','http');await fill('#mcp-url','http://127.0.0.1:9/mcp');await click('#mcp-form button[type=submit]');
  await until(async()=>{const r=(await fetchJson('/api/mcps')).body;return r.servers?.some(x=>x.name==='ui-fixture-readonly')&&r.availability?.some(x=>x.name==='ui-fixture-readonly'&&x.status==='review_required');},'new MCP config must remain awaiting review');await text('#settings-pane-content','ui-fixture-readonly');
  await click('#settings-root [data-sec=sandbox]');await see('#goal-env-status');await see('#goal-memory-config');
  await click('#settings-root [data-sec=health]');await see('#btn-run-doctor');assert.equal(await evaluate("document.querySelector('#btn-maint').disabled"),true);await click('#btn-run-doctor');await text('#settings-pane-content','Goal 运行时');
  await click('#btn-close-settings');await click('.nav-item[data-view=chat]');await fill('#chat-input','你好，检查配置');await click('#chat-form button[type=submit]');
  await until(()=>chat.seen.some(x=>x.model===chat.model&&x.prompt.includes('You are Kith Main')&&x.prompt.includes('界面验收语气标记')),'Main did not use saved model and persona');await text('#chat-history','配置验收通过');
  // Real Chromium File objects, not an injected render or mocked API. Remove previewed image
  // before sending; retained text must reach the actual selected Main model and survive restart.
  const uploadMarker='synthetic owner attachment 314159';
  await evaluate(`(()=>{const d=new DataTransfer(),png=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6U4Xf0AAAAASUVORK5CYII='),c=>c.charCodeAt(0));d.items.add(new File([png],'remove-fixture.png',{type:'image/png'}));d.items.add(new File(['${uploadMarker}'],'kept-fixture.txt',{type:'text/plain'}));d.items.add(new File([png],'kept-fixture.png',{type:'image/png'}));const i=document.querySelector('#chat-file-input');i.files=d.files;i.dispatchEvent(new Event('change'));return true;})()`);
  await see('#composer-attachments img.composer-att-thumb');await text('#composer-attachments','kept-fixture.txt');await click('#composer-attachments button[aria-label="移除附件 remove-fixture.png"]');
  assert.equal(await evaluate("document.querySelectorAll('#composer-attachments .composer-att-chip').length"),2);
  await fill('#chat-input','检查附件');await click('#chat-form button[type=submit]');
  await until(()=>chat.seen.some(x=>x.prompt.includes(uploadMarker)),'actual Main did not receive attachment bytes');
  await text('#chat-history','kept-fixture.txt');await see('#chat-history img[alt="kept-fixture.png"]');await until(()=>evaluate(`document.querySelector('#chat-history img[alt="kept-fixture.png"]').naturalWidth===1`),'persisted image did not decode');assert.equal(await evaluate("document.querySelector('#chat-history').textContent.includes('remove-fixture.png')"),false);
  const attachmentLink=await evaluate("document.querySelector('#chat-history a[href*=attachments]').getAttribute('href')");
  const attachmentPayload=await evaluate(`fetch(${JSON.stringify(attachmentLink)}).then(r=>r.text())`);assert.equal(attachmentPayload,uploadMarker);
  assert.ok([401,403].includes((await fetch(base+attachmentLink)).status),'unpaired client cannot download attachment');
  assert.equal((await fetch(base+'/api/goal-runtime/chat/attachments/00000000-0000-0000-0000-000000000000',{headers:{Cookie:cookie,Origin:base}})).status,404);
  const duplicate={requestId:'fixture-attachment-retry',text:'fixture retry chat',attachments:[{name:'retry.txt',mimeType:'text/plain',dataBase64:Buffer.from('fixture retry').toString('base64')}]};
  const resend=body=>fetchJson('/api/goal-runtime/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const firstUpload=await resend(duplicate),again=await resend(duplicate);
  assert.equal(firstUpload.status,202);assert.equal(again.status,202);assert.deepEqual(firstUpload.body.message,again.body.message);
  assert.equal((await resend({...duplicate,text:'different request payload'})).status,409);
  const historyRetry=(await fetchJson('/api/goal-runtime/chat')).body.messages.filter(m=>m.text==='fixture retry chat');
  assert.equal(historyRetry.length,1);
  await fill('#chat-input','创建临时验收目标');await click('#chat-form button[type=submit]');
  await until(async()=>{const r=(await fetchJson('/api/goal-runtime')).body;return r.runs?.some(run=>run.title==='浏览器配置验收'&&run.state==='succeeded');},'Goal not completed with configured task model',45000);
  assert.ok(task.seen.some(x=>x.model===task.model&&x.prompt.includes('You are the Goal planner')));assert.ok(task.seen.some(x=>x.model===task.model&&x.prompt.includes('Owner Goal and current constraints')));assert.ok(task.seen.every(x=>!x.prompt.includes('界面验收语气标记')),'persona leaked into Worker task');
  const recurring=await fetchJson('/api/goal-runtime/goals',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({goal:{kind:'recurring',title:'合成长期计划',objective:'synthetic manual objective',acceptance:['marker'],constraints:[],authorizationRef:null,triggerSpec:[{id:'manual',kind:'manual',overlap:'skip'}],requiredCapabilities:['goal.compute']}})});assert.equal(recurring.status,201);
  await click('.nav-item[data-view=tasks]');await see('#task-panel');await click('#task-panel [data-tab=once]');await text('#task-list','浏览器配置验收');await click('#task-panel [data-tab=recurring]');await text('#task-list','合成长期计划');await click('#task-panel [data-tab=runs]');await text('#task-list','业务目标已验收');
  await screenshot('task-desktop');await click('.nav-item[data-view=workers]');await see('#worker-panel');await text('#worker-list','综合执行');await screenshot('work-desktop');await click('.nav-item[data-view=memory]');await see('#memory-panel');await fill('#memory-search input','检查配置');await click('#memory-search button[type=submit]');await text('#memory-results','原始对话');await text('#memory-results','检查配置');await screenshot('memory-desktop');
  await viewport(390,844);assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+2'),true);await see('#btn-mobile-settings');await click('#btn-mobile-settings');await see('#settings-dialog[open]');assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+2'),true);await screenshot('settings-mobile');await click('#btn-close-settings');
  await click('#btn-open-drawer');await see('.nav-item[data-view=tasks]');await click('.nav-item[data-view=tasks]');await see('#task-panel');assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth+2'),true);await screenshot('task-mobile');
  assert.deepEqual(browser.errors,[],'browser uncaught JS errors');assert.deepEqual(browser.notFound,[],'unknown API calls in production UI');
  const db=new DatabaseSync(join(workspace,'kith.db'),{readOnly:true});assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('tasks','missions','workstreams')").get().n,0);db.close();
  await stop();base=await launch();await viewport(1440,900);await cdp.send('Page.navigate',{url:base+'/index.html'});await until(()=>evaluate(`location.origin===${JSON.stringify(base)}&&document.readyState==='complete'&&(document.querySelector('.app-shell')||document.querySelector('#code'))?true:false`),'index entry did not initialize');if(await evaluate(browser.visible('#code'))){await fill('#code',sessions.issue());await click('#pair button');}await see('.app-shell:not([inert])[aria-busy=false]');await see('#btn-open-settings');await text('#chat-history','kept-fixture.txt');assert.equal(await evaluate(`fetch(${JSON.stringify(attachmentLink)}).then(r=>r.text())`),uploadMarker);
  const after=(await fetchJson('/api/models')).body;assert.equal(after.defaults.chat.connectionId,mainId);assert.equal(after.defaults.task.connectionId,taskId);assert.equal((await fetchJson('/api/settings')).body.settings.persona.stylePrompt,'界面验收语气标记');
  // A failed module must leave a real, recoverable startup error rather than a live-looking inert shell.
  let failedStartup;
  const failedLoad=cdp.onEvent('Fetch.requestPaused',e=>{failedStartup=e;});
  await cdp.send('Fetch.enable',{patterns:[{urlPattern:base+'/goal-app.js',requestStage:'Request'}]});
  await cdp.send('Page.reload',{ignoreCache:true});await until(()=>failedStartup,'startup failure fixture not reached');
  await cdp.send('Fetch.failRequest',{requestId:failedStartup.requestId,errorReason:'Failed'});
  await see('#goal-ui-startup[role=alert]');await text('#goal-ui-startup','界面初始化失败');await see('#goal-ui-reload');
  assert.equal(await evaluate("document.querySelector('.app-shell').inert"),true,'failed initialization must not enable controls');
  await cdp.send('Fetch.disable');failedLoad();
  // Retry only via the visibly exposed reload link: no synthetic click or silent action replay.
  // A separate backend failure after handlers bind must appear in the ordinary notice, not hide behind startup.
  let failedSnapshot;
  const failInitialApi=cdp.onEvent('Fetch.requestPaused',e=>{if(!failedSnapshot)failedSnapshot=e;else void cdp.send('Fetch.continueRequest',{requestId:e.requestId});});
  await cdp.send('Fetch.enable',{patterns:[{urlPattern:base+'/api/goal-runtime',requestStage:'Request'}]});
  await click('#goal-ui-reload');await until(()=>failedSnapshot,'initial API failure fixture not reached');
  await see('.app-shell:not([inert])[aria-busy=false]');await see('#btn-open-settings');
  assert.equal(await evaluate(browser.visible('#goal-ui-startup')),false);
  await cdp.send('Fetch.fulfillRequest',{requestId:failedSnapshot.requestId,responseCode:503,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify({error:'合成启动数据暂时不可用'})).toString('base64')});
  await cdp.send('Fetch.disable');failInitialApi();
  await see('#notice');await text('#notice','合成启动数据暂时不可用');
  assert.deepEqual(browser.errors,[]);assert.deepEqual(browser.notFound,[]);
});

// Release coverage: real paired owner browser + backend, never a mock status-only
// page. No native account is opened; unqualified native providers must fail closed.
const historyAgy={id:'croa-history-fixture',name:'croa AGY 合成档案',kind:'acp',version:5,maxTasks:1,models:['historical-agy-model'],
  verifiedAt:'2025-01-01T00:00:00.000Z',httpMcp:true,acp:{preset:'agy',profileId:'history-only-fixture'}};

async function onboarding(t,{legacy=false,bridgeImage,configuredOnly=false,fakeExecution=false,prepareWorkspace}={}){
  const root=mkdtempSync(join(tmpdir(),'kith-onboarding-ui-')),workspace=join(root,'work'),home=join(root,'home'),marker=join(root,'unexpected-native-command');
  mkdirSync(workspace);mkdirSync(home);
  const choice={connectionId:historyAgy.id,model:historyAgy.models[0]};
  const saved=legacy?{revision:7,connections:[historyAgy],defaults:{chat:choice,task:choice,chatFallbacks:[choice]},workstreams:{legacy:{task:choice}}}:null;
  if(saved){mkdirSync(join(workspace,'config'));writeFileSync(join(workspace,'config','settings.json'),JSON.stringify({models:saved,memoryService:{enabled:false}}));}
  if(legacy||fakeExecution)for(const name of ['agy','antigravity','codex','gemini','claude','opencode','docker'])writeFileSync(join(root,name),'#!/bin/sh\nprintf invoked >> "'+marker+'"\nexit 1\n',{mode:0o700});
  let child,logs='',base;
  const stop=async()=>{if(!child||child.exitCode!==null||child.signalCode!==null)return;child.kill('SIGTERM');await Promise.race([new Promise(r=>child.once('exit',r)),wait(4000)]);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await Promise.race([new Promise(r=>child.once('exit',r)),wait(1500)]);}};
  t.after(async()=>{await stop();rmSync(root,{recursive:true,force:true});});
  async function launch(image=bridgeImage){
    logs='';
    const env={...process.env,HOME:home,KITH_WORKSPACE_DIR:workspace,KITH_PORT:'0',KITH_RUNTIME_MODE:'goal'};
    delete env.KITH_GOAL_ACP_IMAGE_ID;delete env.KITH_GOAL_NATIVE_CODEX_IMAGE_ID;delete env.KITH_GOAL_NATIVE_AGY_IMAGE_ID;
    if(image)env.KITH_GOAL_ACP_IMAGE_ID=image;
    if(legacy||fakeExecution)env.PATH=root+':'+process.env.PATH;
    if(legacy){env.KITH_GOAL_NATIVE_AGY_IMAGE_ID='a'.repeat(64);if(configuredOnly)env.KITH_GOAL_NATIVE_CODEX_IMAGE_ID='b'.repeat(64);}
    child=spawn(process.execPath,['dist/main.js'],{env,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',c=>logs+=c);child.stderr.on('data',c=>logs+=c);
    base=await until(()=>{if(child.exitCode!==null)throw Error(logs);return /Goal runtime ready on (http:\/\/127\.0\.0\.1:\d+)/.exec(logs)?.[1];},'onboarding actual Goal runtime failed');
    return base;
  }
  if(prepareWorkspace)await prepareWorkspace(workspace,root);
  await launch();
  const browser=await startBrowser(t,root),sessions=new WebSessions(workspace,join(home,'.local','state','kith'));
  await browser.viewport(1440,900);
  async function pair(){
    const {cdp,evaluate,see,fill,click,visible}=browser;
    await cdp.send('Page.navigate',{url:base+'/'});
    await until(()=>evaluate(`location.origin===${JSON.stringify(base)}&&document.readyState==='complete'&&(!!document.querySelector('.app-shell')||!!document.querySelector('#code'))`),'paired entry loaded');
    if(await evaluate(visible('#code'))){await fill('#code',sessions.issue());await click('#pair button');}
    await see('.app-shell:not([inert])[aria-busy=false]');
  }
  await pair();
  return {browser,workspace,saved,marker,stop,launch,pair,get base(){return base;},get logs(){return logs;}};
}

async function addViaUi(b,item,name,key,bridge=false){
  const {click,fill,text,fetchJson,see}=b;
  await click('#settings-root [data-add]');
  if(bridge){await click('#settings-root [data-kind=acp]');await see('#settings-root [data-bridge-add]:not([disabled])');await click('#settings-root [data-bridge-add]');}
  else await click('#settings-root [data-kind=api]');
  await fill('#settings-root input[name=name]',name);await fill('#settings-root select[name=provider]','openai-compatible');
  await fill('#settings-root input[name=url]',item.url);await fill('#settings-root input[name=model]',item.model);await fill('#settings-root input[name=key]',key);
  await click('#settings-root [data-test]:not([disabled])');await text('#settings-root [data-result]',bridge?'上游 API 验证成功（隔离运行尚待核实）':'验证成功');
  await click('#settings-root [data-save]:not([disabled])');
  return until(async()=>{const s=(await fetchJson('/api/models')).body;return s.connections?.find(c=>c.name===name);},'real added connection missing '+name);
}

for(const configuredOnly of [false,true])test('real Goal ACP directory keeps historical account, truthful provider status and isolated form state ('+(configuredOnly?'configured, not qualified':'image required')+')',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:75000},async t=>{
  const f=await onboarding(t,{legacy:true,configuredOnly,bridgeImage:configuredOnly?'c'.repeat(64):undefined});
  const b=f.browser,{cdp,evaluate,see,click,fill,text,fetchJson}=b;
  const catalog=(await fetchJson('/api/models')).body;
  assert.deepEqual(catalog.defaults,f.saved.defaults);assert.deepEqual(catalog.workstreams,f.saved.workstreams);
  const old=catalog.connections.find(c=>c.id===historyAgy.id);assert.equal(old.native.adapter,'qualification_required');assert.equal(old.native.login,'unknown');
  await click('#btn-open-settings');await click('#settings-root [data-add]');
  // Regression: OAuth=false is account-transition policy, not a ban on discovering ACP choices.
  await see('#settings-root [data-kind=acp]');
  assert.equal(await evaluate("document.querySelector('#settings-root [data-kind=acp]').disabled"),false,'Goal ACP directory must be openable independently of OAuth');
  await click('#settings-root [data-kind=acp]');
  assert.equal((await fetchJson('/api/settings')).body.features.nativeAcpDirectory,true);
  assert.equal(catalog.acpApiBridge.state,configuredOnly?'configured':'image_required');assert.equal(catalog.acpApiBridge.lane,'task');
  assert.deepEqual([...catalog.acpApiBridge.compatibleProviders].sort(),['openai','openai-compatible']);
  const expected={agy:'qualification_required',codex:configuredOnly?'configured':'image_required',gemini:'unsupported',claude:'unsupported',opencode:'unsupported'};
  // Every advertised provider requires an explicit QA classification; newly advertised providers cannot silently inherit another provider's result.
  assert.deepEqual(Object.fromEntries(catalog.clients.map(c=>[c.id,c.native.adapter])),expected);
  for(const [id,adapter] of Object.entries(expected)){
    const row='#settings-root [data-acp-provider='+id+']';await see(row);
    assert.equal(await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(row)});return e.dataset.nativeAdapter??e.querySelector('[data-native-adapter]')?.dataset.nativeAdapter})()`),adapter);
    assert.equal(await evaluate(`!!document.querySelector(${JSON.stringify(row+' .badge-ok')})`),false);
  }
  const directoryLocked=()=>evaluate(`(()=>{const root=document.querySelector('#settings-root');return ['[data-test]','[data-save]'].every(s=>{const e=root.querySelector(s);return !e||e.disabled||!e.getClientRects().length})&&!root.querySelector('[data-login-new],input[name=command],input[name=key],input[name=code]')})()`);
  assert.equal(await directoryLocked(),true,'directory cannot expose fake verification, login, arbitrary command or credential input');
  assert.equal(await evaluate(`(()=>{const b=document.querySelector('#settings-root [data-bridge-add]');return !!b&&!b.disabled&&b.getClientRects().length>0})()`),configuredOnly,'bridge availability must be separate from native providers');
  if(configuredOnly){
    await click('#settings-root [data-bridge-add]');await see('#settings-root select[name=provider]');
    assert.deepEqual(await evaluate("Array.from(document.querySelector('#settings-root select[name=provider]').options).map(o=>o.value).sort()"),['openai','openai-compatible']);
    await click('#settings-root [data-kind=acp]');await see('#settings-root [data-acp-provider=agy]');assert.equal(await directoryLocked(),true);
  }
  const fixture=await localModel(t,'directory-api-fixture','synthetic-directory-key');
  await click('#settings-root [data-kind=api]');
  await fill('#settings-root input[name=name]','合成 API 目录切换');await fill('#settings-root select[name=provider]','openai-compatible');
  await fill('#settings-root input[name=url]',fixture.url);await fill('#settings-root input[name=model]',fixture.model);await fill('#settings-root input[name=key]','synthetic-directory-key');
  let pending,done=false;
  const hold=cdp.onEvent('Fetch.requestPaused',e=>{if(!pending)pending=e;else void cdp.send('Fetch.continueRequest',{requestId:e.requestId});});
  const loaded=cdp.onEvent('Network.loadingFinished',e=>{if(e.requestId===pending?.networkId)done=true;});
  await cdp.send('Fetch.enable',{patterns:[{urlPattern:f.base+'/api/models/probe',requestStage:'Request'}]});
  await click('#settings-root [data-test]:not([disabled])');await until(()=>pending,'actual API validation request did not pause');
  await click('#settings-root [data-kind=acp]');await see('#settings-root [data-acp-provider=agy]');
  await cdp.send('Fetch.continueRequest',{requestId:pending.requestId});await cdp.send('Fetch.disable');hold();
  await until(()=>done,'old API validation did not complete');loaded();assert.ok(fixture.seen.length>0,'a genuine synthetic provider request had completed');
  await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
  assert.equal(await directoryLocked(),true,'a late real API probe must not enable any ACP validation or saving');
  await click('#settings-root [data-kind=api]');await see('#settings-root select[name=provider]');
  assert.equal(await evaluate("document.querySelector('#settings-root [data-save]').disabled"),true,'a new API mode must not inherit previous probe token');
  assert.ok(await evaluate("!document.querySelector('#settings-root input[name=key]')||document.querySelector('#settings-root input[name=key]').value===''"),'previous credential must not leak into a new mode');
  assert.deepEqual((await fetchJson('/api/models')).body.defaults,f.saved.defaults);
  assert.deepEqual((await fetchJson('/api/models')).body.workstreams,f.saved.workstreams);
  const denied=await fetchJson('/api/models/probe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:catalog.revision,kind:'acp',name:'not-qualified',preset:'agy',maxTasks:1,model:historyAgy.models[0]})});
  assert.equal(denied.status,200);assert.equal(denied.body.ok,false);assert.equal(denied.body.token,undefined);assert.equal(denied.body.native.adapter,'qualification_required');
  await click('#settings-root [data-back]');await click('#settings-root [data-tab=connections]');await text('article[data-id='+historyAgy.id+']','原连接记录已保留');
  const after=await fetchJson('/api/models');assert.deepEqual(after.body.defaults,f.saved.defaults);assert.deepEqual(after.body.workstreams,f.saved.workstreams);
  assert.equal(after.body.revision,f.saved.revision);assert.deepEqual(after.body.connections.map(c=>[c.id,c.version,c.verifiedAt,c.models,c.acp?.profileId]),[[historyAgy.id,historyAgy.version,historyAgy.verifiedAt,historyAgy.models,historyAgy.acp.profileId]]);
  assert.equal(existsSync(f.marker),false,'candidate or catalog inspection must not launch native CLI or Docker');
  assert.deepEqual(b.errors,[]);assert.deepEqual(b.notFound,[]);
});

test('actual bridge UI verifies only synthetic upstream, persists task-only intent and blocks when its image is removed',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:90000},async t=>{
  // An image-shaped identifier tests configured (not proven operational) state. Any actual
  // Docker/CLI command is a local sentinel, not a container or native-account test.
  const f=await onboarding(t,{bridgeImage:'d'.repeat(64),fakeExecution:true}),b=f.browser,{click,fill,see,evaluate,fetchJson}=b;
  const upstream=await localModel(t,'partial-bridge-fixture','synthetic-bridge-fixture-key');
  await click('#btn-open-settings');
  const bridge=await addViaUi(b,upstream,'明确受控 ACP 测试连接','synthetic-bridge-fixture-key',true);
  assert.equal(bridge.kind,'api');assert.equal(bridge.requiredTransport,'acp-api');
  assert.equal(bridge.acpApiBridge.state,'configured');assert.equal(bridge.acpApiBridge.required,true);
  assert.ok(upstream.seen.length>0);let catalog=(await fetchJson('/api/models')).body;
  assert.deepEqual(catalog.defaults,{},'saving must not silently assign an existing or new lane');
  const incompatible=await fetchJson('/api/models/probe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:catalog.revision,kind:'api',provider:'google',name:'incompatible',key:'synthetic-test-key',model:'not-real',requiredTransport:'acp-api',maxTasks:1})});
  assert.equal(incompatible.status,200);assert.equal(incompatible.body.ok,false);assert.equal(incompatible.body.token,undefined);
  const choice={connectionId:bridge.id,model:upstream.model};
  const main=await fetchJson('/api/models/routes',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:catalog.revision,defaults:{chat:choice},workstreams:catalog.workstreams})});
  assert.equal(main.status,400);
  await click('#settings-root [data-tab=routes]');await click('#settings-root [data-slug=""][data-lane=chat]');await see('#model-target');
  assert.equal(await evaluate(`Array.from(document.querySelector('#model-target').options).find(o=>o.value===${JSON.stringify(bridge.id)}).disabled`),true);
  await click('#settings-root [data-back]');await click('#settings-root [data-slug=""][data-lane=task]');await fill('#model-target',bridge.id);
  await click('#settings-root [data-apply]:not([disabled])');await click('#settings-root .model-save [data-save]:not([disabled])');
  await until(async()=>{catalog=(await fetchJson('/api/models')).body;return catalog.defaults?.task?.connectionId===bridge.id;},'explicit task-only assignment was not persisted');
  assert.equal(catalog.defaults.chat,undefined);
  await f.stop();const count=upstream.seen.length;await f.launch(null);await f.pair();
  catalog=(await fetchJson('/api/models')).body;
  assert.equal(catalog.connections.find(c=>c.id===bridge.id).requiredTransport,'acp-api');assert.deepEqual(catalog.defaults.task,choice);
  assert.equal(catalog.acpApiBridge.state,'image_required');assert.equal(catalog.connections.find(c=>c.id===bridge.id).goalSupported,false);
  const health=(await fetchJson('/api/goal-runtime')).body.models;assert.equal(health.task.configured,false);assert.equal(health.task.blocked,true);assert.equal(health.chat.configured,false);
  const rejected=await fetchJson('/api/models/probe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:catalog.revision,id:bridge.id,model:upstream.model})});
  assert.equal(rejected.status,200);assert.equal(rejected.body.ok,false);assert.equal(rejected.body.token,undefined);
  const goal=await fetchJson('/api/goal-runtime/goals',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({goal:{kind:'once',title:'must stay blocked',objective:'compute synthetic marker',acceptance:['marker'],constraints:[],authorizationRef:null,triggerSpec:null,requiredCapabilities:['goal.compute']}})});
  assert.equal(goal.status,201);await wait(1700);
  const snapshot=(await fetchJson('/api/goal-runtime')).body;assert.equal(snapshot.runs.some(r=>r.goalId===goal.body.goalId&&r.state==='succeeded'),false);
  assert.equal(upstream.seen.length,count,'missing bridge image must not perform a direct API call');
  const db=new DatabaseSync(join(f.workspace,'kith.db'),{readOnly:true});try{assert.equal(db.prepare("SELECT count(*) n FROM goal_sandbox_owner_routes").get().n,0);assert.equal(db.prepare("SELECT count(*) n FROM goal_attempts").get().n,0);}finally{db.close();}
  assert.deepEqual(b.errors,[]);assert.deepEqual(b.notFound,[]);
});

// Mandatory when verify-real-sandbox supplies the actual reviewed OpenCode image. This is
// specifically the UI onboarding-to-real-runtime path, not the separate preseeded ACP test.
test('actual Goal UI adds a reviewed ACP bridge connection, verifies/saves, assigns task lane, physically executes and recovers',{skip:!(process.env.KITH_GOAL_BROWSER_BIN&&process.env.KITH_GOAL_OPENCODE_IMAGE),timeout:150000},async t=>{
  const image=process.env.KITH_GOAL_OPENCODE_IMAGE,main=await localModel(t,'onboarding-main','synthetic-main-key'),task=await localModel(t,'onboarding-task','synthetic-bridge-key');
  const f=await onboarding(t,{bridgeImage:image}),b=f.browser,{click,fill,text,fetchJson}=b;
  await click('#btn-open-settings');
  const mainConnection=await addViaUi(b,main,'真实验收 Main API','synthetic-main-key');
  const taskConnection=await addViaUi(b,task,'真实验收 ACP Bridge','synthetic-bridge-key',true);
  assert.equal(taskConnection.requiredTransport,'acp-api','explicit ACP choice must persist independently of environment configuration');
  const catalog=(await fetchJson('/api/models')).body;
  const changed=await fetchJson('/api/models/routes',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:catalog.revision,defaults:{chat:{connectionId:taskConnection.id,model:task.model}},workstreams:catalog.workstreams})});
  assert.equal(changed.status,400,'task-only ACP-bridge selection cannot be converted to a Main direct API');
  await click('#settings-root [data-tab=routes]');
  for(const [lane,id] of [['chat',mainConnection.id],['task',taskConnection.id]]){await click('#settings-root [data-slug=""][data-lane='+lane+']');await fill('#model-target',id);await click('#settings-root [data-apply]:not([disabled])');}
  await click('#settings-root .model-save [data-save]:not([disabled])');
  const assignments=await until(async()=>{const r=(await fetchJson('/api/models')).body;return r.defaults.chat?.connectionId===mainConnection.id&&r.defaults.task?.connectionId===taskConnection.id?r.defaults:false;},'real lane assignments not saved');
  await click('#btn-close-settings');await click('.nav-item[data-view=chat]');
  await fill('#chat-input','你好，检查配置');await click('#chat-form button[type=submit]');await text('#chat-history','配置验收通过');
  await fill('#chat-input','创建临时验收目标');await click('#chat-form button[type=submit]');
  // Distinct planner/worker/verifier containers may progress asynchronously; never treat a stuck stage as success.
  let run,progress='',last=Date.now();const deadline=Date.now()+65000;
  while(Date.now()<deadline){
    const state=(await fetchJson('/api/goal-runtime')).body;
    run=state.runs.find(r=>r.title==='浏览器配置验收');
    if(run?.state==='succeeded'&&run.accepted)break;
    const stage=JSON.stringify([state.occurrences.map(o=>[o.goalId,o.state,o.reason]),run?.state,run?.tasks.map(t=>[t.id,t.state,t.attempts.map(a=>[a.id,a.state,a.stopped])]),run?.verifications?.map(v=>[v.id,v.state,v.reason])]);
    if(stage!==progress){progress=stage;last=Date.now();}
    if(Date.now()-last>20000)throw Error('ACP Goal stopped progressing: '+progress+' logs='+f.logs);
    await wait(100);
  }
  assert.ok(run?.state==='succeeded'&&run.accepted,'configured ACP bridge Goal did not actually succeed: '+progress);
  assert.ok(main.seen.some(c=>c.prompt.includes('You are Kith Main')&&c.model===main.model));
  assert.ok(task.seen.some(c=>c.prompt.includes('You are the Goal planner')&&c.model===task.model));
  assert.ok(task.seen.some(c=>c.prompt.includes('Owner Goal and current constraints')&&c.model===task.model));
  assert.ok(task.seen.some(c=>c.prompt.includes('Independently verify')&&c.model===task.model));
  const attempts=run.tasks.flatMap(t=>t.attempts);assert.ok(attempts.length>0);
  for(const a of attempts){assert.equal(a.stopped,true);assert.equal(a.sandbox.ref.backendId,'docker');assert.equal(a.sandbox.enforcementVerified,true);assert.equal(a.sandbox.executionStopped,true);}
  const db=new DatabaseSync(join(f.workspace,'kith.db'),{readOnly:true});let resources;
  try{
    const workers=db.prepare('SELECT * FROM goal_acp_resources').all(),aux=db.prepare('SELECT * FROM goal_aux_acp_resources').all();
    assert.equal(workers.length,attempts.length);assert.ok(aux.length>=2,'planner and verifier need physical auxiliary resources');
    resources=[...workers,...aux];
    const routes=db.prepare('SELECT * FROM goal_sandbox_owner_routes').all();
    assert.equal(routes.length,resources.length);
    for(const r of routes){assert.equal(r.backend_id,'docker');assert.equal(r.state,'stopped');assert.equal(r.enforcement_verified,1);assert.equal(r.execution_stopped,1);assert.ok(r.instance_id&&r.proof_revision);}
    for(const r of resources){assert.equal(r.image_id,image.replace(/^sha256:/,''));assert.equal(r.start_admitted,1);assert.equal(r.cleaned,1);assert.equal(r.auth_volume_json,null);assert.match(r.container_id,/^[a-f0-9]{64}$/);}
  }finally{db.close();}
  const cli=new GoalAcpDockerCli(),daemon=await cli.daemon();
  for(const r of resources){assert.equal(r.daemon_id,daemon);assert.equal(await cli.absent(r.container_id),true,'physical container stop must be independently observed');}
  await f.stop();const count=main.seen.length+task.seen.length;
  // Recover with the original image/configuration and retained selected models; do not repeat a completed Goal.
  await f.launch(image);await f.pair();assert.deepEqual((await fetchJson('/api/models')).body.defaults,assignments);
  let recovered=(await fetchJson('/api/goal-runtime')).body;assert.equal(recovered.runs.find(r=>r.id===run.id).state,'succeeded');
  await wait(1700);assert.equal(main.seen.length+task.seen.length,count,'completed Goal was replayed after restart');
  await f.stop();await f.launch(null);await f.pair();
  recovered=(await fetchJson('/api/goal-runtime')).body;
  assert.equal(recovered.runs.find(r=>r.id===run.id).state,'succeeded');assert.equal(recovered.models.task.configured,false);
  assert.equal(recovered.models.task.blocked,true,'removed bridge image must block rather than downgrade');
  const retained=(await fetchJson('/api/models')).body;assert.deepEqual(retained.defaults,assignments);
  assert.equal(retained.connections.find(c=>c.id===taskConnection.id).requiredTransport,'acp-api');assert.equal(main.seen.length+task.seen.length,count);
  assert.deepEqual(b.errors,[]);assert.deepEqual(b.notFound,[]);
});

test('migration CLI to a real paired browser: old CSDN/X desks, history and stop survive restart without new authority or work',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:100000},async t=>{
  const fixture=await onboarding(t,{fakeExecution:true,prepareWorkspace:migrateSyntheticWorkHistory});
  const {click,see,evaluate,text,fetchJson,cdp}=fixture.browser;
  const reviewPosts=[];
  const watch=cdp.onEvent('Network.requestWillBeSent',e=>{if(e.request.method==='POST'&&new URL(e.request.url).pathname.endsWith('/review-legacy'))reviewPosts.push(e.request.url);});
  t.after(watch);
  async function verify(){
    await text('#chat-history','MAIN private history only');
    assert.doesNotMatch(await evaluate("document.querySelector('#chat-history').textContent"),/CSDN work history|X work history/);
    await click('.nav-item[data-view=tasks]');await click('#tabs [data-tab=recurring]');
    const {body:state,status}=await fetchJson('/api/goal-runtime');assert.equal(status,200);assert.equal(state.mode,'active');assert.equal(state.stopped,true);
    assert.deepEqual(state.goals.map(g=>g.title).sort(),['CSDN archival desk','X archival desk']);
    assert.ok(state.goals.every(g=>g.legacy&&g.kind==='recurring'&&g.state==='paused'&&g.authorization===null));
    assert.equal(state.runs.length,0);assert.equal(state.occurrences.length,0);
    const ids={};
    for(const [site,expected,foreign] of [['CSDN','CSDN work history 480','X work history 249'],['X','X work history 249','CSDN work history 480']]){
      const goal=state.goals.find(g=>g.title===site+' archival desk');ids[site]=goal.id;
      const card='#task-list>article:has(button[data-action="legacy-history"][data-id="'+goal.id+'"])';
      await see(card);
      if(site==='X'){assert.deepEqual(goal.triggerSpec.map(t=>t.kind),['manual']);await text(card,'迁移后暂无已核实的自动触发');}
      assert.equal(await evaluate("document.querySelector("+JSON.stringify(card+" .card-head strong")+").textContent"),goal.title);
      assert.equal(await evaluate("document.querySelector("+JSON.stringify(card+" .card-head [data-status=paused]")+")!==null"),true);
      await click(card+' details:has(>button[data-action=legacy-history])>summary');
      if(site==='X'){
        // An owner may click review before opening the raw history. This is a
        // read-only intake for untranslatable evidence, not a doomed POST/model call.
        await click(card+' button[data-action=goal-review-legacy]');await see(card+' [data-legacy-review-block]');
        assert.equal(await evaluate("document.querySelector("+JSON.stringify(card+' button[data-action=goal-review-legacy]')+")===null"),true);
      }else await click(card+' button[data-action=legacy-history]');
      await text(card,expected);
      assert.doesNotMatch(await evaluate("document.querySelector("+JSON.stringify(card)+").textContent"),new RegExp(foreign+'|MAIN private history only'));
      const reviewed=await fetchJson('/api/goal-runtime/legacy-history/'+encodeURIComponent(goal.id));
      assert.equal(reviewed.status,200);assert.equal(reviewed.body.unmappedTriggerCount,1);
      const coverage=reviewed.body.metadata.triggerCoverage;
      const summary=card+' [data-legacy-trigger-summary]';
      await see(summary);const rendered=await evaluate("document.querySelector("+JSON.stringify(summary)+").innerText");
      if(site==='X'){
        assert.ok(coverage.some(r=>r.details.event_type==='x.new.post'&&r.disposition==='untranslated'&&r.reason==='event_source_filter_and_cursor_unverified'));
        assert.match(rendered,/x\.new\.post/);assert.match(rendered,/未转换/);assert.match(rendered,/来源、筛选条件和读取位置尚未核实/);
      }else{
        assert.deepEqual([...new Set(coverage.map(r=>r.disposition))].sort(),['inactive','mapped','untranslated']);
        assert.match(rendered,/已转换/);assert.match(rendered,/09:00/);assert.match(rendered,/Asia\/Shanghai/);
        assert.match(rendered,/原已停用/);assert.match(rendered,/csdn\.retired/);assert.match(rendered,/csdn\.feed\.change/);assert.match(rendered,/未转换/);
        await see(card+' [data-legacy-review-block]');
      }
      const messages=card+' article.meta>details';
      const originals=await evaluate("Array.from(document.querySelectorAll("+JSON.stringify(messages+">pre")+")).map(n=>n.textContent)");
      assert.deepEqual(originals,site==='X'?[expected]:['CSDN cold archive 613',expected]);
      // Detached, hidden detail text is not enough. Open each original by real input and see its <pre>.
      for(let i=0;i<originals.length;i++){
        const item=card+' article.meta:nth-of-type('+(i+1)+')>details';
        await click(item+'>summary');await see(item+'>pre');
      }
      if(site==='CSDN'){
        assert.ok(goal.triggerSpec.some(tr=>tr.kind==='daily'&&tr.scheduleLocalTime==='09:00'&&tr.scheduleTimeZone==='Asia/Shanghai'));
        const receipt=card+' div.meta>details:has(>pre)';
        await click(receipt+'>summary');await see(receipt+'>pre');await text(receipt+'>pre','CSDN receipt 173');
      }
    }
    return ids;
  }
  const ids=await verify();await fixture.stop();await fixture.launch();await fixture.pair();
  assert.deepEqual(await verify(),ids);
  const db=new DatabaseSync(join(fixture.workspace,'kith.db'),{readOnly:true});
  try{for(const table of ['goal_authorizations','goal_runs','goal_attempts','goal_occurrences','goal_action_intents'])
    assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,0,table);
  }finally{db.close();}
  assert.deepEqual(reviewPosts,[],'unsupported original event never entered the model-backed review API');
  assert.equal(existsSync(fixture.marker),false,'no host CLI or native account used');assert.deepEqual(fixture.browser.errors,[]);assert.deepEqual(fixture.browser.notFound,[]);
});
