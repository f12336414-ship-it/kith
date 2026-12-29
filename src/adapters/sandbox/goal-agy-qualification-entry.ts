/**
 * Setup-only image entry. No arbitrary ACP transport, prompt, model, tool, or worker mode is exposed.
 * This candidate is not a reviewed production AGY guest. A separate approved owner runner is required.
 */
import {spawn,execFile,type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {lstatSync} from 'node:fs';
import {Readable,Writable} from 'node:stream';
import {startGoalAcpGuestRelay} from './goal-acp-guest-relay.js';
import {startGoalGuestProxy} from './goal-acp-guest-proxy.js';
import {agyInitializePassed,agyAuthenticationRequired,agyAuthorizationUrl,agyAuthorizationCode,type AgyQualificationEvent} from './goal-agy-qualification-protocol.js';
const exec=promisify(execFile);
const binary='/opt/kith/native/antigravity',mode=process.env.KITH_NATIVE_MODE,home=mode==='login'?'/home/kith/native-auth':'/home/kith';
const env={PATH:'/usr/bin:/bin:/usr/local/bin',HOME:home,USERPROFILE:home,XDG_CONFIG_HOME:home+'/.config',XDG_STATE_HOME:home+'/.local/state',
  XDG_DATA_HOME:home+'/.local/share',XDG_CACHE_HOME:home+'/.cache',NO_BROWSER:'1',LC_ALL:'C',
  ...(mode==='login'?{HTTP_PROXY:'http://127.0.0.1:18766',HTTPS_PROXY:'http://127.0.0.1:18766',ALL_PROXY:'http://127.0.0.1:18766',
    http_proxy:'http://127.0.0.1:18766',https_proxy:'http://127.0.0.1:18766',NO_PROXY:'127.0.0.1,localhost'}:{})};
let child:ChildProcess|undefined,proxy:Awaited<ReturnType<typeof startGoalGuestProxy>>|undefined,closed=false,urlIssued=false,codeUsed=false;
const finish=()=>{
  if(closed)return;
  closed=true;
  proxy?.close();
  child?.kill('SIGKILL');
};
const relay=startGoalAcpGuestRelay(Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  async data=>{
    if(mode!=='login'||!urlIssued||codeUsed||!child?.stdin||data.byteLength>5000)throw Error('Qualification input denied');
    const value=JSON.parse(Buffer.from(data).toString('utf8')) as {kind?:unknown;code?:unknown};
    const code=value?.kind==='authorization_code'&&Object.keys(value).length===2?agyAuthorizationCode(value.code):null;
    if(!code)throw Error('Qualification input invalid');
    codeUsed=true;
    await new Promise<void>((resolve,reject)=>child!.stdin!.write(code+'\n',e=>e?reject(e):resolve()));
    child.stdin.end();
  },finish);
const emit=(event:AgyQualificationEvent)=>relay.sendAcp(Buffer.from(JSON.stringify(event)+'\n'));
function waitExit(p:ChildProcess,timeout:number):Promise<number|null>{
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{p.kill('SIGKILL');reject(Error('Qualification timeout'));},timeout).unref();
    p.once('exit',code=>{clearTimeout(timer);resolve(code);});
    p.once('error',()=>{clearTimeout(timer);reject(Error('Qualification process unavailable'));});
  });
}
async function protocolProbe(){
  // The host cannot supply any ACP request. Only these two fixed messages are ever sent.
  const p=spawn(binary,['acp','--process-per-session','--sandbox','--disable-telemetry','--include-default-customizations=false'],{cwd:'/work',env,stdio:['pipe','pipe','pipe']});
  child=p;
  const exit=waitExit(p,30000);
  void exit.catch(()=>{});
  p.stderr.on('data',()=>{});
  let buffer='',bytes=0,initialized=false,authRequired=false;
  const decoder=new TextDecoder();
  const send=(msg:unknown)=>p.stdin.write(JSON.stringify(msg)+'\n');
  send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}});
  try{
    for await(const chunk of p.stdout){
      bytes+=Buffer.byteLength(chunk);
      if(bytes>128000)throw Error('Protocol output exceeded');
      buffer+=decoder.decode(chunk,{stream:true});
      for(let end;(end=buffer.indexOf('\n'))!==-1;){
        const row=JSON.parse(buffer.slice(0,end));buffer=buffer.slice(end+1);
        if(!initialized){
          if(!agyInitializePassed(row))throw Error('Protocol initialization unverified');
          initialized=true;
          send({jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:'/work',mcpServers:[]}});
        }else{
          if(!agyAuthenticationRequired(row))throw Error('Expected unauthenticated protocol failure');
          authRequired=true;break;
        }
      }
      if(authRequired)break;
    }
    if(!initialized||!authRequired)throw Error('Protocol preflight incomplete');
  }finally{p.kill('SIGKILL');await exit.catch(()=>{});}
  await emit({kind:'protocol',state:'initialize_passed_auth_required'});
}
async function localStatus(){
  try{await exec(binary,['login','--status'],{cwd:'/work',env,timeout:15000,maxBuffer:32768});return true;}
  catch(e){if((e as {code?:unknown}).code===1)return false;throw Error('Login status unavailable');}
}
function loginDiag(text:string,status:number|null):string{
  if(/select a plan/i.test(text))return 'plan_selection_required';
  if(/x509:|tls:/i.test(text))return 'tls_error';
  if(/502|bad gateway|tunnel/i.test(text))return 'bad_gateway';
  if(/token exchange failed|invalid_grant/i.test(text))return 'token_exchange_failed';
  if(/keyring|keychain|secret\.service|failed to save/i.test(text))return 'keyring_error';
  if(/no license|ineligible|not eligible|tos_violation/i.test(text))return 'account_ineligible';
  if(/login cancelled/i.test(text))return 'login_cancelled';
  return 'exit_'+(status??'null');
}
async function loginOnly(){
  const dir=lstatSync(home);
  if(!dir.isDirectory()||dir.isSymbolicLink()||dir.uid!==process.getuid?.())throw Error('Dedicated qualification HOME not writable by guest user');
  proxy=await startGoalGuestProxy(relay);
  if(await localStatus()){await emit({kind:'login_status',state:'local_auth_present'});return;}
  // No ACP process or model prompt is launched by the login mode.
  const p=spawn(binary,['login','--no-browser'],{cwd:'/work',env,stdio:['pipe','pipe','pipe']});
  child=p;
  let output='',postOutput='',urlWork:Promise<void>|undefined;
  const inspect=(bytes:Buffer)=>{
    if(urlIssued){postOutput=(postOutput+bytes.toString('utf8')).slice(-4096);return;}
    output=(output+bytes.toString('utf8')).slice(-16384);
    // Wait for a complete line before extracting the URL, never emit a partial authorization URL.
    const end=output.lastIndexOf('\n');
    if(end<0)return;
    const url=agyAuthorizationUrl(output.slice(0,end));
    if(url){
      urlIssued=true;output='';
      urlWork=emit({kind:'authorization_url',url}).catch(()=>{finish();throw Error('Owner handoff unavailable');});
      void urlWork.catch(()=>{});
    }
  };
  p.stdout.on('data',inspect);p.stderr.on('data',inspect);
  const status=await waitExit(p,14*60_000);
  await urlWork;
  if(status!==0||!urlIssued||!codeUsed){
    process.stderr.write('kith_agy_login_diag='+loginDiag(postOutput,status)+'\n');
    throw Error('Login interaction unverified');
  }
  if(!await localStatus()){
    process.stderr.write('kith_agy_login_diag=status_unverified\n');
    await emit({kind:'blocked',reason:'login_status_unverified'});return;
  }
  await emit({kind:'login_status',state:'local_auth_present'});
}
try{
  if(mode==='selftest')await protocolProbe();
  else if(mode==='login')await loginOnly();
  else {await emit({kind:'blocked',reason:'worker_disabled'});process.exitCode=1;}
}catch{
  await emit({kind:'blocked',reason:mode==='selftest'?'protocol_unverified':mode==='login'?'login_interaction_unverified':'qualification_failed'}).catch(()=>{});
  process.exitCode=1;
}finally{relay.close();finish();}
