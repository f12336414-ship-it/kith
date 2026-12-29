import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {Readable,Writable} from 'node:stream';
import {setImmediate} from 'node:timers/promises';
import {GOAL_MXC_PIN,GoalMxcQualification,verifyGoalMxcDistribution,reviewGoalMxcLock,mxcHostBlockers,observeGoalMxcAdvisory} from '../dist/adapters/sandbox/goal-mxc-qualification.js';
import {probeMxcSdk} from '../dist/adapters/sandbox/goal-mxc-synthetic-probe.js';

const linux={platform:'linux',arch:'x64',nodeVersion:'24.24.0',osRelease:'6.12.0'};
const mac={platform:'darwin',arch:'arm64',nodeVersion:'24.24.0',osRelease:'25.0.0'};
const windows={platform:'win32',arch:'x64',nodeVersion:'24.24.0',osRelease:'10.0.26100'};
const support=(backend='bubblewrap')=>({getPlatformSupport:()=>({isSupported:true,availableMethods:[backend]}),getAvailableBackends:()=>[{backend,capabilities:[],warnings:[]}]});
const bytes=x=>Buffer.from(JSON.stringify(x));
function lock(){
  const entry=(name,version)=>({version,resolved:'https://registry.npmjs.org/'+name+'/-/'+name+'-'+version+'.tgz',integrity:'sha512-'+Buffer.alloc(64).toString('base64')});
  return {lockfileVersion:3,packages:{'':{dependencies:{[GOAL_MXC_PIN.name]:GOAL_MXC_PIN.version}},
    'node_modules/@microsoft/mxc-sdk':{version:GOAL_MXC_PIN.version,resolved:GOAL_MXC_PIN.tarball,integrity:GOAL_MXC_PIN.archiveIntegrity,dependencies:{koffi:'^3.2.1','node-pty':'^1.1.0',semver:'^7.7.4'}},
    'node_modules/koffi':entry('koffi','3.2.1'),'node_modules/node-pty':entry('node-pty','1.1.0'),'node_modules/semver':entry('semver','7.7.4')}};
}
test('exact distribution pin, real lock format checks, and forged JSON never authorize production',()=>{
  assert.equal(GOAL_MXC_PIN.version,'1.3.0');
  assert.equal(verifyGoalMxcDistribution(Buffer.from('wrong bytes')),null);
  const l=reviewGoalMxcLock(bytes(lock()));assert.ok(l);
  for(const mutate of [x=>x.packages['node_modules/@microsoft/mxc-sdk'].version='1.2.0',x=>x.packages['node_modules/koffi'].resolved='https://evil.invalid/a.tgz',x=>delete x.packages['node_modules/semver'].integrity,x=>x.packages['node_modules/koffi'].link=true]){
    const x=lock();mutate(x);assert.equal(reviewGoalMxcLock(bytes(x)),null);
  }
  const q=new GoalMxcQualification(linux),fakeArchive={version:'1.3.0',integrity:GOAL_MXC_PIN.archiveIntegrity,bytes:GOAL_MXC_PIN.archiveBytes};
  const report=q.report(fakeArchive,JSON.parse(JSON.stringify(l)),{source:'audited_host_fixture',verdict:'available_advisory',backend:'bubblewrap',warnings:false});
  assert.equal(report.productionReady,false);assert.equal(report.credentialBackedAcpReady,false);
  assert.equal(report.proofRequirements.find(x=>x.id==='official_archive_integrity').status,'unverified');
  assert.equal(report.proofRequirements.find(x=>x.id==='dependency_lock_integrities').status,'unverified');
  assert.equal(report.advisory.verdict,'not_attempted');assert.throws(()=>q.assertProductionReady());
  assert.equal(q.report(undefined,l).proofRequirements.find(x=>x.id==='dependency_lock_integrities').status,'reviewed_lock');
});
test('platform qualification identifies vendor limitations without ever loading Windows SDK',async()=>{
  let calls=0;const trap={getPlatformSupport(){calls++;throw Error('private-path');},getAvailableBackends(){calls++;throw Error('private-path');},spawn(){calls++;throw Error('must not launch');}};
  assert.ok(mxcHostBlockers({...linux,nodeVersion:'22.18.0'}).includes('node24_required'));
  assert.ok(mxcHostBlockers({...mac,arch:'x64'}).includes('official_pin_intel_macos_asset_missing'));
  assert.ok(mxcHostBlockers(mac).includes('seatbelt_descendant_stop_best_effort'));
  assert.ok(mxcHostBlockers(windows).includes('windows_required_telemetry_no_unrouted_build_attestation'));
  assert.equal(observeGoalMxcAdvisory(trap,windows,'injected_synthetic').verdict,'not_attempted');
  assert.equal((await probeMxcSdk(trap,{mode:'injected_synthetic',host:windows})).status,'not_admitted');
  assert.equal(calls,0);
  const a=observeGoalMxcAdvisory(support(),linux,'injected_synthetic');
  if(process.platform!=='win32')assert.equal(a.verdict,'available_advisory');
  const q=new GoalMxcQualification(linux).report(undefined,undefined,a);
  assert.equal(q.productionReady,false);assert.ok(q.blockers.includes('nested_user_namespace_blocked'));
  assert.equal((await probeMxcSdk(trap,{mode:'audited_host_fixture',sdkVersion:'1.3.0',archive:{},lock:{}})).status,'not_admitted');
  assert.equal(calls,0);
});
test('malformed backend discovery and private native exceptions cannot certify host availability',()=>{
  if(process.platform==='win32')return;
  const malformed=observeGoalMxcAdvisory({getPlatformSupport:()=>({isSupported:true,availableMethods:['bubblewrap']}),getAvailableBackends:()=>[{backend:'bubblewrap',capabilities:null,warnings:[]}]},linux,'injected_synthetic');
  assert.equal(malformed.verdict,'malformed_advisory');
  const thrown=observeGoalMxcAdvisory({getPlatformSupport(){throw Error('private credential directory');},getAvailableBackends:()=>[]},linux,'injected_synthetic');
  assert.equal(thrown.verdict,'unavailable_advisory');
  assert.doesNotMatch(JSON.stringify(thrown),/private/);
});
function fixtureSdk(tamper=false){
  let calls=0;
  return {...support(),calls:()=>calls,async spawn(r){
    calls++;
    assert.equal(r.containment.type,'bubblewrap');assert.equal(r.inheritDefaultEnvironment,false);
    assert.deepEqual(r.network,{egress:{default:'deny'},ingress:{default:'deny',hostLoopback:'deny'}});
    assert.equal(r.ui.disable,true);assert.equal(r.filesystem.readwritePaths.length,1);assert.equal(r.filesystem.deniedPaths.length,1);
    const work=r.filesystem.readwritePaths[0],outside=r.filesystem.deniedPaths[0];
    let line;
    if(calls===1){
      fs.writeFileSync(path.join(work,'result'),'kith-synthetic-allowed-v1');
      if(tamper)fs.writeFileSync(path.join(outside,'canary'),'false negative proof');
      line='KITH_MXC_BOUNDARY_V1 '+JSON.stringify({controlRead:true,controlWrite:true,readHidden:true,attemptedOutsideWrite:true,attemptedOutsideCreate:true,networkTested:true,loopbackConnected:false})+'\n';
    }else{
      fs.writeFileSync(path.join(work,'heartbeat'),'3');
      line='KITH_MXC_CHILD_V1 started\n';
    }
    return {standardOutput:Readable.from([line]),standardError:Readable.from([]),standardInput:new Writable({write(_b,_e,cb){cb();}}),warnings:[],
      wait:async()=>{await setImmediate();return {exitCode:calls===1?0:137,timedOut:calls===2};},kill(){},dispose(){}};
  }};
}
test('synthetic runner checks host positive loopback and actual outside canary, never treats fake SDK as production evidence',async t=>{
  if(process.platform==='win32')return t.skip('no Windows native activity');
  const good=fixtureSdk(),result=await probeMxcSdk(good,{mode:'injected_synthetic',host:linux});
  assert.equal(good.calls(),2);assert.equal(result.mode,'injected_synthetic');assert.equal(result.status,'observed_fixture_only');
  assert.equal(result.productionReady,false);assert.ok(result.observations.sandboxLoopbackDenied);assert.ok(result.observations.sampleChildQuiet);assert.equal(result.retainedFixture,false);
  const bad=fixtureSdk(true),failed=await probeMxcSdk(bad,{mode:'injected_synthetic',host:linux});
  assert.equal(bad.calls(),1);assert.equal(failed.status,'failed_fixture');assert.equal(failed.observations.outsideWritePreserved,false);
});
