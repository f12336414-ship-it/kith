import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {GoalNativeProviderRegistry} from '../dist/wiring/goal-native-provider-registry.js';
import {nativeCodexConfig,reviewedNativeAuthVolume} from '../dist/wiring/goal-native-config.js';
import {dockerSandboxProfileRef} from '../dist/wiring/goal-sandbox-backend-wiring.js';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {startGoalApplication} from '../dist/wiring/goal-application.js';

const image='a'.repeat(64);
function acp(preset,id=preset){
  return {id,name:id,kind:'acp',version:3,models:Array.from({length:8},(_,i)=>'historical-'+i),maxTasks:1,
    verifiedAt:'2026-12-28T00:00:00Z',httpMcp:true,acp:{preset,profileId:'fixture-account'}};
}
test('Native registry preserves exact Codex launch identity and never qualifies a candidate from configuration',()=>{
  const codex=acp('codex'),agy=acp('agy','fixture-croa'),custom=acp('custom');
  const known=new GoalNativeProviderRegistry({KITH_GOAL_NATIVE_CODEX_IMAGE_ID:'sha256:'+image,KITH_GOAL_NATIVE_AGY_IMAGE_ID:image});
  const proxy='http://127.0.0.1:8001';
  const previous={kind:'native-codex',config:nativeCodexConfig(image,codex.id,codex.acp.profileId,proxy)};
  assert.deepEqual(known.profile(codex,proxy),previous);
  assert.deepEqual(dockerSandboxProfileRef(known.profile(codex,proxy)),dockerSandboxProfileRef(previous));
  assert.equal(known.connectionStatus(codex).adapter,'configured');
  assert.equal(known.connectionStatus(codex).login,'unknown');
  assert.equal(known.connectionStatus(agy).adapter,'configured');
  assert.equal(known.connectionStatus(agy).model,'history_only');
  assert.equal(known.connectionStatus(agy).binding,'retained');
  const agyProfile=known.profile(agy,proxy);
  assert.equal(agyProfile?.kind,'native-acp');
  assert.equal(agyProfile.config.policy.providerId,'agy');
  assert.equal(agyProfile.config.policy.requiredMode,'default');
  assert.deepEqual(agyProfile.config.policy.gatewayEncodings,['mcp_double_underscore']);
  assert.deepEqual(agyProfile.config.volume,reviewedNativeAuthVolume('agy',agy.id,agy.acp.profileId));
  assert.equal(known.profiles([agy,codex,custom],proxy).length,2);
  assert.equal(known.profile(custom),null);
  assert.equal(known.adapter('unknown-provider').adapter,'unsupported');
  assert.equal(known.adapter('toString').adapter,'unsupported');
  assert.equal(known.connectionStatus({...codex,id:''}).adapter,'invalid_binding');
  assert.equal(known.connectionStatus({...agy,models:[]}).model,'not_checked');
  const unconfigured=new GoalNativeProviderRegistry({});
  assert.equal(unconfigured.adapter('codex').adapter,'image_required');
  assert.equal(unconfigured.profile(codex),null);
  assert.equal(unconfigured.adapter('agy').adapter,'image_required');
  assert.equal(unconfigured.profile(agy),null);
  assert.throws(()=>new GoalNativeProviderRegistry({KITH_GOAL_NATIVE_CODEX_IMAGE_ID:'latest'}),/Invalid reviewed native Codex image identity/);
  assert.throws(()=>new GoalNativeProviderRegistry({KITH_GOAL_NATIVE_AGY_IMAGE_ID:'anything'}),/Invalid reviewed native AGY image identity/);
});
test('Historical AGY binding survives actual Goal application and retry/probe/assignment without native launch',{timeout:30000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'goal-native-registry-http-')),workspace=join(root,'workspace'),home=join(root,'home');
  const marker=join(root,'unexpected-launch');
  mkdirSync(workspace);mkdirSync(home);
  const envKeys=['HOME','PATH','KITH_PORT','KITH_GOAL_ACP_IMAGE_ID','KITH_GOAL_NATIVE_CODEX_IMAGE_ID','KITH_GOAL_NATIVE_AGY_IMAGE_ID'];
  const previousEnv=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));
  for(const command of ['agy','antigravity','codex','docker']){
    writeFileSync(join(root,command),'#!/bin/sh\nprintf launched >> "'+marker+'"\nexit 1\n',{mode:0o700});
  }
  process.env.HOME=home;
  process.env.PATH=root+':'+(previousEnv.PATH??'');
  process.env.KITH_PORT='0';
  delete process.env.KITH_GOAL_ACP_IMAGE_ID;
  delete process.env.KITH_GOAL_NATIVE_CODEX_IMAGE_ID;
  delete process.env.KITH_GOAL_NATIVE_AGY_IMAGE_ID;
  let app;
  t.after(async()=>{
    await app?.close().catch(()=>{});
    for(const [k,v] of Object.entries(previousEnv)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    rmSync(root,{recursive:true,force:true});
  });
  const historical=acp('agy','fixture-croa'),codex=acp('codex'),unavailable=acp('custom');
  const choice={connectionId:historical.id,model:historical.models[0]};
  const initial={revision:7,connections:[historical,codex,unavailable],defaults:{chat:choice,task:choice},workstreams:{old:{task:choice}}};
  new SettingsStore(workspace).update({models:initial});
  const saved=new SettingsStore(workspace).get().models;
  const open=async()=>{
    app=await startGoalApplication(workspace,join(root,'unused-web'));
    const origin='http://127.0.0.1:'+app.web.getPort();
    const request=async(method,url,body,headers={})=>{
      const r=await fetch(origin+url,{method,headers:{Origin:origin,...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},
        ...(body===undefined?{}:{body:JSON.stringify(body)})});
      return {status:r.status,body:await r.json(),cookie:r.headers.get('set-cookie')};
    };
    const paired=await request('POST','/api/session/pair',{code:new WebSessions(workspace).issue()});
    assert.equal(paired.status,200);
    const owner={Cookie:paired.cookie.split(';')[0]},program={Authorization:'Bearer '+app.web.getAuthToken()};
    assert.equal((await request('GET','/api/models',undefined,program)).status,403);
    return (method,url,body)=>request(method,url,body,owner);
  };
  const assertViews=async api=>{
    const catalog=await api('GET','/api/models');
    assert.equal(catalog.status,200);
    const c=catalog.body.connections.find(c=>c.id===historical.id);
    assert.equal(c.version,historical.version);assert.equal(c.verifiedAt,historical.verifiedAt);
    assert.deepEqual(c.models,historical.models);assert.equal(c.acp.profileId,historical.acp.profileId);
    assert.equal(c.native.adapter,'image_required');assert.equal(c.native.binding,'retained');
    assert.equal(c.native.login,'unknown');assert.equal(c.native.model,'history_only');assert.equal(c.goalSupported,false);
    assert.equal(catalog.body.connections.find(c=>c.id==='codex').native.adapter,'image_required');
    assert.equal(catalog.body.connections.find(c=>c.id==='custom').native.adapter,'unsupported');
    assert.deepEqual(catalog.body.defaults,saved.defaults);
    const client=catalog.body.clients.find(c=>c.id==='agy');
    assert.equal(client.native.adapter,'image_required');assert.equal(client.oauth,false);assert.equal(client.available,false);
    const dashboard=await api('GET','/api/goal-runtime');
    assert.equal(dashboard.status,200);
    for(const lane of ['chat','task']){
      const health=dashboard.body.models[lane];
      assert.equal(health.configured,false);assert.equal(health.blocked,true);
      assert.equal(health.native.adapter,'image_required');assert.equal(health.modelPin,'fixed');
      assert.match(health.status,/隔离镜像尚未配置/);
    }
    const doctor=await api('GET','/api/doctor');
    assert.equal(doctor.status,200);
    assert.equal(doctor.body.checks.find(c=>c.id==='chat-model').ok,false);
    assert.equal(doctor.body.checks.find(c=>c.id==='task-model').ok,false);
    const settings=await api('GET','/api/settings');
    assert.equal(settings.body.authStatus.authorized,false);
    assert.equal(settings.body.authStatus.native.adapter,'image_required');
    return catalog.body;
  };
  let api=await open();
  const catalog=await assertViews(api);
  const probe=await api('POST','/api/models/probe',{revision:catalog.revision,id:historical.id,model:historical.models[0]});
  assert.equal(probe.status,200);assert.equal(probe.body.ok,false);
  assert.equal(probe.body.native.adapter,'image_required');assert.equal(probe.body.token,undefined);
  const draft=await api('POST','/api/models/probe',{revision:catalog.revision,name:'new-fixture',kind:'acp',preset:'agy',model:'unsupported',maxTasks:1});
  assert.equal(draft.status,200);assert.equal(draft.body.ok,false);assert.equal(draft.body.native.adapter,'image_required');
  assert.equal(draft.body.native.binding,undefined);
  const change=await api('PUT','/api/models/routes',{revision:catalog.revision,defaults:{chat:{...choice,model:historical.models[1]},task:choice},workstreams:catalog.workstreams});
  assert.equal(change.status,400);
  for(const lane of ['chat','task']){
    const retry=await api('POST','/api/goal-runtime/models/retry',{lane});
    assert.equal(retry.status,409);assert.equal(retry.body.accepted,false);
  }
  const submit=await api('POST','/api/goal-runtime/chat',{requestId:randomUUID(),text:'Synthetic blocked provider fixture'});
  assert.equal(submit.status,202);
  await new Promise(r=>setTimeout(r,700));
  assert.equal(existsSync(marker),false);
  const db=new DatabaseSync(join(workspace,'kith.db'),{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) n FROM goal_aux_model_slots').get().n,0);}
  finally{db.close();}
  assert.deepEqual(new SettingsStore(workspace).get().models,saved);
  await app.close();app=null;
  api=await open();
  await assertViews(api);
  assert.deepEqual(new SettingsStore(workspace).get().models,saved);
  assert.equal(existsSync(marker),false);
});
