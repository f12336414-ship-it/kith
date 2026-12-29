import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {startGoalApplication} from '../dist/wiring/goal-application.js';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {SecretsStore} from '../dist/adapters/secrets/secrets-store.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {createGoalEmailTestRoute} from '../dist/wiring/goal-control-plane-email.js';
import {SqliteGoalEmailIdentities} from '../dist/adapters/storage/sqlite-goal-email-identities.js';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,ms=15000)=>{const deadline=Date.now()+ms;while(Date.now()<deadline){if(await fn())return;await wait(80);}throw Error('timed out waiting for fixture');};
const fakeMail={id:'fixture-mail',label:'Fixture',email:'synthetic@example.com',provider:'custom',imapHost:'127.0.0.1',imapPort:993,imapSecure:true,smtpHost:'127.0.0.1',smtpPort:465,smtpSecure:true,isDefault:true};
test('Goal application actual paired HTTP settings, model verification and runtime selection; no retired scheduler or secret exposure',{timeout:60000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'goal-control-plane-')),workspace=join(root,'workspace'),home=join(root,'home');
  mkdirSync(workspace);mkdirSync(home);
  const original=Object.fromEntries(['HOME','KITH_PORT','KITH_GOAL_ACP_IMAGE_ID','KITH_GOAL_NATIVE_CODEX_IMAGE_ID','KITH_BROWSER_CDP_PORT'].map(k=>[k,process.env[k]]));
  process.env.HOME=home;process.env.KITH_PORT='0';delete process.env.KITH_GOAL_ACP_IMAGE_ID;delete process.env.KITH_GOAL_NATIVE_CODEX_IMAGE_ID;
  let cdpTouches=0;
  const foreignBrowser=http.createServer((req,res)=>{
    if(req.url==='/json/version'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({webSocketDebuggerUrl:'ws://127.0.0.1:'+foreignBrowser.address().port+'/devtools/browser/foreign'}));}
    else {cdpTouches++;res.end('[]');}
  });
  foreignBrowser.on('upgrade',(_req,socket)=>{cdpTouches++;socket.destroy();});
  await new Promise(r=>foreignBrowser.listen(0,'127.0.0.1',r));
  process.env.KITH_BROWSER_CDP_PORT=String(foreignBrowser.address().port);
  t.after(()=>new Promise(r=>{foreignBrowser.closeAllConnections();foreignBrowser.close(r);}));
  let app;
  const prompts=[],server=http.createServer(async(req,res)=>{
    try{
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString());
      const text=body.messages?.at(-1)?.content;
      prompts.push({model:body.model,text});
      const content=String(text).includes('You are Kith Main')?JSON.stringify({kind:'reply',text:'synthetic owner response'}):'OK';
      const base={id:'fixture',object:'chat.completion',created:1,model:body.model};
      if(body.stream){
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.write('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content},finish_reason:null}]})+'\n\n');
        res.end('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:2,total_tokens:7}})+'\n\ndata: [DONE]\n\n');
      }else res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({...base,choices:[{index:0,message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:2,total_tokens:7}}));
    }catch{res.writeHead(400).end('synthetic fixture invalid');}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await app?.close().catch(()=>{});server.closeAllConnections();await new Promise(r=>server.close(r));for(const [k,v] of Object.entries(original)){if(v===undefined)delete process.env[k];else process.env[k]=v;}rmSync(root,{recursive:true,force:true});});
  const initial=new SettingsStore(workspace),initialSecrets=new SecretsStore(workspace),orphan='EMAIL_KITH_'+'A'.repeat(32)+'_PASSWORD';
  initialSecrets.set(orphan,'historical-secret-preserve');
  const legacy={id:'legacy',name:'Historical ACP',version:1,kind:'acp',models:['historic-model'],verifiedAt:'2026-12-28',maxTasks:1,httpMcp:false,acp:{preset:'custom',customCommand:'NEVER_EXECUTE',customArgs:['hidden-payload']}};
  const unsafeUrl='https://user:SECRET-PROXY@api.invalid/v1?token=PRIVATE-URL';
  initial.update({models:{revision:7,connections:[legacy,{id:'historical-api',name:'Historical API',version:1,kind:'api',provider:'openai-compatible',models:['old'],verifiedAt:'',maxTasks:1,httpMcp:false,baseUrl:unsafeUrl}],defaults:{},workstreams:{old:{task:{connectionId:'legacy',model:'historic-model'}}}}});
  mkdirSync(join(workspace,'skills','fixture'),{recursive:true});
  writeFileSync(join(workspace,'skills','fixture','SKILL.md'),'---\nname: Fixture Skill\n---\nSynthetic instruction.');
  app=await startGoalApplication(workspace,join(root,'unused-web'));
  const origin='http://127.0.0.1:'+app.web.getPort();
  const api=async(method,url,body,headers={})=>{
    const res=await fetch(origin+url,{method,headers:{Origin:origin,...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:res.status,body:await res.json(),cookie:res.headers.get('set-cookie')};
  };
  const pair=await api('POST','/api/session/pair',{code:new WebSessions(workspace).issue()});
  assert.equal(pair.status,200);const owner={Cookie:pair.cookie.split(';')[0]},program={Authorization:'Bearer '+app.web.getAuthToken()};
  for(const [method,url,body] of [['GET','/api/settings'],['PUT','/api/settings',{}],['GET','/api/models'],['POST','/api/models/probe',{}],['GET','/api/emails'],['POST','/api/emails',{}],['GET','/api/mcps'],['PUT','/api/mcps',{}],['GET','/api/secrets'],['PUT','/api/secrets',{}],['GET','/api/channels/weixin/status'],['GET','/api/channels/qqbot/status']]){
    assert.equal((await api(method,url,body,program)).status,403,method+' '+url);
  }
  assert.equal((await api('PUT','/api/settings',{}, {...owner,Origin:'https://evil.invalid'})).status,403);
  const get=async url=>{const r=await api('GET',url,undefined,owner);assert.equal(r.status,200);return r.body;};
  const post=async(method,url,body)=>{const r=await api(method,url,body,owner);assert.equal(r.status,200,JSON.stringify(r.body));return r.body;};
  const weixinStatus=await get('/api/channels/weixin/status');
  const qqStatus=await get('/api/channels/qqbot/status');
  assert.equal(typeof weixinStatus.enabled,'boolean');
  assert.equal(typeof qqStatus.enabled,'boolean');
  let settings=await get('/api/settings'),catalog=await get('/api/models');
  assert.ok(settings.features.modelProbe);assert.equal(settings.features.oauth,false);
  assert.equal(settings.features.nativeAcpDirectory,true);assert.equal(catalog.acpApiBridge.state,'image_required');
  assert.deepEqual(catalog.acpApiBridge.compatibleProviders,['openai','openai-compatible']);
  const bridgeDenied=await post('POST','/api/models/probe',{revision:catalog.revision,name:'Unavailable bridge',kind:'api',provider:'openai-compatible',model:'fixture-model',maxTasks:1,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',requiredTransport:'acp-api'});
  assert.equal(bridgeDenied.ok,false);assert.equal(bridgeDenied.token,undefined);assert.equal(prompts.length,0);
  assert.equal(settings.settings.models.connections.length,2);
  assert.doesNotMatch(JSON.stringify([catalog,settings]),/SECRET-PROXY|PRIVATE-URL|hidden-payload/);
  assert.ok(readFileSync(join(workspace,'config','secrets.env'),'utf8').includes('historical-secret-preserve'));
  assert.equal((await api('PUT','/api/settings',{revision:'stale',persona:{assistantName:'WRONG'}},owner)).status,409);
  const site={id:'site_fixture',name:'Synthetic Site',authMode:'browser',secretPrefix:'FIXTURE_SITE',url:'https://docs.example.com/'};
  settings=await post('PUT','/api/settings',{revision:settings.revision,persona:{assistantName:'FixtureName'},sites:[...settings.settings.sites,site]});
  assert.equal(settings.settings.persona.assistantName,'FixtureName');
  assert.equal((await api('PUT','/api/settings',{revision:settings.revision,sites:[site,site]},owner)).status,400);
  assert.equal((await api('PUT','/api/settings',{revision:settings.revision,im:{telegramEnabled:true}},owner)).status,409);
  const blocked=await post('POST','/api/models/probe',{revision:catalog.revision,id:'legacy',model:'historic-model'});
  assert.equal(blocked.ok,false);assert.equal(prompts.length,0);
  const unsafe=await post('POST','/api/models/probe',{revision:catalog.revision,id:'historical-api',model:'old'});
  assert.equal(unsafe.ok,false);assert.equal(catalog.connections.find(c=>c.id==='historical-api').goalSupported,false);
  const oldChoice={connectionId:'historical-api',model:'old'};
  assert.equal((await api('PUT','/api/models/routes',{revision:catalog.revision,defaults:{chat:oldChoice,task:oldChoice},workstreams:catalog.workstreams},owner)).status,400);
  assert.equal(prompts.length,0);
  const settingsRevisionBeforeModelWrites=settings.revision;
  const probe=await post('POST','/api/models/probe',{revision:catalog.revision,name:'Fixture API',kind:'api',provider:'openai-compatible',model:'fixture-model',maxTasks:1,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'});
  assert.equal(probe.ok,true);assert.ok(probe.token);assert.equal(prompts.length,1);
  const saved=await post('POST','/api/models/connections',{token:probe.token});catalog=await get('/api/models');
  const choice={connectionId:saved.id,model:'fixture-model'};
  await post('PUT','/api/models/routes',{revision:catalog.revision,defaults:{chat:choice,task:choice},workstreams:catalog.workstreams});
  assert.deepEqual((await get('/api/models')).workstreams,initial.get().models.workstreams);
  settings=await post('PUT','/api/settings',{revision:settingsRevisionBeforeModelWrites,persona:{userName:'OwnerFixture'}});
  assert.equal(settings.settings.persona.userName,'OwnerFixture');
  assert.equal((await api('PUT','/api/settings',{revision:settingsRevisionBeforeModelWrites,persona:{userName:'STALE'}},owner)).status,409);
  const skill=await get('/api/skills?id=fixture');assert.match(skill.skill.content,/Synthetic instruction/);assert.equal(skill.skill.reviewed,false);
  const mcps=await get('/api/mcps');
  const stdio={name:'fixture-stdio',transport:'stdio',command:'MUST_NOT_LAUNCH',args:[],env:{TOKEN:'synthetic-local-secret'},allowedLanes:['task'],tags:[],riskLevel:'low',enabled:true};
  const mcp=await post('PUT','/api/mcps',{revision:mcps.revision,servers:[stdio]});
  assert.equal(mcp.availability[0].status,'unsupported');assert.doesNotMatch(JSON.stringify(mcp),/synthetic-local-secret/);
  assert.equal((await api('PUT','/api/mcps',{revision:mcps.revision,servers:[]},owner)).status,409);
  const email=await post('POST','/api/emails',{account:fakeMail,password:'synthetic-mail-credential'});
  assert.equal(email.account.maskedPassword,'******');assert.doesNotMatch(JSON.stringify(email),/synthetic-mail-credential/);
  assert.equal((await api('POST','/api/emails/test',{accountId:email.account.id,account:{...fakeMail,imapHost:'127.0.0.2'}},owner)).status,400);
  assert.equal((await api('POST','/api/emails',{account:{...fakeMail,email:'other@example.com'},password:'different-password'},owner)).status,409);
  await post('DELETE','/api/emails/'+email.account.id);
  assert.equal((await api('POST','/api/emails',{account:{...fakeMail,email:'other@example.com'},password:'different-password'},owner)).status,409);
  const fresh=await get('/api/settings');assert.equal(fresh.settings.models.defaults.chat.model,'fixture-model');
  const chat=await api('POST','/api/goal-runtime/chat',{requestId:randomUUID(),text:'Reply with the fixture only.'},owner);assert.equal(chat.status,202);
  await until(()=>prompts.some(p=>String(p.text).includes('You are Kith Main')));
  const actual=prompts.find(p=>String(p.text).includes('You are Kith Main'));
  assert.equal(actual.model,'fixture-model');assert.match(String(actual.text),/docs\.example\.com/);
  assert.match(String(actual.text),/FixtureName/);
  assert.equal(typeof app.host.chat.abortActive,'function');
  assert.equal(app.host.chat.abortActive(),false);
  assert.equal(app.host.port.isStopped(),false);
  const db=new DatabaseSync(join(workspace,'kith.db'),{readOnly:true});
  try{assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('tasks','missions','workstreams')").get().n,0);}
  finally{db.close();}
  const persistedBefore=(await get('/api/settings')).settings.sites;
  for(const ensureBrowser of [false,true]){
    const foreign=await post('POST','/api/sites/verify-browser',{ensureBrowser});
    assert.equal(foreign.browserRunning,false);
    assert.equal(cdpTouches,0,'foreign browser cookie/list endpoints must never be touched');
    assert.deepEqual((await get('/api/settings')).settings.sites,persistedBefore);
  }
  // The actual paired settings route must agree with the native dialer; do not echo proxy credentials.
  let network=await get('/api/settings');
  for(const proxyUrl of ['socks5://127.0.0.1:1080','socks5h://127.0.0.1:1080/','https://127.0.0.1:443','http://127.0.0.1:8080/']){
    network=await post('PUT','/api/settings',{revision:network.revision,network:{proxyUrl}});
    assert.equal(network.settings.network.proxyUrl,new URL(proxyUrl).href);
  }
  network=await post('PUT','/api/settings',{revision:network.revision,network:{proxyUrl:'socks5h://fixture:dummy-pass@127.0.0.1:1080'}});
  assert.equal(network.settings.network.proxyUrl,'[已隐藏]');assert.doesNotMatch(JSON.stringify(network),/dummy-pass/);
  for(const bad of ['socks4://127.0.0.1:1080','socks5h://localhost/path','socks5://localhost?x=1']){
    assert.equal((await api('PUT','/api/settings',{revision:network.revision,network:{proxyUrl:bad}},owner)).status,400);
  }
  assert.equal((await api('PUT','/api/settings',{revision:network.revision,sites:[{...site,url:'socks5://localhost:1080'}]},owner)).status,400,'SOCKS is only a proxy, not a site endpoint');
  await app.close();app=null;
  const reopened=new SettingsStore(workspace);
  assert.equal(reopened.get().persona.assistantName,'FixtureName');
  assert.equal(reopened.get().models.defaults.chat.model,'fixture-model');
  assert.equal(reopened.get().models.connections.find(c=>c.id==='legacy').acp.customCommand,'NEVER_EXECUTE');
  assert.match(readFileSync(join(workspace,'config','secrets.env'),'utf8'),/historical-secret-preserve/);
  const registry=new SqliteGoalEmailIdentities(workspace);
  assert.equal(registry.reserve({...fakeMail}),false,'retired mailbox ID cannot be reused even with its old identity');
});

test('strict saved-mail verify CAS and draft cannot use saved credentials or mark old binding',async()=>{
  const account={...fakeMail,secretKey:'EMAIL_FIXTURE_PASSWORD'},state={emails:[account],network:{proxyUrl:''}};
  let credential='old-password',marked=0,requests=[];
  const settings={get:()=>structuredClone(state)};
  const secrets={get:()=>credential};
  const binding={views:()=>[],markVerified:()=>{marked++;}};
  const email={testAccount:async input=>{requests.push(input);return {ok:true,detail:'ok',imapOk:true,smtpOk:true,latencyMs:1};}};
  const route=createGoalEmailTestRoute(settings,secrets,binding,email);
  const run=body=>route.handle({method:'POST',url:new URL('http://localhost/api/emails/test'),ownerSessionKey:'fixture-owner',readJson:async()=>body,sendJson(){}});
  await assert.rejects(run({accountId:account.id,account:{...account,imapHost:'127.0.0.2'}}),e=>e.statusCode===400);
  assert.equal(requests.length,0);
  await run({accountId:account.id,account:{...account,imapHost:'127.0.0.2'},password:'explicit-new'});
  assert.equal(requests[0].accountId,undefined);assert.equal(requests[0].password,'explicit-new');assert.equal(marked,0);
  await run({accountId:account.id});assert.deepEqual(requests[1],{accountId:account.id});assert.equal(marked,1);
  email.testAccount=async()=>{credential='rotated';return {ok:true,detail:'ok',imapOk:true,smtpOk:true,latencyMs:1};};
  await assert.rejects(run({accountId:account.id}),e=>e.statusCode===409);
  assert.equal(marked,1);
});
