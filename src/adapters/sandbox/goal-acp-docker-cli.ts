import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {Readable,Writable} from 'node:stream';
import {nativeAuthMountTarget,type GoalNativeAuthVolume} from '../../contracts/goal-acp-sandbox.js';
import type {AcpProcessTransport} from '../../contracts/acp-transport.js';
const exec=promisify(execFile);
const host='--host=unix:///var/run/docker.sock';
const environment=()=>({PATH:process.env.PATH??'/usr/bin:/bin',HOME:'/nonexistent',DOCKER_CONFIG:'/nonexistent'});
const idPattern=/^[a-f0-9]{64}$/;
export class GoalAcpDockerCli{
  async command(args:string[]){
    const result=await exec('docker',[host,...args],{env:environment(),timeout:15000,maxBuffer:2*1024*1024,windowsHide:true});
    return result.stdout.trim();
  }
  async daemon(){
    const id=await this.command(['info','--format','{{.ID}}']);
    if(!id||id.length>128||/[\r\n]/.test(id))throw Error('Docker daemon identity unavailable');
    return id;
  }
  async checkImage(image:string){
    if(!idPattern.test(image))throw Error('Require immutable local image ID');
    const data=JSON.parse(await this.command(['image','inspect','sha256:'+image]));
    const item=data[0];
    if(data.length!==1||item?.Id!=='sha256:'+image||Object.keys(item.Config?.Volumes??{}).length)throw Error('Unapproved image or implicit volumes');
  }
  async checkAuthVolume(volume:GoalNativeAuthVolume){
    if(!nativeAuthMountTarget(volume))throw Error('Invalid native credential volume');
    const data=JSON.parse(await this.command(['volume','inspect',volume.name])),v=data[0];
    if(data.length!==1||v.Name!==volume.name||v.Driver!=='local'||Object.keys(v.Options??{}).length||v.Labels?.['kith.native.profile']!==volume.profile||volume.providerId!==undefined&&v.Labels?.['kith.native.provider']!==volume.providerId)throw Error('Native credential volume not reviewed');
  }
  create(name:string,id:string,image:string,attempt:string,volume?:GoalNativeAuthVolume,nativeMode:'worker'|'login'|'selftest'='worker'){
    if(nativeMode!=='worker'&&!volume)throw Error('Native setup requires dedicated credential volume');
    const target=volume?nativeAuthMountTarget(volume):null;
    if(volume&&!target)throw Error('Invalid native credential mount');
    return this.command(['create','--name',name,'--label','kith.goal.resource='+id,'--label','kith.goal.attempt='+attempt,
      '--network=none','--read-only','--cap-drop=ALL','--security-opt=no-new-privileges=true','--ipc=none','--cgroupns=private','--init',
      '--pids-limit=128','--cpus=2','--memory=1g','--memory-swap=1g','--restart=no','--log-driver=none','--user=65532:65532',
      '--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777','--tmpfs','/work:rw,nosuid,nodev,size=64m,mode=1777',
      '--tmpfs','/home/kith:rw,nosuid,nodev,size=64m,mode=1777','--workdir=/work','--env','HOME=/home/kith',
      ...(volume?['--mount','type=volume,src='+volume.name+',dst='+target+',volume-nocopy','--env','KITH_NATIVE_MODE='+nativeMode,...(volume.providerId?['--label','kith.native.provider='+volume.providerId]:[])]:[]),'--interactive','--entrypoint=/usr/local/bin/node','sha256:'+image,'/opt/kith/acp-entry.mjs']);
  }
  async find(name:string){
    const result=await this.command(['container','ls','--all','--no-trunc','--filter','name=^/'+name+'$','--format','{{.ID}}']);
    if(!result)return null;
    if(!idPattern.test(result))throw Error('Ambiguous container identity');
    return result;
  }
  async owned(id:string,resource:string,attempt:string,image:string,name:string,volume?:GoalNativeAuthVolume|null){
    if(!idPattern.test(id))return false;
    const target=volume?nativeAuthMountTarget(volume):null;
    if(volume&&!target)return false;
    const data=JSON.parse(await this.command(['container','inspect',id]));
    const item=data[0],h=item?.HostConfig,c=item?.Config;
    return data.length===1&&item.Id===id&&item.Name==='/'+name&&item.Image==='sha256:'+image&&c?.Labels?.['kith.goal.resource']===resource&&c?.Labels?.['kith.goal.attempt']===attempt&&
      h?.ReadonlyRootfs===true&&h.NetworkMode==='none'&&h.Privileged===false&&h.PidMode===''&&h.IpcMode==='none'&&c.User==='65532:65532'&&
      h.CapDrop?.includes('ALL')&&h.SecurityOpt?.includes('no-new-privileges=true')&&(!volume?.providerId||c?.Labels?.['kith.native.provider']===volume.providerId)&&!(item.Mounts??[]).some((m:{Type:string;Name?:string;Destination?:string})=>m.Type!=='tmpfs'&&!(volume&&m.Type==='volume'&&m.Name===volume.name&&m.Destination===target))&&(!volume||(item.Mounts??[]).some((m:{Type:string;Name?:string;Destination?:string})=>m.Type==='volume'&&m.Name===volume.name&&m.Destination===target));
  }
  async absent(id:string){
    if(!idPattern.test(id))return false;
    const result=await this.command(['container','ls','--all','--no-trunc','--filter','id='+id,'--format','{{.ID}}']);
    return result===''; 
  }
  attach(id:string,stop:()=>Promise<void>):AcpProcessTransport{
    if(!idPattern.test(id))throw Error('Container identity unavailable');
    const child=spawn('docker',[host,'start','--attach','--interactive',id],{env:environment(),stdio:['pipe','pipe','pipe'],windowsHide:true});
    let stderr='';
    child.stderr.on('data',(b:Buffer)=>{stderr=(stderr+b.toString('utf8')).slice(-2000);});
    const exited=new Promise<Error>(resolve=>{
      child.once('error',()=>resolve(Error('Docker ACP attachment failed')));
      child.once('exit',()=>resolve(Error('Docker ACP attachment exited')));
    });
    return {readable:Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,writable:Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,exited,cwd:'/work',mcpServers:[],authMethod:'',diagnostic:()=>stderr,
      stop:async()=>{try{await stop();}finally{child.kill();}}};
  }
}
