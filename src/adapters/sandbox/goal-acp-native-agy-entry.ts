import {spawn} from 'node:child_process';
import {Readable,Writable} from 'node:stream';
import {mkdirSync,copyFileSync,lstatSync,chmodSync} from 'node:fs';
import {startGoalAcpGuestRelay} from './goal-acp-guest-relay.js';
import {startGoalGuestHttp} from './goal-acp-guest-http.js';
import {startGoalGuestProxy} from './goal-acp-guest-proxy.js';

const binary='/opt/kith/native/antigravity';
const authRoot='/home/kith/native-auth/.gemini/antigravity-cli';
const homeCli='/home/kith/.gemini/antigravity-cli';
const mode=process.env.KITH_NATIVE_MODE??'worker';
const authFiles=['antigravity-oauth-token-unified','antigravity-oauth-token-unified-session','cache/onboarding.json'];

type Failure='native_startup_unavailable'|'native_login_unavailable'|'native_adapter_unavailable'|'inner_permission_configuration_rejected';
let workerFailure:Failure='native_startup_unavailable';

const env={
  PATH:'/usr/local/bin:/usr/bin:/bin',
  HOME:'/home/kith',
  XDG_CONFIG_HOME:'/home/kith/.config',
  XDG_STATE_HOME:'/home/kith/.local/state',
  XDG_DATA_HOME:'/home/kith/.local/share',
  XDG_CACHE_HOME:'/home/kith/.cache',
  NO_BROWSER:'1',
  LC_ALL:'C',
  HTTP_PROXY:'http://127.0.0.1:18766',
  HTTPS_PROXY:'http://127.0.0.1:18766',
  ALL_PROXY:'http://127.0.0.1:18766',
  http_proxy:'http://127.0.0.1:18766',
  https_proxy:'http://127.0.0.1:18766',
  NO_PROXY:'127.0.0.1,localhost',
};

let child:ReturnType<typeof spawn>|undefined;
let proxy:Awaited<ReturnType<typeof startGoalGuestProxy>>|undefined;
let http:Awaited<ReturnType<typeof startGoalGuestHttp>>|undefined;
let closed=false;
let ready:()=>void;
const started=new Promise<void>(r=>{ready=r;});

const finish=()=>{
  if(closed)return;
  closed=true;
  proxy?.close();
  http?.close();
  child?.kill('SIGKILL');
};

const relay=startGoalAcpGuestRelay(
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  async data=>{
    await started;
    if(!child?.stdin)throw Error('Native ACP not ready');
    await new Promise<void>((resolve,reject)=>child!.stdin!.write(data,e=>e?reject(e):resolve()));
  },
  finish,
);

function stageRegularFile(src:string,dst:string,required:boolean):void{
  let stat;
  try{stat=lstatSync(src);}catch(e){
    if(!required)return;
    throw e;
  }
  if(!stat.isFile()||stat.isSymbolicLink()||(required&&stat.size<=0))throw Error('Invalid auth file');
  copyFileSync(src,dst);
  chmodSync(dst,0o600);
}

try{
  if(mode!=='worker')throw Error('Unreviewed native mode');
  workerFailure='native_login_unavailable';
  mkdirSync(homeCli+'/cache',{recursive:true,mode:0o700});
  for(const rel of authFiles)stageRegularFile(authRoot+'/'+rel,homeCli+'/'+rel,rel==='antigravity-oauth-token-unified');

  workerFailure='inner_permission_configuration_rejected';
  copyFileSync('/opt/kith/agy-settings.json',homeCli+'/settings.json');
  chmodSync(homeCli+'/settings.json',0o400);

  workerFailure='native_adapter_unavailable';
  proxy=await startGoalGuestProxy(relay);
  http=await startGoalGuestHttp(relay);
  child=spawn(binary,['acp','--process-per-session','--sandbox','--disable-telemetry','--include-default-customizations=false'],{cwd:'/work',env,stdio:['pipe','pipe','pipe']});
  ready!();
  child.stderr!.on('data',()=>{});
  child.once('error',finish);
  for await(const chunk of child.stdout!)await relay.sendAcp(chunk);
}catch{
  process.stderr.write('kith_native_error='+workerFailure+'\n');
  process.exitCode=1;
}finally{
  ready!();
  relay.close();
  finish();
}
