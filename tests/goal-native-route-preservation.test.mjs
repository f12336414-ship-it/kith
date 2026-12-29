import {test} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {startGoalApplication} from '../dist/wiring/goal-application.js';
import {CdpSessionClient} from '../dist/adapters/browser/cdp-session.js';
const agy={id:'agy-synthetic',name:'AGY 合成账号',kind:'acp',acp:{preset:'agy',profileId:'historical-synthetic'},version:3,models:['agy-history-model','other-historical-model'],verifiedAt:'2025-01-01T00:00:00.000Z',httpMcp:true,maxTasks:1};
const apiConnection={id:'api-synthetic',name:'API 合成连接',kind:'api',provider:'openai-compatible',baseUrl:'http://127.0.0.1:9/v1',models:['api-model'],version:1,maxTasks:1,verifiedAt:'2025-01-01T00:00:00.000Z',httpMcp:false};
const newChoice={connectionId:apiConnection.id,model:apiConnection.models[0]},agyChoice={connectionId:agy.id,model:agy.models[0]};
const cases=[
  {label:'fixed historical AGY pin',chat:agyChoice,pin:'fixed',browser:true},
  {label:'unavailable historical AGY pin',chat:{connectionId:agy.id,model:'historical-missing-model'},pin:'unavailable',browser:true},
  {label:'deleted historical connection',chat:{connectionId:'old-missing-id',model:'old-model'},pin:null,browser:false},
  {label:'unassigned historical chat lane',chat:undefined,pin:'fixed',browser:false},
];

const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,why,ms=10000){const end=Date.now()+ms;while(Date.now()<end){const v=await fn();if(v)return v;await wait(40);}throw Error(why);}
for(const scenario of cases)test('actual paired Goal route preserves '+scenario.label,{timeout:70000},async t=>{
  const temp=mkdtempSync(join(tmpdir(),'kith-native-ui-')),web=resolve('web'),writes=[],missing=[];
  const workspace=join(temp,'workspace'),home=join(temp,'home'),marker=join(temp,'unexpected-native-launch');
  mkdirSync(workspace);mkdirSync(home);
  const envkeys=['HOME','PATH','KITH_PORT','KITH_GOAL_ACP_IMAGE_ID','KITH_GOAL_NATIVE_CODEX_IMAGE_ID','KITH_GOAL_NATIVE_AGY_IMAGE_ID'];
  const prev=Object.fromEntries(envkeys.map(k=>[k,process.env[k]]));
  for(const cmd of ['agy','antigravity','codex','docker'])writeFileSync(join(temp,cmd),'#!/bin/sh\nprintf invoked >> '+marker+'\nexit 1\n',{mode:0o700});
  process.env.HOME=home;process.env.PATH=temp+':'+(prev.PATH??'');process.env.KITH_PORT='0';
  delete process.env.KITH_GOAL_ACP_IMAGE_ID;delete process.env.KITH_GOAL_NATIVE_CODEX_IMAGE_ID;process.env.KITH_GOAL_NATIVE_AGY_IMAGE_ID='a'.repeat(64);
  const saved=new SettingsStore(workspace).update({models:{revision:7,connections:[agy,apiConnection],
    defaults:{...(scenario.chat===undefined?{}:{chat:scenario.chat}),task:agyChoice,chatFallbacks:[agyChoice]},workstreams:{old:{task:agyChoice}}}}).models;
  let app;
  t.after(async()=>{await app?.close();for(const [k,v] of Object.entries(prev)){if(v===undefined)delete process.env[k];else process.env[k]=v;}rmSync(temp,{recursive:true,force:true});});
  app=await startGoalApplication(workspace,web);
  const origin='http://127.0.0.1:'+app.web.getPort();
  const paired=await fetch(origin+'/api/session/pair',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({code:new WebSessions(workspace).issue()})});
  assert.equal(paired.status,200);const cookie=paired.headers.get('set-cookie').split(';')[0],eq=cookie.indexOf('=');
  const route=(defaults,workstreams=saved.workstreams)=>({revision:saved.revision,defaults,workstreams});
  const put=async(body,header=cookie)=>fetch(origin+'/api/models/routes',{method:'PUT',headers:{Origin:origin,'Content-Type':'application/json',Cookie:header},body:JSON.stringify(body)});
  const current=()=>new SettingsStore(workspace).get().models;
  const verifySaved=()=>{const after=current();assert.equal(after.revision,saved.revision+1);assert.deepEqual(after.defaults.chat,saved.defaults.chat);assert.equal(Object.hasOwn(after.defaults,'chat'),Object.hasOwn(saved.defaults,'chat'));assert.deepEqual(after.defaults.task,newChoice);assert.deepEqual(after.defaults.chatFallbacks,saved.defaults.chatFallbacks);assert.deepEqual(after.workstreams,saved.workstreams);assert.deepEqual(after.connections,saved.connections);assert.equal(existsSync(marker),false,'candidate must never launch a CLI or Docker');};
  const get=async path=>{const r=await fetch(origin+path,{headers:{Cookie:cookie}});assert.equal(r.status,200,path);return r.json();};
  const verifyHealth=async()=>{if(!scenario.chat)return;const m=(await get('/api/goal-runtime')).models.chat;assert.equal(m.configured,false,'historical pin must still be blocked');if(scenario.pin){assert.equal(m.blocked,true);assert.equal(m.modelPin,scenario.pin);assert.equal(m.native.adapter,'qualification_required');}};
  const catalog=await get('/api/models'),context=await get('/api/goal-runtime'),ss=await get('/api/settings');
  const native=catalog.connections.find(c=>c.id===agy.id).native;
  assert.equal(native.adapter,'qualification_required');assert.equal(native.protocolPreflight.state,'historical_initialize_passed');assert.equal(native.protocolPreflight.sessionNew,'authentication_required');
  assert.equal(native.login,'unknown');assert.equal(native.binding,'retained');assert.equal(native.model,'history_only');assert.equal(catalog.connections.find(c=>c.id===agy.id).goalSupported,false);
  assert.deepEqual(catalog.defaults,saved.defaults);assert.deepEqual(catalog.workstreams,saved.workstreams);
  const expectLane=(lane,pin)=>{const m=context.models[lane];assert.equal(m.configured,false);assert.equal(m.blocked,true);assert.equal(m.native.adapter,'qualification_required');assert.equal(m.modelPin,pin);};
  expectLane('task','fixed');if(scenario.pin)expectLane('chat',scenario.pin);
  assert.equal(ss.authStatus.authorized,false);
  for(const defaults of [{...saved.defaults,chat:{connectionId:agy.id,model:agy.models[1]}},{...saved.defaults,task:{...newChoice,model:'not-in-saved-list'}},{...saved.defaults,task:null},{...saved.defaults,task:newChoice,chatFallbacks:[newChoice]}]){
    assert.equal((await put(route(defaults))).status,400);assert.deepEqual(current(),saved);
  }
  assert.equal((await put(route({...saved.defaults,task:newChoice},{old:{task:newChoice}}))).status,400);
  assert.ok([401,403].includes((await put(route({task:newChoice}),'')).status));
  assert.deepEqual(current(),saved);assert.equal(existsSync(marker),false);
  const noOp=await put(route(saved.defaults));assert.equal(noOp.status,200);assert.deepEqual(await noOp.json(),{revision:saved.revision});assert.deepEqual(current(),saved);
  if(!scenario.browser||!process.env.KITH_GOAL_BROWSER_BIN){
    // The paired HTTP portion runs without Chromium. Browser-enabled CI covers both AGY pin cases.
    if(scenario.browser)t.diagnostic('Chromium not configured; paired HTTP fixture only');
    const body=route(scenario.chat===undefined?{task:newChoice}:{chat:scenario.chat,task:newChoice});
    const response=await put(body);assert.equal(response.status,200,await response.text());verifySaved();await verifyHealth();return;
  }
  const portServer=net.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
  const chrome=spawn(process.env.KITH_GOAL_BROWSER_BIN,['--headless=new','--no-sandbox','--use-mock-keychain','--disable-dev-shm-usage','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port='+port,'--user-data-dir='+join(temp,'chrome'),'about:blank'],{stdio:'ignore'});
  t.after(async()=>{chrome.kill('SIGTERM');if(chrome.exitCode===null)await Promise.race([new Promise(r=>chrome.once('exit',r)),wait(1500)]);if(chrome.exitCode===null)chrome.kill('SIGKILL');});
  const target=await until(async()=>{try{return (await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page');}catch{return null;}},'Chromium page');
  const cdp=await CdpSessionClient.connect(target.webSocketDebuggerUrl);t.after(()=>cdp.close());
  const errors=[];cdp.onEvent('Runtime.exceptionThrown',e=>errors.push(e.exceptionDetails?.exception?.description??e.exceptionDetails?.text));
  await cdp.send('Runtime.enable');await cdp.send('Page.enable');await cdp.send('Network.enable');await cdp.send('Network.setBlockedURLs',{urls:['https://*']});
  const evalJS=async expression=>{const r=await cdp.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
  const click=async selector=>{
    const point=await until(()=>evalJS(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el||el.disabled||!el.getClientRects().length)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,node=document.elementFromPoint(x,y);return node&&(node===el||el.contains(node))?{x,y}:null;})()`),'mouse target '+selector);
    await cdp.send('Input.dispatchMouseEvent',{type:'mousePressed',x:point.x,y:point.y,button:'left',buttons:1,clickCount:1});
    await cdp.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:point.x,y:point.y,button:'left',buttons:0,clickCount:1});
  };
  const select=async(selector,value)=>evalJS('(()=>{const el=document.querySelector('+JSON.stringify(selector)+');el.value='+JSON.stringify(value)+';el.dispatchEvent(new Event("change",{bubbles:true}));return el.value;})()');
  const txt=(selector,fragment)=>until(()=>evalJS(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});return !!e&&e.getClientRects().length>0&&e.textContent.includes(${JSON.stringify(fragment)})})()`),'missing visible '+fragment);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1365,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.send('Network.setCookie',{name:cookie.slice(0,eq),value:cookie.slice(eq+1),url:origin,httpOnly:true});
  cdp.onEvent('Network.requestWillBeSent',e=>{if(e.request.method!=='GET'&&e.request.url.startsWith(origin+'/api/'))writes.push(e.request);});
  const routeResults=[];cdp.onEvent('Network.responseReceived',e=>{if(e.response.url.endsWith('/api/models/routes'))routeResults.push(e.response.status);if(e.response.status===404&&e.response.url.includes('/api/'))missing.push(e.response.url);});
  await cdp.send('Page.navigate',{url:origin+'/'});
  await txt('#chat-health','适配资格待验证');
  await click('#btn-open-settings');
  await txt('.model-cell[data-lane=chat]','原连接记录已保留');
  assert.equal(await evalJS('document.querySelector(".model-cell[data-lane=chat] [data-native-adapter]").dataset.nativeAdapter'),'qualification_required');
  for(const dimension of ['binding','adapter','login','model'])assert.equal(await evalJS('!!document.querySelector(\'.model-cell[data-lane=chat] [data-native-dimension="'+dimension+'"]\')'),true);
  await txt('.model-cell[data-lane=chat]',scenario.pin==='unavailable'?'historical-missing-model 不在已保存列表中':'agy-history-model · 已固定，未核验');
  assert.equal(await evalJS('document.querySelector("[data-save]").disabled'),true);
  await click('.model-cell[data-lane=chat]');
  await txt('[data-native-picker]','原连接记录已保留');
  assert.equal(await evalJS('document.querySelector("#model-target").value'),agy.id);
  assert.equal(await evalJS('document.querySelector("#model-id").value'),scenario.pin==='unavailable'?'':agy.models[0]);
  assert.equal(await evalJS('document.querySelector("[data-apply]").disabled'),true,'unsupported connection cannot be used for new assignment');
  await click('[data-back]');
  await click('[data-tab=connections]');await txt('article[data-id=agy-synthetic]','历史连接验证');
  const card='article[data-id=agy-synthetic]';
  await txt(card,'当前隔离账号尚未核实');await txt(card,'不是当前隔离或登录证明');
  assert.equal(await evalJS('!!document.querySelector('+JSON.stringify(card+' .badge-ok')+')'),false,'historical verifiedAt must not create a green verification badge');
  assert.equal(await evalJS('document.querySelector('+JSON.stringify(card+' [data-test]')+').disabled'),true);
  assert.equal(await evalJS('document.querySelector('+JSON.stringify(card+' [data-remove]')+').disabled'),true,'current assigned connection retained');
  await click('[data-sec=sandbox]');await txt('#goal-env-status','适配资格待验证');
  assert.equal(await evalJS('document.querySelectorAll("#goal-env-status .status-banner")[0].classList.contains("ok")'),false);
  await click('[data-sec=engines]');await txt('.model-cell[data-lane=chat]','适配资格待验证');
  assert.equal(writes.length,0,'opening/reading blocked connection must not change any assignment');
  await click('.model-cell[data-lane=task]');await txt('[data-native-picker]','原连接记录已保留');await select('#model-target',apiConnection.id);
  assert.equal(await evalJS('document.querySelector("#model-id").value'),apiConnection.models[0]);
  assert.equal(await evalJS('document.querySelector("[data-apply]").disabled'),false);
  await click('[data-apply]');assert.equal(await evalJS('document.querySelector("[data-save]").disabled'),false);
  await click('[data-save]');await until(()=>routeResults.length>0,'real assignment request');
  assert.deepEqual(routeResults,[200]);await txt('.model-cell[data-lane=task]',apiConnection.name);verifySaved();await verifyHealth();
  assert.equal(writes.length,1);
  assert.equal(existsSync(marker),false,'candidate must not launch any CLI or Docker');
  assert.deepEqual(missing,[]);assert.deepEqual(errors,[]);
});
