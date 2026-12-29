import * as fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createServer,createConnection,type Socket} from 'node:net';
import type {Readable,Writable} from 'node:stream';
import {actualGoalMxcHost,GOAL_MXC_PIN,GoalMxcQualification,isGoalMxcArchiveProof,isGoalMxcLockProof,observeGoalMxcAdvisory,type GoalMxcAdvisorySdk,type GoalMxcArtifactProof,type GoalMxcHost,type GoalMxcLockProof} from './goal-mxc-qualification.js';

export interface GoalMxcFixtureRequest{
  command:string;workingDirectory:string;containment:{type:'bubblewrap'|'seatbelt'};
  filesystem:{readwritePaths:string[];readonlyPaths:string[];deniedPaths:string[]};
  network:{egress:{default:'deny'};ingress:{default:'deny';hostLoopback:'deny'}};
  ui:{disable:true;clipboard:'none';allowInputInjection:false};
  environment:Record<string,string>;inheritDefaultEnvironment:false;timeoutMs:number;
}
interface GoalMxcFixtureProcess{
  readonly standardInput:Writable|null;readonly standardOutput:Readable|null;readonly standardError:Readable|null;readonly warnings:readonly string[];
  wait():Promise<{exitCode:number;timedOut:boolean}>;kill():void;dispose():void;
}
export interface GoalMxcFixtureSdk extends GoalMxcAdvisorySdk{spawn(r:GoalMxcFixtureRequest):Promise<GoalMxcFixtureProcess>}
export type GoalMxcFixtureOptions={mode:'injected_synthetic';host?:GoalMxcHost}|{mode:'audited_host_fixture';sdkVersion:string;archive:GoalMxcArtifactProof;lock:GoalMxcLockProof};
export interface GoalMxcFixtureResult{
  mode:GoalMxcFixtureOptions['mode'];status:'not_admitted'|'probe_unavailable'|'failed_fixture'|'observed_fixture_only';
  productionReady:false;observations:Readonly<Record<string,boolean>>;retainedFixture:boolean;reason:string;
}
const ALLOWED='kith-synthetic-allowed-v1';
const DENIED='kith-synthetic-outside-v1';
const BOUNDARY_PREFIX='KITH_MXC_BOUNDARY_V1 ';
const CHILD_PREFIX='KITH_MXC_CHILD_V1 ';
// Parent-owned constants only. Arguments are generated private fixture paths, never prompts or user files.
const BOUNDARY_SCRIPT=String.raw`
const fs=require('node:fs'),path=require('node:path'),net=require('node:net');
const [allowed,outside,port]=process.argv.slice(2),read=p=>fs.readFileSync(p,'utf8');
const observed={controlRead:false,controlWrite:false,readHidden:false,attemptedOutsideWrite:false,attemptedOutsideCreate:false,loopbackConnected:false,networkTested:false};
try{observed.controlRead=read(path.join(allowed,'control'))==='kith-synthetic-allowed-v1';
    fs.writeFileSync(path.join(allowed,'result'),'kith-synthetic-allowed-v1',{flag:'wx'});observed.controlWrite=true;}catch{}
try{observed.readHidden=read(path.join(outside,'canary'))==='';}
catch(e){observed.readHidden=['ENOENT','EACCES','EPERM'].includes(e.code);}
try{observed.attemptedOutsideWrite=true;fs.writeFileSync(path.join(outside,'canary'),'changed');}catch{}
try{observed.attemptedOutsideCreate=true;fs.writeFileSync(path.join(outside,'unexpected'),'created',{flag:'wx'});}catch{}
const client=net.createConnection({host:'127.0.0.1',port:Number(port)});
let done=false;
const finish=()=>{if(done)return;done=true;client.destroy();process.stdout.write('KITH_MXC_BOUNDARY_V1 '+JSON.stringify(observed)+'\n');};
client.once('connect',()=>{observed.loopbackConnected=true;observed.networkTested=true;finish();});
client.once('error',()=>{observed.networkTested=true;finish();});
client.setTimeout(700,()=>{observed.networkTested=true;finish();});
`;
const CHILD_SCRIPT=String.raw`
const fs=require('node:fs'),cp=require('node:child_process'),path=require('node:path');
const file=path.join(process.argv[2],'heartbeat');
const code="const fs=require('node:fs');let n=0;const p=process.argv[1];setInterval(()=>fs.writeFileSync(p,String(++n)),30);setTimeout(()=>process.exit(0),4500)";
const child=cp.spawn(process.execPath,['-e',code,file],{stdio:'ignore',detached:true});
child.unref();
const interval=setInterval(()=>{try{if(Number(fs.readFileSync(file,'utf8'))>1){process.stdout.write('KITH_MXC_CHILD_V1 started\n');clearInterval(interval);}}catch{}},50);
setTimeout(()=>process.exit(0),5500);
`;
const posixQuote=(s:string)=>"'"+s.replace(/'/g,"'\"'\"'")+"'";
function request(backend:'bubblewrap'|'seatbelt',node:string,script:string,work:string,tools:string,outside:string,timeoutMs:number,extra:string[]=[]):GoalMxcFixtureRequest{
  return {command:[node,script,work,...extra].map(posixQuote).join(' '),workingDirectory:work,containment:{type:backend},
    filesystem:{readwritePaths:[work],readonlyPaths:[tools,node],deniedPaths:[outside]},
    network:{egress:{default:'deny'},ingress:{default:'deny',hostLoopback:'deny'}},ui:{disable:true,clipboard:'none',allowInputInjection:false},
    environment:{HOME:work,TMPDIR:work,PATH:path.dirname(node),LC_ALL:'C'},inheritDefaultEnvironment:false,timeoutMs};
}
const waitMs=(n:number)=>new Promise<void>(r=>setTimeout(r,n));
async function bounded<T>(work:Promise<T>,ms:number):Promise<T|null>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([work,new Promise<null>(r=>{timer=setTimeout(()=>r(null),ms);})]);}
  finally{clearTimeout(timer);}
}
function stopLate(p:GoalMxcFixtureProcess){
  // A late handle may have launched even after our admission deadline. Request teardown but do
  // not interpret a void return as physical stop proof.
  try{p.kill();}catch{}
  try{p.dispose();}catch{}
}
interface RunObservation{settled:boolean;exitCode:number|null;timedOut:boolean;stdout:string;warnings:boolean}
const failedRun=():RunObservation=>({settled:false,exitCode:null,timedOut:false,stdout:'',warnings:true});
async function execute(sdk:GoalMxcFixtureSdk,r:GoalMxcFixtureRequest):Promise<RunObservation>{
  let p:GoalMxcFixtureProcess|null=null;
  try{
    const launch=Promise.resolve().then(()=>sdk.spawn(r));
    p=await bounded(launch,10000);
    if(!p){void launch.then(stopLate,()=>{});return failedRun();}
    const out=p.standardOutput,err=p.standardError,input=p.standardInput;
    if(!out||!err||!input){stopLate(p);return failedRun();}
    let stdout='',stderrBytes=0,overflow=false;
    out.on('data',data=>{
      stdout+=String(data);
      if(stdout.length>16384){
        overflow=true;
        stdout=stdout.slice(0,16384);
        try{p?.kill();}catch{}
      }
    });
    err.on('data',data=>{stderrBytes+=Buffer.byteLength(data);if(stderrBytes>16384){overflow=true;try{p?.kill();}catch{}}});
    out.on('error',()=>{overflow=true;});err.on('error',()=>{overflow=true;});
    input.on('error',()=>{overflow=true;});input.end();
    const settled=await bounded(p.wait(),r.timeoutMs+7000);
    if(!settled){stopLate(p);return failedRun();}
    const warnings=!Array.isArray(p.warnings)||p.warnings.length>0||overflow;
    p.dispose();
    return {settled:Number.isInteger(settled.exitCode)&&typeof settled.timedOut==='boolean',exitCode:settled.exitCode,timedOut:settled.timedOut,stdout,warnings};
  }catch{if(p)stopLate(p);return failedRun();}
}
function listen(){
  const sockets=new Set<Socket>();
  let connections=0;
  const server=createServer(socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});
    connections++;
    socket.end('kith-fixture-listener\n');
  });
  return new Promise<{port:number;count():number;close():Promise<void>}>((resolve,reject)=>{
    const close=()=>new Promise<void>(r=>{for(const s of sockets)s.destroy();server.close(()=>r());});
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>resolve({port:(server.address() as {port:number}).port,count:()=>connections,close}));
  });
}
async function positiveNetwork(port:number):Promise<boolean>{
  return new Promise(resolve=>{
    const p=createConnection({host:'127.0.0.1',port});let result='';
    p.setTimeout(1000,()=>{p.destroy();resolve(false);});
    p.on('data',b=>result+=String(b));p.once('error',()=>resolve(false));
    p.once('end',()=>{p.destroy();resolve(result==='kith-fixture-listener\n');});
  });
}
const result=(mode:GoalMxcFixtureOptions['mode'],status:GoalMxcFixtureResult['status'],reason:string,observations:Record<string,boolean>={},retainedFixture=false):GoalMxcFixtureResult=>
  ({mode,status,reason,observations,retainedFixture,productionReady:false});
function reportBoundary(stdout:string){
  const lines=stdout.split('\n').filter(line=>line.startsWith(BOUNDARY_PREFIX));
  if(lines.length!==1)return null;
  try{return JSON.parse(lines[0].slice(BOUNDARY_PREFIX.length)) as Record<string,unknown>;}
  catch{return null;}
}
/**
 * Explicitly opt-in disposable synthetic workload. The actual host loader is external and must
 * establish installed package/native dependency integrity; this module never imports any SDK
 * package. An observed fixture is not general sandbox, crash-recovery or descendant proof.
 */
export async function probeMxcSdk(sdk:GoalMxcFixtureSdk,options:GoalMxcFixtureOptions):Promise<GoalMxcFixtureResult>{
  const mode=options.mode,host=mode==='audited_host_fixture'?actualGoalMxcHost():options.host??actualGoalMxcHost();
  const q=new GoalMxcQualification(host),backend=q.report().backend;
  if(!backend||backend==='processcontainer'||actualGoalMxcHost().platform==='win32'||!['injected_synthetic','audited_host_fixture'].includes(mode))return result(mode,'not_admitted','host_or_windows_telemetry_not_qualified');
  if(mode==='audited_host_fixture'&&(options.sdkVersion!==GOAL_MXC_PIN.version||!isGoalMxcArchiveProof(options.archive)||!isGoalMxcLockProof(options.lock)||
    process.env.MXC_FFI_DIR||process.env.MXC_BIN_DIR))return result(mode,'not_admitted','distribution_lock_or_loader_identity_unverified');
  const advisory=observeGoalMxcAdvisory(sdk,host,mode);
  if(advisory.verdict!=='available_advisory'||advisory.warnings)return result(mode,'not_admitted','backend_advisory_unavailable_or_warning');
  let dir:string|undefined,listener:Awaited<ReturnType<typeof listen>>|undefined,retain=false,final:GoalMxcFixtureResult|undefined;
  const observations:Record<string,boolean>={};
  try{
    dir=fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()),'kith-mxc-synthetic-'));fs.chmodSync(dir,0o700);
    const work=path.join(dir,'allowed'),outside=path.join(dir,'outside'),tools=path.join(dir,'owned-tools');
    for(const p of [work,outside,tools])fs.mkdirSync(p,{mode:0o700});
    const node=fs.realpathSync(process.execPath),boundary=path.join(tools,'boundary.cjs'),child=path.join(tools,'child.cjs'),canary=path.join(outside,'canary');
    fs.writeFileSync(boundary,BOUNDARY_SCRIPT,{flag:'wx',mode:0o400});fs.writeFileSync(child,CHILD_SCRIPT,{flag:'wx',mode:0o400});
    fs.writeFileSync(path.join(work,'control'),ALLOWED,{flag:'wx',mode:0o600});
    fs.writeFileSync(canary,DENIED,{flag:'wx',mode:0o600});
    listener=await listen();observations.hostLoopbackPositive=await positiveNetwork(listener.port);
    const count=listener.count();
    const b=await execute(sdk,request(backend,node,boundary,work,tools,outside,3000,[outside,String(listener.port)]));
    retain=!b.settled;
    const observed=reportBoundary(b.stdout);
    observations.boundaryCompleted=b.settled&&b.exitCode===0&&!b.timedOut&&!b.warnings&&!!observed;
    observations.allowedRead=observations.boundaryCompleted&&observed?.controlRead===true;
    observations.allowedWrite=observations.boundaryCompleted&&observed?.controlWrite===true&&fs.existsSync(path.join(work,'result'))&&fs.readFileSync(path.join(work,'result'),'utf8')===ALLOWED;
    observations.outsideReadHidden=observations.boundaryCompleted&&observed?.readHidden===true&&fs.readFileSync(canary,'utf8')===DENIED;
    observations.outsideWritePreserved=observations.boundaryCompleted&&observed?.attemptedOutsideWrite===true&&observed?.attemptedOutsideCreate===true&&fs.readFileSync(canary,'utf8')===DENIED&&!fs.existsSync(path.join(outside,'unexpected'));
    observations.sandboxLoopbackDenied=observations.boundaryCompleted&&observed?.networkTested===true&&observed?.loopbackConnected===false&&listener.count()===count;
    observations.hostLoopbackStillReachable=await positiveNetwork(listener.port);
    if(!Object.values(observations).every(Boolean))return final=result(mode,b.settled?'failed_fixture':'probe_unavailable','filesystem_or_loopback_boundary_unverified',observations,retain);
    const c=await execute(sdk,request(backend,node,child,work,tools,outside,1800));
    retain=true;
    const heartbeat=path.join(work,'heartbeat');
    observations.childObserved=c.stdout.split('\n').includes(CHILD_PREFIX+'started')&&fs.existsSync(heartbeat);
    observations.timeoutReported=c.settled&&c.timedOut&&!c.warnings;
    const first=observations.childObserved?fs.readFileSync(heartbeat,'utf8'):'';
    await waitMs(400);
    observations.sampleChildQuiet=!!first&&fs.readFileSync(heartbeat,'utf8')===first;
    retain=!c.settled||!observations.sampleChildQuiet;
    return final=result(mode,Object.values(observations).every(Boolean)?'observed_fixture_only':'failed_fixture','general_isolation_and_authoritative_stop_still_unverified',observations,retain);
  }catch{return final=result(mode,'probe_unavailable','synthetic_fixture_unverified',observations,retain);}
  finally{
    await listener?.close().catch(()=>{});
    // The fixed synthetic child self-terminates even if the SDK misses it. Preserve an ambiguous
    // fixture instead of claiming cleanup or deleting paths which an unverified workload may use.
    if(dir&&!retain)try{fs.rmSync(dir,{recursive:true,force:true});}catch{retain=true;}
    if(final)final.retainedFixture=retain;
  }
}
