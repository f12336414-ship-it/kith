import {spawnSync} from 'node:child_process';
import {mkdtempSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
function run(cmd,args){
  const r=spawnSync(cmd,args,{stdio:'inherit'});
  if(r.error||r.status!==0)throw Error(cmd+' '+args.join(' ')+' failed: '+(r.error?.message??r.status));
}
try{
  run('docker',['version']);
  run('npm',['run','check:arch']);
  run('npm',['run','typecheck']);
  run('npm',['run','build']);
  const {WslDockerSandbox}=await import('../dist/adapters/sandbox/wsl-docker-sandbox.js');
  const sandbox=new WslDockerSandbox({enabled:true,image:'local/debian:13'});
  for(const profile of ['base','node24']){
    const result=await sandbox.provision(profile,{setAsDefault:false});
    if(!result.ok)throw Error('Actual sandbox provisioning failed: '+profile);
    console.log('Actual verified Docker profile',profile,result.image);
  }
  const context=mkdtempSync(join(tmpdir(),'kith-goal-acp-image-'));
  try{
    for(const f of ['Dockerfile','acp-entry.mjs'])copyFileSync('tests/goal-acp-fixture/'+f,join(context,f));
    for(const f of ['goal-acp-guest-relay.js','goal-acp-relay-frame.js','goal-acp-guest-tunnels.js'])copyFileSync('dist/adapters/sandbox/'+f,join(context,f));
    run('docker',['--host=unix:///var/run/docker.sock','build','-t','kith-goal-acp-fixture:local',context]);
  }finally{rmSync(context,{recursive:true,force:true});}
  const image=spawnSync('docker',['--host=unix:///var/run/docker.sock','image','inspect','kith-goal-acp-fixture:local','--format','{{.Id}}'],{encoding:'utf8'});
  if(image.status!==0||!/^sha256:[a-f0-9]{64}$/.test(image.stdout.trim()))throw Error('ACP fixture image identity unavailable');
  process.env.KITH_GOAL_ACP_FIXTURE_IMAGE=image.stdout.trim();
  const opencode=spawnSync(process.execPath,['scripts/build-goal-acp-image.mjs'],{encoding:'utf8',stdio:['ignore','pipe','inherit']});
  if(opencode.status!==0||!/^sha256:[a-f0-9]{64}$/.test(opencode.stdout.trim()))throw Error('Pinned actual ACP image unavailable');
  process.env.KITH_GOAL_OPENCODE_IMAGE=opencode.stdout.trim();
  const chrome=process.env.KITH_GOAL_BROWSER_BIN??spawnSync('sh',['-c','command -v google-chrome || command -v chromium || command -v chromium-browser'],{encoding:'utf8'}).stdout?.trim();
  if(!chrome)throw Error('Actual Chromium binary unavailable for browser acceptance');
  process.env.KITH_GOAL_BROWSER_BIN=chrome;
  process.env.KITH_GOAL_REQUIRE_ONBOARDING_MATRIX='1';
  run(process.execPath,['--test','tests/*.test.mjs']);
} catch(e){console.error('Real Docker acceptance gate failed:',e.message);process.exitCode=1;}
