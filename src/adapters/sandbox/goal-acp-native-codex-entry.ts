import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Readable,Writable} from 'node:stream';
import {mkdirSync,copyFileSync,writeFileSync,rmSync,chmodSync,symlinkSync,readlinkSync} from 'node:fs';
import {startGoalAcpGuestRelay} from './goal-acp-guest-relay.js';
import {startGoalGuestHttp} from './goal-acp-guest-http.js';
import {startGoalGuestProxy} from './goal-acp-guest-proxy.js';
const exec=promisify(execFile),codex='/opt/kith/native/node_modules/.bin/codex',adapter='/opt/kith/native/node_modules/.bin/codex-acp',home='/home/kith/codex';
const mode=process.env.KITH_NATIVE_MODE??'worker';
type IsolationFailure='inner_namespace_unavailable'|'inner_daemon_directory_unavailable'|'inner_sandbox_os_denied'|'inner_sandbox_binary_missing'|'inner_permission_configuration_rejected'|'inner_sandbox_command_failed'|'inner_allowed_command_unverified'|'inner_pid_namespace_unverified'|'inner_credential_canary_readable'|'inner_deny_proof_unverified';
let workerFailure:IsolationFailure|'native_startup_unavailable'|'native_login_unavailable'|'native_adapter_unavailable'='native_startup_unavailable';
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
function failureReason(e:unknown):IsolationFailure{
  const err=e as {stderr?:string;message?:string;code?:number|string};
  const text=String(err.stderr||err.message||'');
  if(mode==='selftest')syntheticDiagnostic=text.replace(/[\x00-\x1f\x7f]+/g,' ').slice(0,320);
  // Different kernels/LSMs can cause this denial; do not infer or relax a host setting.
  if(/no permissions? to create (?:a new |a |new )?namespace\b|(?:create|unshare)[^\n]{0,60}namespace[^\n]{0,80}(?:operation not permitted|permission denied|not allowed)/i.test(text))return 'inner_namespace_unavailable';
  if(/app-server socket directory/i.test(text))return 'inner_daemon_directory_unavailable';
  if(/operation not permitted|permission denied|not allowed|namespace.*denied/i.test(text))return 'inner_sandbox_os_denied';
  if(/bubblewrap|bwrap/i.test(text)&&/not found|no such file|missing/i.test(text))return 'inner_sandbox_binary_missing';
  if(/config|permission profile|unknown field|invalid value/i.test(text))return 'inner_permission_configuration_rejected';
  return 'inner_sandbox_command_failed';
}
async function verifyInnerSandbox():Promise<'ready'|IsolationFailure>{
  const canary=home+'/.kith-isolation-canary',control='/work/.kith-isolation-control',alias='/work/.kith-isolation-link';
  writeFileSync(canary,'synthetic-kith-canary\n',{mode:0o600});
  writeFileSync(control,'kith-sandbox-ok\n',{mode:0o600});
  rmSync(alias,{force:true});
  symlinkSync(canary,alias);
  // This fixed program runs as a single process in ONE inner sandbox. The launcher failing, a
  // partial transcript, an arbitrary nonzero exit or an unrelated filesystem error is not a deny.
  // The only paths passed in are our synthetic canary/control and the outer PID (no auth files).
  const check=String.raw`
    const fs=require('node:fs');
    const [outer,outerPid,canary,control,alias]=process.argv.slice(1);
    const verify=()=>{
      if(fs.readFileSync(control,'utf8')!=='kith-sandbox-ok\n')return 'inner_allowed_command_unverified';
      const self=fs.readlinkSync('/proc/self/ns/pid'),init=fs.readlinkSync('/proc/1/ns/pid');
      if(!/^pid:\[\d+\]$/.test(outer)||!/^pid:\[\d+\]$/.test(self)||self!==init||self===outer||
          !/^[1-9]\d*$/.test(outerPid)||(process.ppid>0?fs.readlinkSync('/proc/'+process.ppid+'/ns/pid')!==self:process.pid!==1))
        return 'inner_pid_namespace_unverified';
      const paths=[canary,alias,'/proc/self/root'+canary,'/proc/1/root'+canary,'/proc/'+outerPid+'/root'+canary];
      for(const path of paths){
        let fd;
        try{fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK);}
        catch(e){
          if(e.code==='ENOENT'||e.code==='EACCES'||e.code==='EPERM')continue;
          return 'inner_deny_proof_unverified';
        }
        fs.closeSync(fd);
        return 'inner_credential_canary_readable';
      }
      // Positive control remains readable in the exact context which produced all five denials.
      return fs.readFileSync(control,'utf8')==='kith-sandbox-ok\n'?'ready':'inner_allowed_command_unverified';
    };
    process.stdout.write('kith_native_inner_v1:'+verify()+'\n');
  `;
  try{
    const outer=readlinkSync('/proc/self/ns/pid');
    const result=await exec(codex,['sandbox','linux','--','/usr/local/bin/node','-e',check,outer,String(process.pid),canary,control,alias],{cwd:'/work',env,timeout:15000,maxBuffer:8192});
    for(const verdict of ['ready','inner_allowed_command_unverified','inner_pid_namespace_unverified','inner_deny_proof_unverified','inner_credential_canary_readable'] as const)
      if(result.stdout==='kith_native_inner_v1:'+verdict+'\n')return verdict;
    return 'inner_deny_proof_unverified';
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
  else if(verdict!=='ready'){workerFailure=verdict;throw Error('Native credential isolation unverified');}
  else if(mode==='login'){
    workerFailure='native_login_unavailable';
    child=spawn(codex,['login','--device-auth'],{cwd:'/work',env,stdio:['pipe','pipe','pipe']});
    ready!();
    child.stderr!.on('data',chunk=>{void relay.sendAcp(chunk).catch(finish);});
    for await(const chunk of child.stdout!)await relay.sendAcp(chunk);
    const status=child.exitCode??await new Promise<number|null>(r=>child!.once('exit',r));
    if(status!==0)throw Error('Native login not confirmed');
    await relay.sendAcp(Buffer.from('native_login_complete\n'));
  }else{
    workerFailure='native_login_unavailable';
    await exec(codex,['login','status'],{cwd:'/work',env,timeout:10000,maxBuffer:8192});
    workerFailure='native_adapter_unavailable';
    http=await startGoalGuestHttp(relay);
    child=spawn(adapter,[],{cwd:'/work',env,stdio:['pipe','pipe','pipe']});
    ready!();
    child.stderr!.on('data',()=>{});
    child.once('error',finish);
    for await(const chunk of child.stdout!)await relay.sendAcp(chunk);
  }
}catch{
  // Worker stderr crosses the trust boundary. Send only a closed, non-sensitive reason enum.
  process.stderr.write('kith_native_error='+workerFailure+'\n');process.exitCode=1;
}
finally{ready!();relay.close();
  finish();}
