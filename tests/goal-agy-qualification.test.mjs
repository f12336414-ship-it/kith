import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {agyArtifact,agyQualificationPlan,newAgyProtocolProbeVolume,AGY_LOGIN_HOSTS,AGY_CONSUMER_MODEL_HOSTS} from '../dist/wiring/goal-native-agy-qualification.js';
import {GoalNativeProviderRegistry} from '../dist/wiring/goal-native-provider-registry.js';
import {reviewedNativeAuthVolume} from '../dist/wiring/goal-native-config.js';
import {copyVerifiedArchive,prepareAgyContext} from '../scripts/prepare-goal-native-agy.mjs';
import {agyInitializePassed,agyAuthenticationRequired,agyAuthorizationUrl,agyAuthorizationCode,parseAgyQualificationEvent} from '../dist/adapters/sandbox/goal-agy-qualification-protocol.js';
import {GoalNativeEgress} from '../dist/adapters/sandbox/goal-native-egress.js';
import {GoalAgyQualificationController,UNQUALIFIED_AGY_AUTHORITY} from '../dist/wiring/goal-agy-qualification-controller.js';
import {SqliteGoalAgyQualificationResources} from '../dist/adapters/storage/sqlite-goal-agy-qualification.js';
import {GoalAcpDockerSandbox} from '../dist/adapters/sandbox/goal-acp-docker-sandbox.js';
import {encodeRelayFrame,RelayFrameDecoder} from '../dist/adapters/sandbox/goal-acp-relay-frame.js';

const image='a'.repeat(64),account=reviewedNativeAuthVolume('agy','fixture-account','historical-profile');
const authUrl='https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic-client&redirect_uri=urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob';
const code='synthetic_code_ONLY';
const protocol={kind:'protocol',state:'initialize_passed_auth_required'};
const authPresent={kind:'login_status',state:'local_auth_present'};
const approved={reviewedImage:i=>i===image,authorizeLogin:async()=>true,reviewAuthorizationUrl:url=>url===authUrl};
const signal=()=>new AbortController().signal;

test('AGY plan pins official platforms and separates OAuth-only, consumer model and unverified domains; registry stays disabled',()=>{
  const p=agyQualificationPlan('linux/arm64','fixture-account','historical-profile');
  assert.equal(p.artifact.sha256,'857296f25ea145a2f435690a67bb9b5ffabcf1d6d9841be3d03a3a0cd0b25a69');
  assert.equal(agyArtifact('linux/amd64').sha256,'5d27b2b25f8a142815bf412d9a0bbde5e0cba4839f04616e6032f142b190736a');
  assert.throws(()=>agyArtifact('darwin/arm64'));
  assert.throws(()=>agyArtifact('toString'));
  assert.equal(p.productionReady,false);assert.equal(p.login.actualLoginAllowed,false);
  assert.deepEqual(p.candidateVolume,account);
  assert.ok(AGY_LOGIN_HOSTS.every(h=>/^(?:accounts\.google\.com|antigravity\.google|[a-z0-9-]+\.googleapis\.com)$/.test(h)&&!h.includes('*')&&h!=='storage.googleapis.com'));
  assert.ok(['oauth2.googleapis.com','daily-cloudcode-pa.googleapis.com','businessaicode.googleapis.com'].every(h=>AGY_LOGIN_HOSTS.includes(h)));
  assert.equal(newAgyProtocolProbeVolume().providerId,'agy-qualification-probe');
  assert.notDeepEqual(newAgyProtocolProbeVolume(),account);
  assert.equal(new GoalNativeProviderRegistry({}).adapter('agy').adapter,'image_required');
  const reviewedProfile=new GoalNativeProviderRegistry({KITH_GOAL_NATIVE_AGY_IMAGE_ID:image}).profile({kind:'acp',id:'fixture-account',acp:{preset:'agy',profileId:'historical-profile'}});
  assert.equal(reviewedProfile?.kind,'native-acp');
  assert.deepEqual(reviewedProfile.config.volume,account);
});
test('offline archive copy checks the exact bytes, no overwrite, symlink or spoofed pinned archive',async t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'agy-offline-fixture-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const input=join(dir,'synthetic.bin'),out=join(dir,'out'),bad=join(dir,'bad');
  fs.writeFileSync(input,'synthetic only');
  const digest=createHash('sha256').update('synthetic only').digest('hex');
  assert.equal(await copyVerifiedArchive(input,out,digest),14);
  assert.equal(fs.readFileSync(out,'utf8'),'synthetic only');
  await assert.rejects(copyVerifiedArchive(input,out,digest));
  assert.equal(fs.readFileSync(out,'utf8'),'synthetic only');
  await assert.rejects(copyVerifiedArchive(input,bad,'f'.repeat(64)),/integrity mismatch/);
  assert.equal(fs.existsSync(bad),false);
  const link=join(dir,'link');fs.symlinkSync(input,link);
  await assert.rejects(copyVerifiedArchive(link,bad,digest));assert.equal(fs.existsSync(bad),false);
  await assert.rejects(copyVerifiedArchive(input,bad,digest,3));
  const context=join(dir,'new-context');
  await assert.rejects(prepareAgyContext({archive:input,destination:context,platform:'linux/arm64',baseImageId:image}),/integrity mismatch/);
  assert.equal(fs.existsSync(context),false,'failed official check cannot leave a build-ready directory');
});
test('strict protocol evidence and authorization URL/code framing do not prove readiness or pass arbitrary inputs',()=>{
  const init={jsonrpc:'2.0',id:1,result:{protocolVersion:1,agentInfo:{name:'Antigravity ACP Server',version:'1.6.2'},
    agentCapabilities:{mcpCapabilities:{http:true}},authMethods:[{id:'oauth-personal'}]}};
  assert.ok(agyInitializePassed(init));
  assert.equal(agyInitializePassed({...init,result:{...init.result,agentInfo:{...init.result.agentInfo,version:'unreviewed'}}}),false);
  assert.ok(agyAuthenticationRequired({jsonrpc:'2.0',id:2,error:{code:-32000}}));
  assert.equal(agyAuthenticationRequired({jsonrpc:'2.0',id:2,result:{sessionId:'not-expected'},error:{code:-32000}}),false);
  assert.equal(agyAuthorizationUrl(authUrl),authUrl);
  assert.equal(agyAuthorizationUrl(authUrl+'&redirect_uri=https%3A%2F%2Fevil.invalid'),null);
  assert.equal(agyAuthorizationUrl('https://accounts.google.com.evil.invalid/o/oauth2/v2/auth?client_id=x&redirect_uri=y'),null);
  assert.equal(agyAuthorizationCode('synthetic_code\nrun'),null);
  assert.equal(agyAuthorizationCode(code),code);
  assert.deepEqual(parseAgyQualificationEvent(JSON.stringify(protocol)),protocol);
  assert.equal(parseAgyQualificationEvent('{"kind":"protocol","state":"ready"}'),null);
  assert.equal(parseAgyQualificationEvent('{"kind":"login_status","state":"local_auth_present","token":"SECRET"}'),null);
});

function fakeCli(events){
  const state={exists:false,mode:null,created:0,attached:0,ownerChecks:0,removeAllowed:true,codeSent:null,commands:0};
  let output;
  const emit=event=>output.enqueue(encodeRelayFrame({kind:1,id:0,body:Buffer.from(JSON.stringify(event)+'\n')}));
  const cli={
    daemon:async()=> 'fixture-daemon',checkImage:async()=>{},checkAuthVolume:async()=>{},
    create:async(name,resource,img,attempt,volume,mode)=>{
      state.mode=mode;state.volume=structuredClone(volume);state.created++;state.exists=true;
      state.identity={name,resource,img,attempt};state.containerId=createHash('sha256').update('fixture-container:'+state.created).digest('hex');return state.containerId;
    },
    find:async()=>state.exists?state.containerId:null,
    owned:async(id,resource,attempt,img,name,volume)=>{
      state.ownerChecks++;
      return id===state.containerId&&state.exists&&JSON.stringify({name,resource,img,attempt})===JSON.stringify(state.identity)&&JSON.stringify(volume)===JSON.stringify(state.volume);
    },
    absent:async()=>!state.exists,
    command:async()=>{state.commands++;if(state.removeAllowed)state.exists=false;return '';},
    attach:(_id,stop)=>{
      state.attached++;
      const reader=new ReadableStream({start(c){output=c;for(const event of events)emit(event);}});
      const parser=new RelayFrameDecoder();
      const writer=new WritableStream({write(bytes){
        for(const f of parser.push(bytes)){
          assert.equal(f.kind,1);const input=JSON.parse(f.body.toString());assert.equal(input.kind,'authorization_code');
          state.codeSent=input.code;emit(authPresent);
        }
      }});
      return {readable:reader,writable:writer,exited:new Promise(()=>{}),cwd:'/work',mcpServers:[],authMethod:'',diagnostic:()=>'',stop:async()=>{await stop();try{output.close();}catch{}}};
    },
  };
  return {cli,state};
}
const active=a=>a.taskId==='qualification:'+a.id&&a.leaseToken===a.id;
function controller(t,events,authority=approved,file=':memory:'){
  const db=new DatabaseSync(file),resources=new SqliteGoalAgyQualificationResources(db,active),{cli,state}=fakeCli(events);
  t.after(()=>{try{db.close();}catch{}});
  return {db,resources,cli,state,controller:new GoalAgyQualificationController({cli,resources,authority})};
}
test('real controller authority is closed; synthetic protocol probe is network/model-free and uses a distinct volume',async t=>{
  const f=controller(t,[protocol],UNQUALIFIED_AGY_AUTHORITY);
  let result=await f.controller.run({stage:'login',imageId:image,volume:account,signal:signal(),ownerCode:async()=>code});
  assert.equal(result.reason,'unreviewed_image');assert.equal(f.state.created,0);
  const qualified=new GoalAgyQualificationController({cli:f.cli,resources:f.resources,authority:approved});
  result=await qualified.run({stage:'selftest',imageId:image,volume:account,signal:signal()});
  assert.equal(result.reason,'unreviewed_image');assert.equal(f.state.created,0,'account volume cannot be mounted for protocol probe');
  const volume=newAgyProtocolProbeVolume();
  result=await qualified.run({stage:'selftest',imageId:image,volume,signal:signal()});
  assert.equal(result.observation,'protocol_preflight_passed_auth_required');assert.equal(result.stopped,'confirmed');assert.equal(result.productionReady,false);
  assert.equal(f.state.mode,'selftest');assert.deepEqual(f.state.volume,volume);assert.equal(f.state.codeSent,null);
  assert.equal(f.resources.outstanding().length,0);
});
test('synthetic owner decision and reviewed client/redirect are required, single paste never becomes execution readiness',async t=>{
  const f=controller(t,[{kind:'authorization_url',url:authUrl}],{...approved,authorizeLogin:async()=>false});
  let asks=0;
  const request={stage:'login',imageId:image,volume:account,signal:signal(),ownerCode:async url=>{asks++;assert.equal(url,authUrl);return code;}};
  let result=await f.controller.run(request);
  assert.equal(result.reason,'owner_authorization_required');assert.equal(f.state.created,0);assert.equal(asks,0);
  const rejected=new GoalAgyQualificationController({cli:f.cli,resources:f.resources,authority:{...approved,reviewAuthorizationUrl:()=>false}});
  result=await rejected.run(request);
  assert.equal(result.observation,'none');assert.equal(result.stopped,'confirmed');assert.equal(asks,0);
  const accepted=new GoalAgyQualificationController({cli:f.cli,resources:f.resources,authority:approved});
  result=await accepted.run(request);
  assert.equal(result.observation,'local_auth_present');assert.equal(result.productionReady,false);assert.equal(result.stopped,'confirmed');
  assert.equal(asks,1);assert.equal(f.state.codeSent,code);assert.equal(f.state.mode,'login');
  assert.equal(f.resources.outstanding().length,0);
});
test('qualification SQLite lease survives unverified stop/reopen and blocks a second same-volume launch',async t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'agy-qualification-lease-')),file=join(dir,'state.sqlite');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=controller(t,[authPresent],approved,file);
  f.state.removeAllowed=false;
  const req={stage:'login',imageId:image,volume:account,signal:signal(),ownerCode:async()=>code};
  let result=await f.controller.run(req);
  assert.equal(result.stopped,'unverified');assert.equal(result.observation,'none');assert.equal(result.productionReady,false);
  assert.equal(f.resources.outstanding().length,1);assert.equal(f.resources.outstanding()[0].startAdmitted,true);
  const db=new DatabaseSync(file),reopened=new SqliteGoalAgyQualificationResources(db,active);
  try{
    const next=new GoalAgyQualificationController({cli:f.cli,resources:reopened,authority:approved});
    result=await next.run(req);
    assert.equal(result.observation,'none');assert.equal(f.state.created,1,'lease prevents another credential-backed setup container');
    assert.equal(reopened.recoveryCandidates().length,0,'the original host is still alive');
    // The first synthetic controller is no longer running. Independently verify physical stop.
    f.state.removeAllowed=true;
    const sandbox=new GoalAcpDockerSandbox(reopened,f.cli);
    assert.ok(await sandbox.reclaim(reopened.outstanding()[0]));
    assert.equal(reopened.outstanding().length,0);
    result=await next.run(req);
    assert.equal(result.observation,'local_auth_present');assert.equal(result.stopped,'confirmed');
    assert.equal(result.productionReady,false);
  }finally{db.close();}
});

import {agyAuthorizationMetadataDigest} from '../dist/adapters/sandbox/goal-agy-qualification-protocol.js';
import {SqliteGoalAgyOwnerTickets} from '../dist/adapters/storage/sqlite-goal-agy-owner-ticket.js';
import {agyOwnerLoginScope,runAgyOwnerLogin,extractAgyAuthorizationCode,GoalAgyWebLoginManager} from '../dist/wiring/goal-agy-owner-login.js';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {createGoalControlPlaneRoutes} from '../dist/wiring/goal-control-plane-wiring.js';

const metadataUrl=authUrl+'&response_type=code&scope=synthetic_scope&state=transient_state&code_challenge=one-time_challenge';
const metadataDigest=agyAuthorizationMetadataDigest(metadataUrl);
test('credential-free OAuth metadata excludes only designated transient values and binds stable request parameters',async t=>{
  assert.match(metadataDigest,/^[a-f0-9]{64}$/);
  assert.equal(agyAuthorizationMetadataDigest(metadataUrl.replace('transient_state','next_state').replace('one-time_challenge','next_challenge')),metadataDigest);
  for(const altered of [metadataUrl.replace('synthetic-client','different-client'),metadataUrl.replace('synthetic_scope','different_scope'),
    metadataUrl.replace('urn%3Aietf%3Awg%3Aoauth%3A2.0%3Aoob','https%3A%2F%2Fother.invalid')])assert.notEqual(agyAuthorizationMetadataDigest(altered),metadataDigest);
  for(const invalid of [metadataUrl+'&state=second',metadataUrl+'&access_token=synthetic_secret',metadataUrl.replace('response_type=code','response_type=token'),authUrl])assert.equal(agyAuthorizationMetadataDigest(invalid),null);
  const f=controller(t,[{kind:'authorization_url',url:metadataUrl}],{...approved,authorizeLogin:async()=>{assert.fail('metadata must not authorize login');},reviewAuthorizationUrl:()=>{assert.fail('metadata must not expose live URL');}});
  let result=await f.controller.run({stage:'authorization_metadata',imageId:image,volume:account,signal:signal()});
  assert.equal(result.reason,'unreviewed_image');assert.equal(f.state.created,0);
  result=await f.controller.run({stage:'authorization_metadata',imageId:image,volume:newAgyProtocolProbeVolume(),signal:signal(),ownerCode:async()=>{assert.fail('metadata must not ask for code');}});
  assert.equal(result.observation,'authorization_metadata_observed');assert.equal(result.authorizationMetadataDigest,metadataDigest);
  assert.equal(result.stopped,'confirmed');assert.equal(result.productionReady,false);assert.equal(f.state.codeSent,null);
  assert.ok(!JSON.stringify(result).includes('transient_state'));
  f.state.removeAllowed=false;
  result=await f.controller.run({stage:'authorization_metadata',imageId:image,volume:newAgyProtocolProbeVolume(),signal:signal()});
  assert.equal(result.stopped,'unverified');assert.equal(result.authorizationMetadataDigest,undefined,'unproved stop cannot supply reviewed digest');
});

function reviewedLogin(){
  const receipt=observation=>({imageId:image,daemonId:'fixture-daemon',probeVolumeProfile:newAgyProtocolProbeVolume().profile,stopped:'confirmed',observation,
    ...(observation==='authorization_metadata_observed'?{authorizationMetadataDigest:metadataDigest}:{})});
  return {platform:'linux/arm64',imageId:image,baseImageId:'b'.repeat(64),artifactSha256:agyArtifact('linux/arm64').sha256,buildManifestDigest:'c'.repeat(64),
    daemonId:'fixture-daemon',reviewDigest:'d'.repeat(64),protocol:receipt('protocol_preflight_passed_auth_required'),
    metadata:[receipt('authorization_metadata_observed'),receipt('authorization_metadata_observed')],
    connectionId:'fixture-account',connectionRevision:'fixture-revision',profileId:'historical-profile',freshVolumeProfile:account.profile};
}
test('reviewed login scope requires independent same-image daemon stopped probes and never trusts a caller URL alone',()=>{
  const r=reviewedLogin(),scope=agyOwnerLoginScope(r,'');assert.match(scope,/^[a-f0-9]{64}$/);
  assert.equal(agyOwnerLoginScope({...r,metadata:[r.metadata[0],r.metadata[0]]},''),null);
  assert.equal(agyOwnerLoginScope({...r,metadata:[r.metadata[0],{...r.metadata[1],authorizationMetadataDigest:'e'.repeat(64)}]},''),null);
  assert.equal(agyOwnerLoginScope({...r,protocol:{...r.protocol,stopped:'unverified'}},''),null);
  assert.equal(agyOwnerLoginScope({...r,protocol:{...r.protocol,daemonId:'other'}},''),null);
  assert.equal(agyOwnerLoginScope({...r,connectionId:'different'},''),null);
  assert.equal(agyOwnerLoginScope(r,undefined),null,'no implicit direct route');
  assert.equal(agyOwnerLoginScope(r,'bad://example.org'),null);
  assert.notEqual(scope,agyOwnerLoginScope(r,'socks5h://127.0.0.1:1080'));
  assert.notEqual(agyOwnerLoginScope(r,'socks5://u:a@127.0.0.1'),agyOwnerLoginScope(r,'socks5://u:b@127.0.0.1'));
  assert.notEqual(agyOwnerLoginScope({...r,connectionRevision:'different'},''),scope);
});

test('owner login tickets are durable single-use and bound to exact scope/expiry',t=>{
  const dir=fs.mkdtempSync(join(tmpdir(),'agy-owner-ticket-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const f=join(dir,'ticket.sqlite'),db=new DatabaseSync(f),tickets=new SqliteGoalAgyOwnerTickets(db);
  const decision='e'.repeat(64),scope=agyOwnerLoginScope(reviewedLogin(),'');
  assert.equal(tickets.issue(decision,scope,1000,999999999),false);
  assert.ok(tickets.issue(decision,scope,1000,2000));
  assert.equal(tickets.issue(decision,scope,1000,3000),false);
  assert.equal(tickets.consume(decision,'f'.repeat(64),1500),false);
  assert.equal(tickets.consume(decision,scope,2000),false);
  assert.equal(tickets.consume(decision,scope,1500),true);
  db.close();
  const reopened=new DatabaseSync(f),again=new SqliteGoalAgyOwnerTickets(reopened);
  try{assert.equal(again.eligible(decision,scope,1501),false);assert.equal(again.consume(decision,scope,1501),false);}
  finally{reopened.close();}
});

test('local owner runner fails closed on review, connection, daemon, ticket, URL mismatch and stop; a valid synthetic decision cannot be repeated',async t=>{
  const r=reviewedLogin(),scope=agyOwnerLoginScope(r,''),f=controller(t,[{kind:'authorization_url',url:metadataUrl}]);
  const tickets=new SqliteGoalAgyOwnerTickets(f.db),decision='e'.repeat(64);
  t.mock.method(GoalNativeEgress.prototype,'verifyTls',async()=>{});
  let confirmation=0,codePrompts=0;
  const req={review:r,proxyUrl:'',decisionDigest:decision,tickets,resources:f.resources,cli:f.cli,now:()=>1500,signal:signal(),
    currentConnection:async()=>({id:r.connectionId,revision:r.connectionRevision,profileId:r.profileId,proxyUrl:''}),
    terminal:{confirm:async()=>{confirmation++;return true;},code:async url=>{codePrompts++;assert.equal(url,metadataUrl);return code;}}};
  let result=await runAgyOwnerLogin({...req,review:null});
  assert.equal(result.reason,'unreviewed_image');assert.equal(f.state.created,0);
  result=await runAgyOwnerLogin(req);
  assert.equal(result.reason,'owner_authorization_required');assert.equal(f.state.created,0);assert.equal(confirmation,0);
  assert.ok(tickets.issue(decision,scope,1000,2000));
  result=await runAgyOwnerLogin({...req,currentConnection:async()=>({id:r.connectionId,revision:'changed',profileId:r.profileId})});
  assert.equal(result.reason,'unreviewed_image');assert.equal(f.state.created,0);
  result=await runAgyOwnerLogin({...req,cli:{...f.cli,daemon:async()=> 'not-reviewed'}});
  assert.equal(result.reason,'unreviewed_image');assert.equal(confirmation,0);
  result=await runAgyOwnerLogin({...req,terminal:{...req.terminal,confirm:async()=>false}});
  assert.equal(result.reason,'owner_authorization_required');assert.equal(tickets.eligible(decision,scope,1500),true);
  result=await runAgyOwnerLogin(req);
  assert.equal(result.observation,'local_auth_present');assert.equal(result.productionReady,false);assert.equal(result.stopped,'confirmed');assert.equal(codePrompts,1);
  result=await runAgyOwnerLogin(req);
  assert.equal(result.reason,'owner_authorization_required');assert.equal(confirmation,1);assert.equal(f.state.created,1);
  assert.ok(!JSON.stringify(result).includes(code));
  const bad=controller(t,[{kind:'authorization_url',url:metadataUrl.replace('synthetic-client','wrong-client')}]);
  const badTickets=new SqliteGoalAgyOwnerTickets(bad.db);assert.ok(badTickets.issue(decision,scope,1000,2000));
  result=await runAgyOwnerLogin({...req,cli:bad.cli,resources:bad.resources,tickets:badTickets});
  assert.equal(result.observation,'none');assert.equal(result.stopped,'confirmed');assert.equal(codePrompts,1);
  assert.equal(badTickets.eligible(decision,scope,1500),false,'failed URL does not refund owner decision');
});


test('owner network preflight uses the configured route; non-OAuth connectivity failure leaves ticket and volume untouched',async t=>{
  const calls=[],sockets=new Set();
  const server=net.createServer(s=>{
    sockets.add(s);s.on('close',()=>sockets.delete(s));
    s.once('data',bytes=>{calls.push(String(bytes));s.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');});
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));});
  const r=reviewedLogin(),f=controller(t,[authPresent]),tickets=new SqliteGoalAgyOwnerTickets(f.db),decision='f'.repeat(64);
  const proxyUrl='http://fixture:dummy-pass@127.0.0.1:'+server.address().port;
  const scope=agyOwnerLoginScope(r,proxyUrl);assert.ok(tickets.issue(decision,scope,1000,2000));
  const req={review:r,proxyUrl,decisionDigest:decision,tickets,resources:f.resources,cli:f.cli,signal:signal(),now:()=>1200,
    currentConnection:async()=>({id:r.connectionId,revision:r.connectionRevision,profileId:r.profileId,proxyUrl}),
    terminal:{confirm:async()=>true,code:async()=>assert.fail('No OAuth handoff in network preflight')}};
  let result=await runAgyOwnerLogin({...req,proxyUrl:''});
  assert.equal(result.reason,'owner_authorization_required');assert.equal(calls.length,0);
  result=await runAgyOwnerLogin(req);assert.equal(result.reason,'login_route_unavailable');
  assert.equal(result.stopped,'not_started');assert.equal(result.productionReady,false);assert.equal(f.state.created,0);
  assert.ok(tickets.eligible(decision,scope,1200));
  assert.ok(calls.length>0);for(const req of calls){
    assert.ok(AGY_LOGIN_HOSTS.includes(req.split(' ')[1].split(':')[0]));
    assert.ok(req.startsWith('CONNECT '));assert.doesNotMatch(req,/GET |POST |client_id=|access_token/i);
  }
  assert.doesNotMatch(JSON.stringify(result),/dummy-pass|127.0.0.1|fixture/);
  t.mock.method(GoalNativeEgress.prototype,'verifyTls',async()=>{});
  let forwarded;
  // Intercept only the private invocation: verify owner entry passes the SAME route to the real controller.
  const run=GoalAgyQualificationController.prototype.run;
  t.mock.method(GoalAgyQualificationController.prototype,'run',function(request){forwarded=request.proxyUrl;return run.call(this,request);});
  result=await runAgyOwnerLogin(req);assert.equal(forwarded,new URL(proxyUrl).href);
  assert.equal(f.state.created,1);assert.equal(result.stopped,'confirmed');assert.equal(tickets.eligible(decision,scope,1200),false);
});


test('owner consumes only after eligibility and immutable route re-check; expiry, config change and concurrent preflights are fenced',async t=>{
  const r=reviewedLogin(),scope=agyOwnerLoginScope(r,''),f=controller(t,[authPresent]),tickets=new SqliteGoalAgyOwnerTickets(f.db);
  let clock=1100,currentRoute='',probe=()=>{};
  t.mock.method(GoalNativeEgress.prototype,'verifyTls',async()=>probe());
  const req={review:r,proxyUrl:'',tickets,resources:f.resources,cli:f.cli,signal:signal(),now:()=>clock,
    currentConnection:async()=>({id:r.connectionId,revision:r.connectionRevision,profileId:r.profileId,proxyUrl:currentRoute}),
    terminal:{confirm:async()=>true,code:async()=>assert.fail('no external code in fixture')}};
  const run=decisionDigest=>runAgyOwnerLogin({...req,decisionDigest});
  const expired='1'.repeat(64),changed='2'.repeat(64),shared='3'.repeat(64);
  for(const key of [expired,changed,shared])assert.ok(tickets.issue(key,scope,1000,1800));
  const consumed=d=>f.db.prepare('SELECT consumed_at FROM agy_qualification_owner_tickets WHERE decision_digest=?').get(d).consumed_at;
  probe=()=>{clock=1800;};assert.equal((await run(expired)).reason,'owner_authorization_required');
  assert.equal(consumed(expired),null);assert.equal(f.state.created,0);clock=1200;
  probe=()=>{currentRoute='socks5h://127.0.0.1:1080';};assert.equal((await run(changed)).reason,'owner_authorization_required');
  assert.equal(consumed(changed),null);assert.equal(f.state.created,0);currentRoute='';
  let count=0,release;const gate=new Promise(r=>release=r);
  probe=async()=>{if(++count===2*AGY_LOGIN_HOSTS.length)release();await gate;};
  const result=await Promise.all([run(shared),run(shared)]);
  assert.deepEqual(result.map(x=>x.reason).sort(),['owner_authorization_required','qualification_incomplete']);
  assert.equal(f.state.created,1);assert.equal(consumed(shared),1200);assert.equal(f.resources.outstanding().length,0);
  assert.equal((await run(shared)).reason,'owner_authorization_required');assert.equal(f.state.created,1);
});

test('owner changes route or cancels while local code is being entered; consumed decision is not refunded and code never reaches guest',async t=>{
  const r=reviewedLogin(),scope=agyOwnerLoginScope(r,'');
  t.mock.method(GoalNativeEgress.prototype,'verifyTls',async()=>{});
  for(const action of ['route','revision','abort','daemon']){
    const f=controller(t,[{kind:'authorization_url',url:metadataUrl}]),tickets=new SqliteGoalAgyOwnerTickets(f.db),decision='c'.repeat(64);
    assert.ok(tickets.issue(decision,scope,1000,2000));
    let connection={id:r.connectionId,revision:r.connectionRevision,profileId:r.profileId,proxyUrl:''},daemon=r.daemonId;
    const abort=new AbortController();
    const result=await runAgyOwnerLogin({review:r,proxyUrl:'',decisionDigest:decision,tickets,resources:f.resources,cli:{...f.cli,daemon:async()=>daemon},signal:abort.signal,now:()=>1500,
      currentConnection:async()=>connection,terminal:{confirm:async()=>true,code:async()=>{
        if(action==='route')connection={...connection,proxyUrl:'http://127.0.0.1:1080'};
        if(action==='revision')connection={...connection,revision:'changed'};
        if(action==='abort')abort.abort();
        if(action==='daemon')daemon='changed-daemon';
        return code;
      }}});
    assert.equal(f.state.codeSent,null,action);assert.equal(result.observation,'none');assert.equal(f.state.created,1);
    assert.equal(tickets.eligible(decision,scope,1500),false);
  }
});

test('extractAgyAuthorizationCode accepts raw code, official callback URL, and loopback callback URL only',()=>{
  assert.equal(extractAgyAuthorizationCode('4/0A_test-code~1'), '4/0A_test-code~1');
  assert.equal(extractAgyAuthorizationCode('  4/0A_test-code~1  '), '4/0A_test-code~1');
  assert.equal(extractAgyAuthorizationCode('https://antigravity.google/oauth-callback?code=4%2F0A_test-1&state=xyz'), '4/0A_test-1');
  assert.equal(extractAgyAuthorizationCode('http://localhost:8080/cb?code=abc_123'), 'abc_123');
  assert.equal(extractAgyAuthorizationCode('http://127.0.0.1:9999/cb?code=abc_123'), 'abc_123');
  assert.equal(extractAgyAuthorizationCode('https://evil.invalid/oauth-callback?code=abc_123'), null);
  assert.equal(extractAgyAuthorizationCode('https://antigravity.google:8443/oauth-callback?code=abc_123'), null);
  assert.equal(extractAgyAuthorizationCode('https://user:pass@antigravity.google/oauth-callback?code=abc_123'), null);
  assert.equal(extractAgyAuthorizationCode(''), null);
  assert.equal(extractAgyAuthorizationCode('abc\nrun'), null);
  assert.equal(extractAgyAuthorizationCode(null), null);
});

test('GoalAgyWebLoginManager gates readiness, keeps flow alive on bad code, and completes on callback URL',async t=>{
  const workspace=fs.mkdtempSync(join(tmpdir(),'agy-web-login-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const settings=new SettingsStore(workspace);
  const conn={id:'fixture-account',name:'croa',kind:'acp',version:1,models:['gemini-4-neon'],maxTasks:1,
    verifiedAt:'2026-12-21T00:00:00Z',httpMcp:true,acp:{preset:'agy',profileId:'historical-profile',authMethod:''}};
  settings.update({models:{revision:9,connections:[conn],defaults:{chat:{connectionId:conn.id,model:''},task:{connectionId:conn.id,model:''}},workstreams:{}},network:{proxyUrl:''}});
  const review={...reviewedLogin(),connectionRevision:'9'};
  const {cli,state}=fakeCli([{kind:'authorization_url',url:metadataUrl}]);
  t.mock.method(GoalNativeEgress.prototype,'verifyTls',async()=>{});
  const mgr=new GoalAgyWebLoginManager(workspace,settings,{cli,now:()=>1500,urlTimeoutMs:5000});
  t.after(()=>mgr.close());

  assert.equal(mgr.isReady(conn.id,9,conn.acp.profileId,''),false);
  await assert.rejects(()=>mgr.start(conn.id),e=>e.statusCode===400);
  await assert.rejects(()=>mgr.submitCode('nonexistent',code),e=>e.statusCode===404);

  fs.writeFileSync(join(workspace,'agy-qualification-review.json'),JSON.stringify(review),{mode:0o600});
  assert.equal(mgr.isReady(conn.id,9,conn.acp.profileId,''),true);
  assert.equal(mgr.isReady(conn.id,10,conn.acp.profileId,''),false);
  assert.equal(mgr.isReady(conn.id,9,'other-profile',''),false);
  assert.equal(mgr.isReady(conn.id,9,conn.acp.profileId,'bad://example.org'),false);

  const started=await mgr.start(conn.id);
  assert.equal(started.status,'awaiting_code');
  assert.equal(started.authUrl,metadataUrl);
  await assert.rejects(()=>mgr.start(conn.id),e=>e.statusCode===409);
  await assert.rejects(()=>mgr.submitCode(started.flowId,'https://evil.invalid/cb?code=bad'),e=>e.statusCode===400);
  assert.equal(state.codeSent,null);

  const done=await mgr.submitCode(started.flowId,'https://antigravity.google/oauth-callback?code='+encodeURIComponent(code)+'&state=xyz');
  assert.equal(done.status,'succeeded');
  assert.equal(state.codeSent,code);
});

test('Goal control plane enforces owner-only session on /api/auth/oauth/start',async t=>{
  const workspace=fs.mkdtempSync(join(tmpdir(),'agy-web-route-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const settings=new SettingsStore(workspace);
  const routes=createGoalControlPlaneRoutes({
    workspace,settings,secrets:{listMasked:()=>[],modelKeys:{get:()=>undefined}},
    browsers:{get:()=>{throw Error('unused');}},email:{},emailIdentities:{reserve:()=>{},retire:()=>{},matches:()=>false},
    refresh:()=>{},mcp:()=>[],skillVersions:()=>[],nativeProviders:new GoalNativeProviderRegistry({}),
    acpApiBridgeConfigured:false,modelStatus:()=>({configured:false,label:'',status:'none'}),
    runtimeMode:()=>'active',stopped:()=>false,
  });
  const basic=routes[0];
  await assert.rejects(()=>basic.handle({
    url:new URL('http://127.0.0.1:3190/api/auth/oauth/start'),method:'POST',ownerSessionKey:undefined,
    res:{setHeader:()=>{}},sendJson:()=>{},readJson:async()=>({connectionId:'x'}),
  }),e=>e.statusCode===403);
});

test('AGY nativeExecutionVerified rejects failed planner + failed chat fallback and requires single-row prompt_succeeded proof',async t=>{
  const {createGoalControlPlaneReader,goalNativeExecutionVerified}=await import('../dist/adapters/storage/sqlite-goal-control-plane-read.js');
  const workspace=fs.mkdtempSync(join(tmpdir(),'agy-verified-proof-'));
  t.after(()=>fs.rmSync(workspace,{recursive:true,force:true}));
  const dbPath=join(workspace,'kith.db'),db=new DatabaseSync(dbPath);
  t.after(()=>{try{db.close();}catch{}});
  const volJson=JSON.stringify(account);
  const reader=createGoalControlPlaneReader(db,workspace);

  // Legacy tables without prompt_succeeded column must fail closed even with completed chat & stopped attempt.
  db.exec(`CREATE TABLE goal_aux_acp_resources(id TEXT PRIMARY KEY,slot_id TEXT NOT NULL,owner_json TEXT NOT NULL,daemon_id TEXT NOT NULL,container_name TEXT UNIQUE NOT NULL,image_id TEXT NOT NULL,auth_volume_json TEXT,container_id TEXT UNIQUE,start_admitted INTEGER NOT NULL DEFAULT 0,cleaned INTEGER NOT NULL DEFAULT 0,execution_stopped INTEGER NOT NULL DEFAULT 0,evidence TEXT);
    CREATE TABLE goal_chat_requests(request_id TEXT PRIMARY KEY,state TEXT NOT NULL);
    CREATE TABLE goal_acp_resources(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,daemon_id TEXT NOT NULL,container_name TEXT UNIQUE NOT NULL,image_id TEXT NOT NULL,auth_volume_json TEXT,container_id TEXT UNIQUE,start_admitted INTEGER NOT NULL DEFAULT 0,cleaned INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE goal_attempts(id TEXT PRIMARY KEY,stop_evidence TEXT);
    CREATE TABLE goal_provider_health(profile_key TEXT PRIMARY KEY,reason TEXT NOT NULL,checked_at INTEGER NOT NULL,retry_at INTEGER NOT NULL,failures INTEGER NOT NULL);`);
  db.prepare('INSERT INTO goal_aux_acp_resources VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('aux-legacy','s0','{}','d','c0',image,volJson,'b'.repeat(64),1,1,1,'stopped');
  db.prepare("INSERT INTO goal_chat_requests VALUES('chat-fallback','completed')").run();
  db.prepare('INSERT INTO goal_acp_resources VALUES(?,?,?,?,?,?,?,?,?)').run('w-legacy','a0','d',image+'-w',image,volJson,'c'.repeat(64),1,1);
  db.prepare("INSERT INTO goal_attempts VALUES('other-attempt','stopped')").run();
  assert.equal(reader.nativeExecutionVerified(image,account.profile),false,'missing prompt_succeeded column must fail closed');
  assert.equal(goalNativeExecutionVerified(workspace,image,account.profile),false);

  // Add prompt_succeeded=0: failed planner + completed chat fallback + unrelated stopped attempt MUST stay false.
  db.exec('ALTER TABLE goal_aux_acp_resources ADD COLUMN prompt_succeeded INTEGER NOT NULL DEFAULT 0');
  db.exec('ALTER TABLE goal_acp_resources ADD COLUMN prompt_succeeded INTEGER NOT NULL DEFAULT 0');
  assert.equal(reader.nativeExecutionVerified(image,account.profile),false,'failed planner + completed chat fallback must NOT verify');
  assert.equal(goalNativeExecutionVerified(workspace,image,account.profile),false);

  // Different image/profile with prompt_succeeded=1 must NOT verify the target (image, profile).
  db.prepare('INSERT INTO goal_aux_acp_resources(id,slot_id,owner_json,daemon_id,container_name,image_id,auth_volume_json,container_id,start_admitted,cleaned,execution_stopped,evidence,prompt_succeeded) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('aux-other','s1','{}','d','c1','f'.repeat(64),volJson,'d'.repeat(64),1,1,1,'stopped',1);
  assert.equal(reader.nativeExecutionVerified(image,account.profile),false);

  // Same row with prompt_succeeded=1 but not cleaned yet must NOT verify.
  db.prepare('INSERT INTO goal_aux_acp_resources(id,slot_id,owner_json,daemon_id,container_name,image_id,auth_volume_json,container_id,start_admitted,cleaned,execution_stopped,evidence,prompt_succeeded) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('aux-uncleaned','s2','{}','d','c2',image,volJson,'e'.repeat(64),1,0,1,'uncleaned',1);
  assert.equal(reader.nativeExecutionVerified(image,account.profile),false);

  // Exact matching aux row with start_admitted=1, execution_stopped=1, cleaned=1, prompt_succeeded=1 verifies.
  db.prepare('INSERT INTO goal_aux_acp_resources(id,slot_id,owner_json,daemon_id,container_name,image_id,auth_volume_json,container_id,start_admitted,cleaned,execution_stopped,evidence,prompt_succeeded) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('aux-ok','s3','{}','d','c3',image,volJson,'1'.repeat(64),1,1,1,'verified',1);
  assert.equal(reader.nativeExecutionVerified(image,account.profile),true);
  assert.equal(goalNativeExecutionVerified(workspace,image,account.profile),true);

  // Active provider health blocker overrides even a succeeded row.
  db.prepare('INSERT INTO goal_provider_health VALUES(?,?,?,?,?)').run('pk','native_login_unavailable',Date.now(),Date.now()+60000,1);
  assert.equal(reader.nativeExecutionVerified(image,account.profile),false);
  db.prepare('DELETE FROM goal_provider_health').run();

  // Verify worker table path independently as well.
  db.prepare('DELETE FROM goal_aux_acp_resources').run();
  assert.equal(reader.nativeExecutionVerified(image,account.profile),false);
  db.prepare('UPDATE goal_acp_resources SET prompt_succeeded=1 WHERE id=?').run('w-legacy');
  assert.equal(reader.nativeExecutionVerified(image,account.profile),true);
});
