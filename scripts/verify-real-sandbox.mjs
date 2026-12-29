import {spawnSync} from 'node:child_process';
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
  run(process.execPath,['--test','tests/*.test.mjs']);
} catch(e){console.error('Real Docker acceptance gate failed:',e.message);process.exitCode=1;}
