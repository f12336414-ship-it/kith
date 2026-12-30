import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {openGoalDatabase} from '../dist/adapters/storage/sqlite-goal-database.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalModelSlots} from '../dist/adapters/storage/sqlite-goal-model-slots.js';
import {SqliteGoalProviderHealth} from '../dist/adapters/storage/sqlite-goal-provider-health.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {createGoalControlPlaneReader} from '../dist/adapters/storage/sqlite-goal-control-plane-read.js';
import {GoalNativeProviderRegistry} from '../dist/wiring/goal-native-provider-registry.js';
import {createGoalControlPlaneRoutes} from '../dist/wiring/goal-control-plane-wiring.js';
import {GoalAgyWebLoginManager} from '../dist/wiring/goal-agy-owner-login.js';
import {GoalNativeEgress} from '../dist/adapters/sandbox/goal-native-egress.js';
import {agyAuthorizationMetadataDigest} from '../dist/adapters/sandbox/goal-agy-qualification-protocol.js';
import {AGY_QUALIFICATION_ARTIFACTS} from '../dist/wiring/goal-native-agy-qualification.js';
import {reviewedNativeAuthVolume} from '../dist/wiring/goal-native-config.js';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
import {parseQuotaCooldownMs} from '../dist/runtime/goal-model-coordinator.js';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,why='condition',ms=5000){
  const end=Date.now()+ms;
  while(Date.now()<end){const v=await fn();if(v)return v;await wait(25);}
  throw Error('timed out: '+why);
}

const WORKER_IMAGE_ID='e'.repeat(64);
const IMAGE_ID='a'.repeat(64);
const BASE_IMAGE_ID='b'.repeat(64);
const metadataUrl='https://accounts.google.com/o/oauth2/v2/auth?client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid+email&state=test-state&code_challenge=abc&code_challenge_method=S256';

function makeBaseReview(connectionId,revision,profileId){
  const vol=reviewedNativeAuthVolume('agy',connectionId,profileId);
  const digest=agyAuthorizationMetadataDigest(metadataUrl);
  return {
    platform:'linux/arm64',
    imageId:IMAGE_ID,
    baseImageId:BASE_IMAGE_ID,
    artifactSha256:AGY_QUALIFICATION_ARTIFACTS['linux/arm64'].sha256,
    buildManifestDigest:'c'.repeat(64),
    daemonId:'daemon-fixture-1',
    reviewDigest:'d'.repeat(64),
    protocol:{imageId:IMAGE_ID,daemonId:'daemon-fixture-1',probeVolumeProfile:'1'.repeat(64),stopped:'confirmed',observation:'protocol_preflight_passed_auth_required'},
    metadata:[
      {imageId:IMAGE_ID,daemonId:'daemon-fixture-1',probeVolumeProfile:'2'.repeat(64),stopped:'confirmed',observation:'authorization_metadata_observed',authorizationMetadataDigest:digest},
      {imageId:IMAGE_ID,daemonId:'daemon-fixture-1',probeVolumeProfile:'3'.repeat(64),stopped:'confirmed',observation:'authorization_metadata_observed',authorizationMetadataDigest:digest},
    ],
    connectionId,
    connectionRevision:String(revision),
    ...(profileId?{profileId}:{}),
    freshVolumeProfile:vol.profile,
  };
}

function makeFakeDockerCli(){
  const volumes=new Map();
  const chowns=[];
  return {
    volumes,chowns,
    cli:{
      daemon:async()=>'daemon-fixture-1',
      checkImage:async img=>{if(img!==IMAGE_ID)throw Error('bad image');},
      checkAuthVolume:async vol=>{
        const saved=volumes.get(vol.name);
        if(!saved||saved.profile!==vol.profile||saved.provider!==vol.providerId)throw Error('missing volume');
      },
      command:async args=>{
        if(args[0]==='volume'&&args[1]==='ls'){
          const match=/\^([^$]+)\$/.exec(args[3]??'')?.[1];
          return match&&volumes.has(match)?match:'';
        }
        if(args[0]==='volume'&&args[1]==='create'){
          const name=args.at(-1);
          const profile=args.find(a=>a.startsWith('kith.native.profile='))?.split('=')[1];
          const provider=args.find(a=>a.startsWith('kith.native.provider='))?.split('=')[1];
          volumes.set(name,{profile,provider});
          return name;
        }
        if(args[0]==='run'&&args.some(a=>a.includes('/usr/bin/chown'))){
          chowns.push(args);
          return '';
        }
        if(args[0]==='container'&&args[1]==='ls')return '';
        return '';
      },
    },
  };
}

test('parseQuotaCooldownMs parses AGY reset durations, Chinese durations, Retry-After, and defaults safely',()=>{
  assert.equal(parseQuotaCooldownMs('⚠ Individual quota reached. Resets in 1h17m34s.'), (3600+17*60+34)*1000);
  assert.equal(parseQuotaCooldownMs('Quota exceeded. Resets in 45m.'), 45*60*1000);
  assert.equal(parseQuotaCooldownMs('配额不足，2小时30分后重置'), (2*3600+30*60)*1000);
  assert.equal(parseQuotaCooldownMs('429 Too Many Requests; Retry-After: 120'), 120_000);
  assert.equal(parseQuotaCooldownMs('Resets in 5s'), 30_000);
  assert.equal(parseQuotaCooldownMs('Resets in 99h'), 6*3600_000);
  assert.equal(parseQuotaCooldownMs('Rate limit exceeded'), 15*60_000);
});

test('Multi-account AGY creation derives exclusive volumes, prepares per-connection reviews, and validates fallback routes',async t=>{
  const workspace=fs.mkdtempSync(join(tmpdir(),'kith-multi-agy-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const settings=new SettingsStore(workspace);
  const db=openGoalDatabase(join(workspace,'kith.db'));
  t.after(()=>db.close());
  new SqliteGoalKernel(db,reduceGoalTask);
  new SqliteGoalModelSlots(db);
  const health=new SqliteGoalProviderHealth(db);
  const reader=createGoalControlPlaneReader(db,workspace);
  const firstId='agy-primary-1',firstProfile='acct_first';
  settings.update({
    models:{
      revision:2,
      connections:[{
        id:firstId,name:'AGY 主号',version:1,kind:'acp',maxTasks:1,
        models:['gemini-4-neon','gemini-4-carbon'],verifiedAt:'',httpMcp:true,
        acp:{preset:'agy',profileId:firstProfile,authMethod:''},
      }],
      defaults:{chat:{connectionId:firstId,model:'gemini-4-neon'},task:{connectionId:firstId,model:'gemini-4-neon'}},
      workstreams:{},
    },
    network:{proxyUrl:''},
  });
  fs.writeFileSync(join(workspace,'agy-qualification-review.json'),JSON.stringify(makeBaseReview(firstId,2,firstProfile)),{mode:0o600});

  // Production worker image (WORKER_IMAGE_ID) is deliberately distinct from the setup-only qualification login image (IMAGE_ID)
  const nativeProviders=new GoalNativeProviderRegistry({KITH_GOAL_NATIVE_AGY_IMAGE_ID:WORKER_IMAGE_ID});
  let refreshed=0;
  const routes=createGoalControlPlaneRoutes({
    workspace,settings,secrets:{listMasked:()=>[],modelKeys:{get:()=>undefined,set:()=>{},remove:()=>{}}},
    browsers:{get:()=>{throw Error('unused');}},email:{},emailIdentities:{reserve:()=>{},retire:()=>{},matches:()=>false},
    refresh:()=>{refreshed++;},mcp:()=>[],skillVersions:()=>[],nativeProviders,
    acpApiBridgeConfigured:false,modelStatus:()=>({configured:true,label:'AGY',status:'ok'}),
    controlPlaneRead:reader,runtimeMode:()=>'active',stopped:()=>false,
  });
  const call=async(method,path,body)=>{
    let status=0,payload;
    const ctx={
      method,url:new URL('http://127.0.0.1:3190'+path),ownerSessionKey:'owner-1',
      res:{setHeader:()=>{}},
      readJson:async()=>body??{},
      sendJson:(code,data)=>{status=code;payload=data;},
    };
    for(const r of routes){if(await r.handle(ctx))return {status,body:payload};}
    throw Error('unhandled route '+method+' '+path);
  };

  // Creating a second AGY account derives a distinct profileId and exclusive Docker volume
  const created=await call('POST','/api/models/native-connections',{
    revision:2,preset:'agy',name:'AGY 备号',maxTasks:2,models:['gemini-4-neon','claude-sonnet-5-5'],
  });
  assert.equal(created.status,200);
  assert.equal(created.body.revision,3);
  const secondId=created.body.id;
  assert.notEqual(secondId,firstId);

  // Duplicate name is rejected
  await assert.rejects(()=>call('POST','/api/models/native-connections',{
    revision:3,preset:'agy',name:'AGY 备号',maxTasks:1,models:['gemini-4-neon'],
  }),e=>e.statusCode===400);

  // Native ACP probe remains blocked (never launches host CLI)
  const probed=await call('POST','/api/models/probe',{
    revision:3,kind:'acp',preset:'agy',name:'NeverProbe',maxTasks:1,model:'gemini-4-neon',
  });
  assert.equal(probed.body.ok,false);
  assert.equal(probed.body.token,undefined);

  // Both accounts derive completely distinct Docker auth volumes
  const catalog=(await call('GET','/api/models')).body;
  const c1=catalog.connections.find(c=>c.id===firstId);
  const c2=catalog.connections.find(c=>c.id===secondId);
  assert.ok(c1&&c2);
  assert.equal(c2.verifiedAt,'');
  assert.equal(c2.isolatedLoginPreparable,true);
  assert.equal(c1.isolatedLoginPreparable,true);
  const v1=reviewedNativeAuthVolume('agy',c1.id,c1.acp.profileId);
  const v2=reviewedNativeAuthVolume('agy',c2.id,c2.acp.profileId);
  assert.notEqual(v1.name,v2.name);
  assert.notEqual(v1.profile,v2.profile);

  // GoalAgyWebLoginManager prepares isolated volume + per-connection review for account 2 using the audited qualification login image
  const docker=makeFakeDockerCli();
  t.mock.method(GoalNativeEgress.prototype,'verifyTls',async()=>{});
  const mgr=new GoalAgyWebLoginManager(workspace,settings,{cli:docker.cli,now:()=>5000});
  t.after(()=>mgr.close());
  assert.equal(mgr.canPrepare(secondId,''),true);
  assert.equal(mgr.isReady(secondId,3,c2.acp.profileId,''),false);
  const prep=await mgr.prepare(secondId);
  assert.equal(prep.ready,true);
  assert.equal(prep.volumeName,v2.name);
  assert.equal(docker.chowns.length,1);
  assert.equal(mgr.isReady(secondId,3,c2.acp.profileId,''),true);
  assert.ok(fs.existsSync(join(workspace,'agy-qualification-reviews',`${secondId}.json`)));

  // Assign fallback routes + autoFallbackOnQuota toggle
  const assigned=await call('PUT','/api/models/routes',{
    revision:3,
    defaults:{
      chat:{connectionId:firstId,model:'gemini-4-neon'},
      task:{connectionId:firstId,model:'gemini-4-neon'},
      chatFallbacks:[{connectionId:secondId,model:'gemini-4-neon'}],
      taskFallbacks:[{connectionId:secondId,model:'gemini-4-neon'}],
      autoFallbackOnQuota:true,
    },
    workstreams:{},
  });
  assert.equal(assigned.status,200);
  assert.equal(assigned.body.revision,4);

  // Removing a connection referenced as fallback is blocked
  await assert.rejects(()=>call('DELETE','/api/models/connections',{revision:4,id:secondId}),e=>e.statusCode===400);

  // Active cooldown surfaces in /api/models and can be cleared via /api/models/cooldowns/clear
  health.markQuotaExhausted({connectionId:firstId,model:'gemini-4-neon'},'Individual quota reached',Date.now()+600_000,Date.now());
  const withCooldown=(await call('GET','/api/models')).body;
  assert.ok(withCooldown.connections.find(c=>c.id===firstId).cooldownUntil);
  await call('POST','/api/models/cooldowns/clear',{connectionId:firstId});
  const afterClear=(await call('GET','/api/models')).body;
  assert.equal(afterClear.connections.find(c=>c.id===firstId).cooldownUntil,undefined);
  assert.ok(refreshed>0);
});

test('Quota auto-failover switch gates failover across planner, worker, verifier, and main chat',async t=>{
  for(const autoFallback of [false,true]){
    const workspace=fs.mkdtempSync(join(tmpdir(),`kith-failover-${autoFallback}-`));
    t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
    const pin1={connectionId:'acc-1',version:1,name:'Account 1',model:'m1',source:'default'};
    const pin2={connectionId:'acc-2',version:1,name:'Account 2',model:'m1',source:'default'};
    const model1={pin:pin1,catalogRevision:1,capacity:2};
    const model2={pin:pin2,catalogRevision:1,capacity:2};
    const seenByConn=[];
    let nowMs=10_000;
    const quotaText='⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h17m34s.';
    const host=createGoalRuntimeHost({
      workspace,
      now:()=>nowMs,
      intervalMs:30,
      model:()=>model1,
      mainModel:()=>model1,
      modelCandidates:()=>autoFallback?[model1,model2]:[model1],
      autoFallbackOnQuota:()=>autoFallback,
      modelCapacity:()=>({revision:1,connections:[{connectionId:'acc-1',connectionVersion:1,capacity:2},{connectionId:'acc-2',connectionVersion:1,capacity:2}]}),
      openModel:pin=>({
        pin,
        prompt:async(text)=>{
          seenByConn.push({conn:pin.connectionId,kind:text.includes('You are Kith Main')?'chat':text.includes('You are the Goal planner')?'plan':text.includes('Independently verify')?'verify':'worker'});
          if(pin.connectionId==='acc-1'){
            return {text:quotaText,stopReason:'end_turn',toolCalls:0,inputTokens:null,outputTokens:null};
          }
          if(text.includes('You are Kith Main')){
            return {text:JSON.stringify({kind:'reply',text:'Backup account replied OK'}),stopReason:'end_turn',toolCalls:0,inputTokens:10,outputTokens:8};
          }
          if(text.includes('You are the Goal planner')){
            return {text:JSON.stringify({tasks:[{key:'t1',objective:'compute ok',acceptance:['done'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}]}),stopReason:'end_turn',toolCalls:0,inputTokens:20,outputTokens:20};
          }
          if(text.includes('Independently verify')){
            const data=JSON.parse(text.slice(text.lastIndexOf('\n')+1));
            return {text:JSON.stringify({verdict:'accepted',summary:'ok',criteria:data.criteria.map((_,index)=>({index,passed:true,refs:[data.facts[0].ref],reason:'verified on backup'})),issues:[]}),stopReason:'end_turn',toolCalls:0,inputTokens:20,outputTokens:20};
          }
          return {text:'completed on backup account',stopReason:'end_turn',toolCalls:0,inputTokens:15,outputTokens:10};
        },
        stop:async()=>({confirmed:true,evidence:'ok'}),
      }),
    });
    t.after(async()=>{await host.close();});

    // Test 1: Main chat failover
    host.start();
    const chatReply=await host.chat.ask('req-chat-1','你好',5000);
    if(!autoFallback){
      assert.match(chatReply.reply,/配额已耗尽/);
      assert.equal(seenByConn.some(x=>x.conn==='acc-2'),false);
    }else{
      assert.equal(chatReply.reply,'Backup account replied OK');
      assert.ok(seenByConn.some(x=>x.conn==='acc-1'&&x.kind==='chat'));
      assert.ok(seenByConn.some(x=>x.conn==='acc-2'&&x.kind==='chat'));
      assert.equal(host.activeLaneSelection('chat')?.failoverActive,true);
    }

    // Clear cooldown so planner/worker/verifier also exercise fresh failover from acc-1 -> acc-2
    host.retryProvider('task');
    seenByConn.length=0;

    // Test 2: Planner -> Worker -> Verifier goal run
    host.kernel.createGoal({
      id:'goal-fo',kind:'once',title:'Failover goal',objective:'Compute ok',acceptance:['done'],
      constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null,
    });
    host.port.enqueue('goal-fo','initial','manual',nowMs);
    if(!autoFallback){
      await until(()=>host.store.blockedPlans(5).some(o=>o.goalId==='goal-fo'&&o.reason==='goal_provider_quota_or_transient'),'blocked plan without failover');
      assert.equal(seenByConn.some(x=>x.conn==='acc-2'),false);
      // Cooldown persisted in SQLite
      const cooldowns=createGoalControlPlaneReader(host.db,workspace).activeQuotaCooldowns(nowMs);
      assert.equal(cooldowns.length,1);
      assert.equal(cooldowns[0].connectionId,'acc-1');
      assert.equal(cooldowns[0].untilAt,nowMs+(3600+17*60+34)*1000);
    }else{
      await until(()=>host.port.listRuns(5).some(r=>r.goalId==='goal-fo'&&r.state==='succeeded'),'succeeded run via backup account');
      assert.ok(seenByConn.some(x=>x.conn==='acc-1'&&x.kind==='plan'));
      assert.ok(seenByConn.some(x=>x.conn==='acc-2'&&x.kind==='plan'));
      assert.ok(seenByConn.some(x=>x.conn==='acc-2'&&x.kind==='worker'));
      assert.ok(seenByConn.some(x=>x.conn==='acc-2'&&x.kind==='verify'));
      assert.equal(host.activeLaneSelection('task')?.failoverActive,true);
    }
  }
});

test('Worker hitting quota on maxAttempts=1 task fails over cleanly to backup account without failing task',async t=>{
  const workspace=fs.mkdtempSync(join(tmpdir(),'kith-worker-failover-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const pin1={connectionId:'acc-1',version:1,name:'Account 1',model:'m1',source:'default'};
  const pin2={connectionId:'acc-2',version:1,name:'Account 2',model:'m1',source:'default'};
  const model1={pin:pin1,catalogRevision:1,capacity:2};
  const model2={pin:pin2,catalogRevision:1,capacity:2};
  const calls=[];
  const host=createGoalRuntimeHost({
    workspace,
    now:()=>20_000,
    intervalMs:30,
    model:()=>model1,
    mainModel:()=>model1,
    modelCandidates:()=>[model1,model2],
    autoFallbackOnQuota:()=>true,
    modelCapacity:()=>({revision:1,connections:[{connectionId:'acc-1',connectionVersion:1,capacity:2},{connectionId:'acc-2',connectionVersion:1,capacity:2}]}),
    openModel:pin=>({
      pin,
      prompt:async(text)=>{
        const kind=text.includes('You are the Goal planner')?'plan':text.includes('Independently verify')?'verify':'worker';
        calls.push({conn:pin.connectionId,kind});
        if(kind==='plan'){
          return {text:JSON.stringify({tasks:[{key:'t1',objective:'single attempt work',acceptance:['done'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}]}),stopReason:'end_turn',toolCalls:0,inputTokens:10,outputTokens:10};
        }
        if(kind==='worker'&&pin.connectionId==='acc-1'){
          return {text:'⚠ Individual quota reached. Resets in 20m.',stopReason:'end_turn',toolCalls:0,inputTokens:null,outputTokens:null};
        }
        if(kind==='verify'){
          const data=JSON.parse(text.slice(text.lastIndexOf('\n')+1));
          return {text:JSON.stringify({verdict:'accepted',summary:'ok',criteria:data.criteria.map((_,index)=>({index,passed:true,refs:[data.facts[0].ref],reason:'ok'})),issues:[]}),stopReason:'end_turn',toolCalls:0,inputTokens:10,outputTokens:10};
        }
        return {text:'worker succeeded on backup',stopReason:'end_turn',toolCalls:0,inputTokens:12,outputTokens:8};
      },
      stop:async()=>({confirmed:true,evidence:'ok'}),
    }),
  });
  t.after(async()=>{await host.close();});
  host.start();
  host.kernel.createGoal({
    id:'goal-wfo',kind:'once',title:'Worker failover',objective:'Work once',acceptance:['done'],
    constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null,
  });
  host.port.enqueue('goal-wfo','initial','manual',20_000);
  await until(()=>host.port.listRuns(5).some(r=>r.goalId==='goal-wfo'&&r.state==='succeeded'),'worker failover run succeeded');
  assert.ok(calls.some(x=>x.conn==='acc-1'&&x.kind==='plan'));
  assert.ok(calls.some(x=>x.conn==='acc-1'&&x.kind==='worker'));
  assert.ok(calls.some(x=>x.conn==='acc-2'&&x.kind==='worker'));
  assert.ok(calls.some(x=>x.conn==='acc-2'&&x.kind==='verify'));
});
