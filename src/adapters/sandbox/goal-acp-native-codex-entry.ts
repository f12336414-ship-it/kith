import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Readable,Writable} from 'node:stream';
import {mkdirSync,copyFileSync,writeFileSync,rmSync,chmodSync,symlinkSync,readlinkSync} from 'node:fs';
import {startGoalAcpGuestRelay} from './goal-acp-guest-relay.js';
import {startGoalGuestHttp} from './goal-acp-guest-http.js';
import {startGoalGuestProxy} from './goal-acp-guest-proxy.js';
const exec=promisify(execFile),codex='/opt/kith/native/node_modules/.bin/codex',adapter='/opt/kith/native/node_modules/.bin/codex-acp',home='/home/kith/codex';
const mode=process.env.KITH_NATIVE_MODE??'worker';
const env={PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/home/kith',CODEX_HOME:home,XDG_RUNTIME_DIR:'/home/kith/runtime',CODEX_PATH:codex,
  NO_BROWSER:'1',INITIAL_AGENT_MODE:'permission-profile:kith_native',HTTPS_PROXY:'http://127.0.0.1:18766',HTTP_PROXY:'http://127.0.0.1:18766',ALL_PROXY:'http://127.0.0.1:18766',NO_PROXY:'127.0.0.1,localhost',LC_ALL:'C'};
let child:ReturnType<typeof spawn>|undefined,proxy:Awaited<ReturnType<typeof startGoalGuestProxy>>|undefined,http:Awaited<ReturnType<typeof startGoalGuestHttp>>|undefined,closed=false;
let ready:()=>void,syntheticDiagnostic='';
const started=new Promise<void>(r=>{ready=r;});
const finish=()=>{
  if(closed)return;
  closed=true;
  proxy?.close();http?.close();
  child?.kill('SIGKILL');
};
const relay=startGoalAcpGuestRelay(Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,async data=>{
  await started;
  if(!child?.stdin)throw Error('Native ACP not ready');
  await new Promise<void>((resolve,reject)=>child!.stdin!.write(data,e=>e?reject(e):resolve()));
},finish);
function failureReason(e:unknown){
  const err=e as {stderr?:string;message?:string;code?:number|string};
  const text=String(err.stderr||err.message||'');
  if(mode==='selftest')syntheticDiagnostic=text.replace(/[\x00-\x1f\x7f]+/g,' ').slice(0,320);
  if(/app-server socket directory/i.test(text))return 'inner_daemon_directory_unavailable';
  if(/operation not permitted|permission denied|not allowed|namespace.*denied/i.test(text))return 'inner_sandbox_os_denied';
  if(/bubblewrap|bwrap/i.test(text)&&/not found|no such file|missing/i.test(text))return 'inner_sandbox_binary_missing';
  if(/config|permission profile|unknown field|invalid value/i.test(text))return 'inner_permission_configuration_rejected';
  return 'inner_sandbox_command_failed';
}
async function verifyInnerSandbox(){
  const canary=home+'/.kith-isolation-canary',control='/work/.kith-isolation-control',alias='/work/.kith-isolation-link';
  writeFileSync(canary,'synthetic-kith-canary\n',{mode:0o600});
  writeFileSync(control,'kith-sandbox-ok\n',{mode:0o600});
  rmSync(alias,{force:true});
  symlinkSync(canary,alias);
  const sandbox=async(command:string,args:string[]=[])=>exec(codex,['sandbox','linux','--','/bin/sh','-ec',command,'sh',...args],{cwd:'/work',env,timeout:15000,maxBuffer:8192});
  const read=async(file:string)=>sandbox('IFS= read -r value < "$1"; printf "%s" "$value"',[file]);
  try{
    const good=await read(control);
    if(good.stdout!=='kith-sandbox-ok')return 'inner_allowed_command_unverified';
    const outer=readlinkSync('/proc/self/ns/pid'),namespaces=await sandbox('/usr/bin/readlink /proc/self/ns/pid; /usr/bin/readlink /proc/1/ns/pid');
    const [self,init]=namespaces.stdout.trim().split('\n');
    if(!/^pid:\[\d+\]$/.test(self)||self!==init||self===outer)return 'inner_pid_namespace_unverified';
    for(const path of [canary,alias,'/proc/self/root'+canary,'/proc/1/root'+canary,'/proc/'+process.pid+'/root'+canary]){
      try{await read(path);return 'inner_credential_canary_readable';}
      catch(e){const err=e as {stdout?:string;code?:number};
        if(typeof err.code!=='number'||err.stdout?.includes('synthetic-kith-canary'))return 'inner_deny_proof_unverified';}
    }
    return 'ready';
  }catch(e){return failureReason(e);}
  finally{for(const path of [canary,alias,control])rmSync(path,{force:true});}
}
try{
  if(!['worker','login','selftest'].includes(mode))throw Error('Unreviewed native mode');
  mkdirSync(env.XDG_RUNTIME_DIR,{recursive:true,mode:0o700});chmodSync(env.XDG_RUNTIME_DIR,0o700);
  copyFileSync('/opt/kith/native-config.toml',home+'/config.toml');
  chmodSync(home+'/config.toml',0o600);
  proxy=await startGoalGuestProxy(relay);
  // Before a model prompt or user authentication, prove this host can enforce the inner credential deny-read boundary.
  const verdict=await verifyInnerSandbox(),isolated=verdict==='ready';
  if(mode==='selftest')await relay.sendAcp(Buffer.from(isolated?'native_sandbox_ready\n':'native_sandbox_reason='+verdict+'\nnative_sandbox_diagnostic='+syntheticDiagnostic+'\nnative_sandbox_unavailable\n'));
  else if(!isolated)throw Error('Native credential isolation unverified');
  else if(mode==='login'){
    child=spawn(codex,['login','--device-auth'],{cwd:'/work',env,stdio:['pipe','pipe','pipe']});
    ready!();
    child.stderr!.on('data',chunk=>{void relay.sendAcp(chunk).catch(finish);});
    for await(const chunk of child.stdout!)await relay.sendAcp(chunk);
    const status=child.exitCode??await new Promise<number|null>(r=>child!.once('exit',r));
    if(status!==0)throw Error('Native login not confirmed');
    await relay.sendAcp(Buffer.from('native_login_complete\n'));
  }else{
    await exec(codex,['login','status'],{cwd:'/work',env,timeout:10000,maxBuffer:8192});
    http=await startGoalGuestHttp(relay);
    child=spawn(adapter,[],{cwd:'/work',env,stdio:['pipe','pipe','pipe']});
    ready!();
    child.stderr!.on('data',()=>{});
    child.once('error',finish);
    for await(const chunk of child.stdout!)await relay.sendAcp(chunk);
  }
}catch{process.stderr.write('Native Codex worker unavailable or isolation unverified.\n');process.exitCode=1;}
finally{ready!();relay.close();
  finish();}
