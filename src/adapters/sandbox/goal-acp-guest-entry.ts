import {spawn} from 'node:child_process';
import {Readable,Writable} from 'node:stream';
import {startGoalAcpGuestRelay} from './goal-acp-guest-relay.js';
import {startGoalGuestHttp} from './goal-acp-guest-http.js';
const config={
  providers:{kith:{env:['KITH_RELAY_API_KEY'],package:'@opencode/ai/providers/openai-compatible',settings:{baseURL:'http://127.0.0.1:18765/v1'},models:{worker:{modelID:'worker',name:'Kith Worker',capabilities:{tools:true},limit:{context:65536,output:4096}}}}},
  // Kith owns the user-visible session title and coordinator's hard model-call budget.
  // OpenCode's otherwise hidden title generation would consume a one-shot planner/verifier turn.
  agents:{title:{disabled:true}},
  // Context and maintenance are handled by Kith; the guest never launches background compression.
  compaction:{auto:false,background:false},
  model:'kith/worker',permissions:[{action:'*',resource:'*',effect:'deny'},{action:'kith_goal_gateway_*',resource:'*',effect:'allow'}],
  policies:[{action:'provider.use',resource:'kith',effect:'allow'},{action:'mcp.use',resource:'kith_goal_gateway',effect:'allow'}]
};
let child:ReturnType<typeof spawn>|undefined;
let server:Awaited<ReturnType<typeof startGoalGuestHttp>>|undefined;
let closed=false;
let ready:()=>void;
const started=new Promise<void>(resolve=>{ready=resolve;});
const finish=()=>{if(closed)return;closed=true;
  server?.close();
  child?.kill('SIGKILL');
};
const relay=startGoalAcpGuestRelay(Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,async chunk=>{
  await started;
  if(!child?.stdin)throw Error('CLI not started');
  await new Promise<void>((resolve,reject)=>child!.stdin!.write(chunk,e=>e?reject(e):resolve()));
},finish);
try{
  server=await startGoalGuestHttp(relay);
  child=spawn('/usr/local/bin/opencode',['acp'],{cwd:'/work',stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/home/kith',XDG_CONFIG_HOME:'/home/kith/config',XDG_DATA_HOME:'/home/kith/data',
    KITH_RELAY_API_KEY:'local-relay-only',OPENCODE_CONFIG_CONTENT:JSON.stringify(config),OPENCODE_DISABLE_AUTOUPDATE:'true',OPENCODE_DISABLE_MODELS_FETCH:'true',OPENCODE_DISABLE_FREE_MODELS:'true',
    OPENCODE_DISABLE_CLAUDE_CODE:'true',OPENCODE_DISABLE_PROJECT_CONFIG:'true',OPENCODE_DISABLE_FILEWATCHER:'true'}});
  ready!();
  const cli=child;
  cli.stderr?.on('data',()=>{}); // Avoid leaking guest prompt or tool data through diagnostics.
  cli.on('error',()=>relay.close());
  cli.on('exit',()=>relay.close());
  for await(const chunk of cli.stdout!)await relay.sendAcp(chunk);
}finally{ready!();
  relay.close();
  finish();}
