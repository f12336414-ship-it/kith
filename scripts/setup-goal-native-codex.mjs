// Explicit local-owner setup only. No existing host credential files are read or copied.
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {GoalAcpDockerCli} from '../dist/adapters/sandbox/goal-acp-docker-cli.js';
import {connectGoalAcpRelay} from '../dist/adapters/sandbox/goal-acp-host-relay.js';
import {GoalNativeEgress} from '../dist/adapters/sandbox/goal-native-egress.js';
import {nativeCodexConfig} from '../dist/wiring/goal-native-config.js';
/** Only standalone result markers are evidence; never count diagnostic prose as an attestation. */
export function nativeSelftestResult(output,requireReady=false){
  const verdicts=output.split('\n').filter(line=>line==='native_sandbox_ready'||line==='native_sandbox_unavailable');
  if(verdicts.length!==1)throw Error('Native sandbox returned no unambiguous isolation verdict');
  const state=verdicts[0]==='native_sandbox_ready'?'ready':'unavailable';
  if(requireReady&&state!=='ready')throw Error('Native Codex target requires verified isolation: unavailable');
  return state;
}
async function setup(args){
const requireReady=args.includes('--require-ready');
const [mode,image,connection,profile='']=args.filter(arg=>arg!=='--require-ready');
if(!['--selftest','--confirm-native-login'].includes(mode)||!image||mode==='--confirm-native-login'&&(!connection||requireReady))throw Error('Usage: setup-goal-native-codex.mjs --selftest [--require-ready] IMAGE_ID | --confirm-native-login IMAGE_ID CONNECTION_ID [PROFILE_ID]');
const cfg=nativeCodexConfig(image.replace(/^sha256:/,''),mode==='--selftest'?'selftest:'+randomUUID():connection,profile,process.env.KITH_NATIVE_PROXY_URL);
const cli=new GoalAcpDockerCli(),daemon=await cli.daemon(),id=randomUUID(),name='kith-native-setup-'+id;
const selftest=mode==='--selftest',volume=cfg.volume,abort=new AbortController();
let container,created=false,transport;
try{
  await cli.checkImage(cfg.imageId);
  if(!(await cli.command(['volume','ls','--filter','name=^'+volume.name+'$','--format','{{.Name}}']))){
    await cli.command(['volume','create','--driver','local','--label','kith.native.profile='+volume.profile,volume.name]);
    created=true;
  }
  await cli.checkAuthVolume(volume);
  if(await cli.command(['container','ls','--all','--filter','volume='+volume.name,'--format','{{.ID}}']))throw Error('Native credential volume is already in use; stop Kith before setup');
  if(created)await cli.command(['run','--rm','--network=none','--read-only','--cap-drop=ALL','--cap-add=CHOWN','--security-opt=no-new-privileges=true','--user=0:0','--mount','type=volume,src='+volume.name+',dst=/home/kith/codex,volume-nocopy','--entrypoint=/usr/bin/chown','sha256:'+cfg.imageId,'65532:65532','/home/kith/codex']);
  if(await cli.daemon()!==daemon)throw Error('Docker daemon changed');
  container=await cli.create(name,id,cfg.imageId,id,volume,selftest?'selftest':'login');
  if(!await cli.owned(container,id,id,cfg.imageId,name,volume))throw Error('Native setup container ownership unverified');
  const stop=async()=>{
    abort.abort();
    if(await cli.daemon()!==daemon||!await cli.owned(container,id,id,cfg.imageId,name,volume))throw Error('Cannot verify native setup container ownership');
    await cli.command(['container','rm','--force',container]);
    if(!await cli.absent(container))throw Error('Native setup container still present');
  };
  const egress=new GoalNativeEgress(cfg.hosts,undefined,undefined,cfg.proxyUrl);
  transport=connectGoalAcpRelay(cli.attach(container,stop),{active:()=>!abort.signal.aborted,model:async()=>{throw Error('No model during setup');},mcp:async()=>{throw Error('No tools during setup');},tunnel:(host,port,signal)=>selftest?Promise.reject(Error('No network during selftest')):egress.open(host,port,signal)});
  const reader=transport.readable.getReader(),decoder=new TextDecoder();let output='';
  const timer=setTimeout(()=>{abort.abort();void transport.stop().catch(()=>{});},selftest?60000:900000);
  const interrupt=()=>{abort.abort();void transport.stop().catch(()=>{});};
  process.once('SIGINT',interrupt);process.once('SIGTERM',interrupt);
  try{
    for(;;){
      const chunk=await reader.read();
      if(chunk.done)break;
      const line=decoder.decode(chunk.value,{stream:true});output=(output+line).slice(-8192);
      if(!selftest)process.stdout.write(line);
      if(/native_(sandbox_ready|sandbox_unavailable|login_complete)\n/.test(output))break;
    }
  }catch(e){if(!/native_(sandbox_ready|sandbox_unavailable|login_complete)\n/.test(output))throw e;}
  finally{clearTimeout(timer);process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',interrupt);}
  if(selftest){
    const reason=output.match(/native_sandbox_reason=([a-z_]+)/)?.[1];
    const diagnostic=output.match(/native_sandbox_diagnostic=([^\n]*)/)?.[1];
    if(selftest&&diagnostic)console.log('Synthetic isolation diagnostic: '+diagnostic);
    const state=nativeSelftestResult(output,requireReady);
    console.log('Native Codex sandbox: '+state+(state==='unavailable'?' ('+(reason??'isolation unverified')+'; credential-backed execution remains disabled)':''));
  }else if(!output.includes('native_login_complete\n'))throw Error('Native login was not confirmed');
}finally{
  if(transport)await transport.stop().catch(()=>{});
  if(container&&await cli.daemon()===daemon&&!await cli.absent(container)){
    if(!await cli.owned(container,id,id,cfg.imageId,name,volume))throw Error('Native cleanup identity unavailable');
    await cli.command(['container','rm','--force',container]);
    if(!await cli.absent(container))throw Error('Native setup cleanup unverified');
  }
  if(selftest&&created)await cli.command(['volume','rm',volume.name]);
}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await setup(process.argv.slice(2));
