import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {CdpSessionClient} from '../dist/adapters/browser/cdp-session.js';
import {CHAT_ATTACHMENT_LIMITS} from '../dist/contracts/chat-attachment-policy.js';
import {nativeAdapterLabel,nativeCanAssign,nativeStatusMarkup} from '../web/model-native-status.js';

const native=(adapter,detail)=>({adapter,binding:'retained',login:'unknown',model:'history_only',detail});
const agy={id:'agy-synthetic',name:'AGY 合成账号',kind:'acp',acp:{preset:'agy',profileId:'historical-synthetic'},version:1,models:['agy-history-model'],status:'已验证',verifiedAt:'2025-01-01T00:00:00.000Z',goalSupported:false,browser:false,active:[],maxTasks:1,native:native('qualification_required','AGY 隔离适配器待资格验证；重新绑定不会解决此问题。')};
const codex={...agy,id:'codex-synthetic',name:'Codex 合成配置',acp:{preset:'codex',profileId:'historical-synthetic'},models:['codex-history-model'],goalSupported:true,native:native('configured','隔离和登录仍需实际核实。')};
const apiConnection={id:'api-synthetic',name:'API 合成连接',kind:'api',provider:'openai-compatible',baseUrl:'http://127.0.0.1:9000/v1',models:['api-model'],version:1,maxTasks:1,status:'已配置',goalSupported:true,browser:false,active:[],verifiedAt:'2025-01-01T00:00:00.000Z'};
const features={oauth:false,legacyAssignments:false,modelQuotas:false,networkProbe:false,loginRequests:false,memoryService:false,toolsInspect:false,emailConnect:true};
const models={revision:1,connections:[agy,codex,apiConnection],clients:[{id:'agy',name:'Antigravity CLI',available:false,oauth:false,native:agy.native},{id:'codex',name:'Codex CLI',available:false,oauth:false,native:codex.native}],scopes:[],workstreams:{},defaults:{chat:{connectionId:agy.id,model:agy.models[0]},task:{connectionId:apiConnection.id,model:apiConnection.models[0]}}};

test('native status has independent facts; legacy timestamps never certify current execution',()=>{
  const markup=nativeStatusMarkup(agy,{history:true});
  for(const dimension of ['binding','adapter','login','model'])assert.ok(markup.includes('data-native-dimension="'+dimension+'"'));
  for(const text of ['原连接记录已保留','适配资格待验证','当前隔离账号尚未核实','历史列表 1 个','历史连接验证','不是当前隔离或登录证明','重新绑定不会解决'])assert.ok(markup.includes(text),text);
  assert.equal(nativeCanAssign(agy,agy.models[0]),false);
  assert.equal(nativeCanAssign(codex,''),false);
  assert.equal(nativeCanAssign(codex,'different-model'),false);
  assert.equal(nativeCanAssign(codex,codex.models[0]),true);
  assert.equal(nativeCanAssign({...codex,native:undefined},codex.models[0]),false);
  assert.equal(nativeAdapterLabel({native:{adapter:'unsupported'}}),'执行适配尚未接入');
  assert.notEqual(nativeAdapterLabel({native:{adapter:'image_required'}}),nativeAdapterLabel({native:{adapter:'qualification_required'}}));
  assert.ok(nativeStatusMarkup({...agy,native:{...agy.native,detail:'<img src=x onerror=alert(1)>'}}).includes('&lt;img'));
});

const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,why,ms=10000){const end=Date.now()+ms;while(Date.now()<end){const v=await fn();if(v)return v;await wait(40);}throw Error(why);}
test('actual Goal UI retains blocked synthetic AGY assignment; explicit configured ACP choice needs exact model',{skip:!process.env.KITH_GOAL_BROWSER_BIN,timeout:70000},async t=>{
  const temp=mkdtempSync(join(tmpdir(),'kith-native-ui-')),web=resolve('web'),writes=[],missing=[];
  let attachmentLimitsRequests=0;
  const data=structuredClone(models);
  const snapshot=()=>({
    mode:'active',stopped:false,eventSeq:1,goals:[],runs:[],workers:[],skills:[],incidents:[],approvals:[],scopeRequests:[],occurrences:[],
    models:{chat:{configured:false,blocked:true,label:agy.name,status:agy.native.detail,native:agy.native,modelPin:'fixed'},task:{configured:true,blocked:false,label:apiConnection.name,status:'已配置'}},
    memory:{enabled:false},sandboxCandidates:[],
  });
  const settings={settings:{network:{proxyUrl:''},persona:{},sites:[],memoryService:{}},features,revision:'synthetic-settings-1'};
  const server=http.createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://127.0.0.1').pathname;
    const json=(value,status=200)=>res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));
    if(pathname==='/api/goal-runtime')return json(snapshot());
    if(pathname==='/api/goal-runtime/events')return json({events:[],latest:1,resetRequired:false});
    if(pathname==='/api/goal-runtime/chat')return json({messages:[]});
    if(pathname==='/api/goal-runtime/chat/attachment-limits'&&req.method==='GET'){attachmentLimitsRequests++;return json(CHAT_ATTACHMENT_LIMITS);}
    if(pathname==='/api/settings')return json(settings);
    if(pathname==='/api/secrets')return json({secrets:[]});
    if(pathname==='/api/mcps')return json({servers:[],availability:[],revision:'synthetic-mcp-1'});
    if(pathname==='/api/tools')return json({cliTools:[],workspaceTools:[],skills:[]});
    if(pathname==='/api/emails')return json({accounts:[],presets:[]});
    if(pathname==='/api/models')return json(data);
    if(pathname==='/api/models/routes'&&req.method==='PUT'){
      const chunks=[];for await(const c of req)chunks.push(c);
      const body=JSON.parse(Buffer.concat(chunks).toString());writes.push(body);
      data.defaults=body.defaults;data.revision++;return json({revision:data.revision});
    }
    if(pathname.startsWith('/api/')){missing.push(pathname);return json({error:'unexpected request'},404);}
    const file=resolve(web,pathname==='/'?'goal-app.html':'.'+pathname);
    if(!file.startsWith(web+sep)){res.writeHead(404).end();return;}
    try{res.writeHead(200,{'content-type':file.endsWith('.html')?'text/html':file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'image/svg+xml'}).end(readFileSync(file));}catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(temp,{recursive:true,force:true});});
  const portServer=net.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
  const chrome=spawn(process.env.KITH_GOAL_BROWSER_BIN,['--headless=new','--no-sandbox','--disable-dev-shm-usage','--disable-gpu','--no-first-run','--disable-background-networking','--remote-debugging-address=127.0.0.1','--remote-debugging-port='+port,'--user-data-dir='+join(temp,'chrome'),'about:blank'],{stdio:'ignore'});
  t.after(async()=>{chrome.kill('SIGTERM');if(chrome.exitCode===null)await Promise.race([new Promise(r=>chrome.once('exit',r)),wait(1500)]);if(chrome.exitCode===null)chrome.kill('SIGKILL');});
  const target=await until(async()=>{try{return (await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page');}catch{return null;}},'Chromium page');
  const cdp=await CdpSessionClient.connect(target.webSocketDebuggerUrl);t.after(()=>cdp.close());
  const errors=[];cdp.onEvent('Runtime.exceptionThrown',e=>errors.push(e.exceptionDetails?.exception?.description??e.exceptionDetails?.text));
  await cdp.send('Runtime.enable');await cdp.send('Page.enable');await cdp.send('Network.enable');await cdp.send('Network.setBlockedURLs',{urls:['https://*']});
  const evalJS=async expression=>{const r=await cdp.send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;};
  const click=async selector=>{await until(()=>evalJS('!!document.querySelector('+JSON.stringify(selector)+')'),'missing '+selector);await evalJS('document.querySelector('+JSON.stringify(selector)+').click()');};
  const select=async(selector,value)=>evalJS('(()=>{const el=document.querySelector('+JSON.stringify(selector)+');el.value='+JSON.stringify(value)+';el.dispatchEvent(new Event("change",{bubbles:true}));return el.value;})()');
  const txt=(selector,fragment)=>until(()=>evalJS('document.querySelector('+JSON.stringify(selector)+')?.textContent.includes('+JSON.stringify(fragment)+')'),'missing '+fragment);
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:1365,height:900,deviceScaleFactor:1,mobile:false});
  await cdp.send('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/'});
  await txt('#chat-health','适配资格待验证');
  const expectedAccept=Object.values(CHAT_ATTACHMENT_LIMITS.mediaTypes).flat().map(ext=>'.'+ext).join(',');
  await until(()=>evalJS('document.querySelector("#chat-file-input").accept==='+JSON.stringify(expectedAccept)),'Goal composer did not consume the actual attachment policy');
  assert.equal(attachmentLimitsRequests,1,'startup loads the exact Goal attachment-limits GET once');
  await click('[data-view=workers]');await txt('#model-status','重新绑定不会解决');
  await click('#btn-open-settings');
  await txt('.model-cell[data-lane=chat]','原连接记录已保留');
  assert.equal(await evalJS('document.querySelector(".model-cell[data-lane=chat] [data-native-adapter]").dataset.nativeAdapter'),'qualification_required');
  for(const dimension of ['binding','adapter','login','model'])assert.equal(await evalJS('!!document.querySelector(\'.model-cell[data-lane=chat] [data-native-dimension="'+dimension+'"]\')'),true);
  await txt('.model-cell[data-lane=chat]','agy-history-model · 已固定，未核验');
  assert.equal(await evalJS('document.querySelector("[data-save]").disabled'),true);
  await click('.model-cell[data-lane=chat]');
  await txt('[data-native-picker]','原连接记录已保留');
  assert.equal(await evalJS('document.querySelector("#model-target").value'),agy.id);
  assert.equal(await evalJS('document.querySelector("#model-id").value'),agy.models[0]);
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
  await click('.model-cell[data-lane=task]');await select('#model-target',codex.id);
  assert.equal(await evalJS('document.querySelector("#model-id").value'),'','new Goal ACP must not silently select first historical model');
  assert.equal(await evalJS('document.querySelector("[data-apply]").disabled'),true);
  await select('#model-id',codex.models[0]);assert.equal(await evalJS('document.querySelector("[data-apply]").disabled'),false);
  await click('[data-apply]');await click('[data-save]');
  await until(()=>writes.length===1,'explicit assignment write');
  assert.deepEqual(writes[0].defaults.chat,models.defaults.chat,'other lane retains its exact old assignment');
  assert.deepEqual(writes[0].defaults.task,{connectionId:codex.id,model:codex.models[0]});
  await txt('.model-cell[data-lane=task]','已配置 · 隔离待核实');
  await cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false});
  assert.equal(await evalJS('document.documentElement.scrollWidth<=innerWidth+2'),true);
  assert.deepEqual(missing,[]);assert.deepEqual(errors,[]);
});
