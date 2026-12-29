// Opt-in synthetic live smoke only. The production Kith ACP guest remains network=none with a typed model relay.
import {spawn} from 'node:child_process';
import {Readable,Writable} from 'node:stream';
import {startGoalAcpGuestRelay} from './goal-acp-guest-relay.js';
import {startGoalGuestProxy} from './goal-acp-guest-proxy.js';
const model='opencode/deepseek-v4.1-flash-free';
const deny=[{action:'*',resource:'*',effect:'deny'}];
const policies=['provider.use','integration.use','integration.connect','tool.use','mcp.use','skill.use','plugin.use','websearch.use','experimental.server.pair'].map(action=>({action,resource:'*',effect:'deny'}));
policies.push({action:'provider.use',resource:'opencode',effect:'allow'},{action:'integration.use',resource:'opencode',effect:'allow'});
const config={model,default_agent:'build',agents:{build:{model,steps:1,permissions:deny},title:{disabled:true},summary:{disabled:true}},
  permissions:deny,policies,compaction:{auto:false,background:false},update:'disable',share:'disabled',automations:false,snapshots:false};
let child,proxy,closed=false,ready;
const started=new Promise(r=>{ready=r;});
const finish=()=>{if(closed)return;closed=true;proxy?.close();child?.kill('SIGKILL');};
const relay=startGoalAcpGuestRelay(Readable.toWeb(process.stdin),Writable.toWeb(process.stdout),async data=>{
  await started;if(!child?.stdin)throw Error('Smoke client unavailable');
  await new Promise((r,j)=>child.stdin.write(data,e=>e?j(e):r()));
},finish);
try{
  proxy=await startGoalGuestProxy(relay);
  const url='http://127.0.0.1:18766';
  // Clean environment, no project mounts, no payment credentials, no OAuth, no automatic model selection.
  child=spawn('/usr/local/bin/opencode',['acp'],{cwd:'/work',stdio:['pipe','pipe','pipe'],env:{
    PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/home/kith',XDG_CONFIG_HOME:'/home/kith/config',XDG_DATA_HOME:'/home/kith/data',XDG_CACHE_HOME:'/home/kith/cache',
    HTTPS_PROXY:url,HTTP_PROXY:url,ALL_PROXY:url,WSS_PROXY:url,https_proxy:url,http_proxy:url,all_proxy:url,wss_proxy:url,NO_PROXY:'127.0.0.1,localhost,::1',no_proxy:'127.0.0.1,localhost,::1',
    OPENCODE_CONFIG_CONTENT:JSON.stringify(config),OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_MODELS_FETCH:'true',
    OPENCODE_DISABLE_CLAUDE_CODE:'true',OPENCODE_DISABLE_PROJECT_CONFIG:'true',OPENCODE_DISABLE_FILEWATCHER:'true'}});
  ready();child.stderr.on('data',()=>{});child.once('error',finish);
  for await(const chunk of child.stdout)await relay.sendAcp(chunk);
}finally{ready();relay.close();finish();}
