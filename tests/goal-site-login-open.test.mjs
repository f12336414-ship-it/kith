import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {SecretsStore} from '../dist/adapters/secrets/secrets-store.js';
import {GoalNativeProviderRegistry} from '../dist/wiring/goal-native-provider-registry.js';
import {createGoalControlPlaneRoutes} from '../dist/wiring/goal-control-plane-wiring.js';
import {HttpError} from '../dist/adapters/channels/web-http.js';

function makeContext(pathname,method,body,ownerSessionKey='owner-1'){
  let status=0,payload=null;
  const headers={};
  const ctx={
    url:new URL('http://127.0.0.1:3190'+pathname),
    method,
    ownerSessionKey,
    authenticated:Boolean(ownerSessionKey),
    readJson:async()=>body??{},
    res:{setHeader:(k,v)=>{headers[k]=v;}},
    sendJson:(s,p)=>{status=s;payload=p;},
  };
  return {ctx,get:()=>({status,payload,headers})};
}

test('POST /api/sites/open enforces owner auth, validates siteId, calls openUrlForLogin and surfaces launch failures',async t=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-site-open-'));
  t.after(()=>fs.rmSync(ws,{recursive:true,force:true}));
  const settings=new SettingsStore(ws);
  const secrets=new SecretsStore(ws);
  settings.update({
    sites:[{id:'csdn',name:'CSDN',url:'https://mp.csdn.net/',authMode:'browser',secretPrefix:'CSDN'}],
  });
  const opened=[];
  let nextResult={launched:true,alreadyRunning:false,cdpUrl:'http://127.0.0.1:9222',targetId:'tab-1',message:'ok'};
  const browsers={
    get:name=>({
      openUrlForLogin:async url=>{opened.push({name,url});return nextResult;},
    }),
  };
  const routes=createGoalControlPlaneRoutes({
    workspace:ws,settings,secrets,browsers,
    email:{},emailIdentities:{reserve:()=>{},retire:()=>{},matches:()=>true},
    refresh:()=>{},mcp:()=>[],skillVersions:()=>[],
    nativeProviders:new GoalNativeProviderRegistry({}),
    acpApiBridgeConfigured:false,
    modelStatus:()=>({configured:true,label:'m',status:'ok'}),
    runtimeMode:()=>'active',stopped:()=>false,
  });
  const basic=routes[0];

  // Unauthenticated request rejected with 403.
  const unauth=makeContext('/api/sites/open','POST',{siteId:'csdn'},null);
  await assert.rejects(()=>basic.handle(unauth.ctx),err=>err instanceof HttpError&&err.statusCode===403);

  // Unknown siteId rejected with 404.
  const missing=makeContext('/api/sites/open','POST',{siteId:'unknown-site'});
  await assert.rejects(()=>basic.handle(missing.ctx),err=>err instanceof HttpError&&err.statusCode===404);

  // Configured site invokes openUrlForLogin on default profile and returns 200.
  const ok=makeContext('/api/sites/open','POST',{siteId:'csdn'});
  assert.equal(await basic.handle(ok.ctx),true);
  assert.equal(ok.get().status,200);
  assert.equal(ok.get().payload.ok,true);
  assert.equal(ok.get().payload.launched,true);
  assert.equal(ok.get().payload.siteId,'csdn');
  assert.equal(ok.get().payload.url,'https://mp.csdn.net/');
  assert.deepEqual(opened,[{name:'',url:'https://mp.csdn.net/'}]);

  // Launch failure surfaces 409 with diagnostic message.
  nextResult={launched:false,alreadyRunning:false,cdpUrl:'http://127.0.0.1:9222',message:'浏览器路由未核实'};
  const fail=makeContext('/api/sites/open','POST',{siteId:'csdn'});
  await assert.rejects(()=>basic.handle(fail.ctx),err=>err instanceof HttpError&&err.statusCode===409&&err.message.includes('浏览器路由未核实'));
});
