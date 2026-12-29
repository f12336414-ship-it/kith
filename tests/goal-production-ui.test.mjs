// Mandatory real Chromium acceptance when verify:sandbox provides KITH_GOAL_BROWSER_BIN.
// No external provider, no user data, no old scheduler, no preconfigured model catalog.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {CdpSessionClient} from '../dist/adapters/browser/cdp-session.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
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
  await stop();base=await launch();await viewport(1440,900);await cdp.send('Page.navigate',{url:base+'/index.html'});await until(()=>evaluate(`location.origin===${JSON.stringify(base)}&&document.readyState==='complete'&&(document.querySelector('.app-shell')||document.querySelector('#code'))?true:false`),'index entry did not initialize');if(await evaluate(browser.visible('#code'))){await fill('#code',sessions.issue());await click('#pair button');}await see('.app-shell:not([inert])[aria-busy=false]');await see('#btn-open-settings');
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
