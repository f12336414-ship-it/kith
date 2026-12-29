import type {AcpTransportFactory,AcpProcessTransport} from '../../contracts/acp-transport.js';
import type {GoalAcpResource,GoalAcpResourceJournal,GoalExecutionOwner,GoalNativeAuthVolume} from '../../contracts/goal-acp-sandbox.js';
import type {AgentSessionOptions} from '../../contracts/ports.js';
import {GoalAcpDockerCli} from './goal-acp-docker-cli.js';
import {connectGoalAcpRelay,type RelayServices} from './goal-acp-host-relay.js';

/** Only host-reviewed images, no host filesystem, credentials, network or arbitrary commands. */
export class GoalAcpDockerSandbox{
  constructor(private readonly journal:GoalAcpResourceJournal,private readonly cli=new GoalAcpDockerCli(),private readonly now=Date.now){}
  factory(attempt:GoalExecutionOwner,imageId:string,services?:RelayServices,gateway=false,native?:{volume:GoalNativeAuthVolume;requiredMode:string}):AcpTransportFactory{
    return {open:async options=>{const raw=await this.open(attempt,imageId,options,native?.volume);if(!services)return raw;
      const relay=connectGoalAcpRelay(raw,services);
      return gateway?{...relay,requiredMode:native?.requiredMode,mcpServers:[{type:'http',name:'kith_goal_gateway',url:'http://127.0.0.1:18765/mcp',headers:[]}]}:relay;}};
  }
  private async open(a:GoalExecutionOwner,imageId:string,o:AgentSessionOptions,volume?:GoalNativeAuthVolume):Promise<AcpProcessTransport>{
    if(o.lane!=='task'||o.taskId!==a.taskId||o.mcpServers.length||Object.keys(o.extraEnv??{}).length)throw Error('Invalid isolated ACP context');
    o.signal?.throwIfAborted();
    const daemon=await this.cli.daemon();
    await this.cli.checkImage(imageId);
    if(volume)await this.cli.checkAuthVolume(volume);
    const r=this.journal.reserve(a,daemon,imageId,this.now(),volume);
    if(!r)throw Error('Container admission rejected');
    try{
      if(await this.cli.daemon()!==daemon)throw Error('Docker daemon changed');
      const id=await this.cli.create(r.name,r.id,imageId,a.id,volume);
      if(!await this.cli.owned(id,r.id,a.id,imageId,r.name,volume)||!this.journal.bind(r.id,id))throw Error('Container ownership unverified');
      o.signal?.throwIfAborted();
      if(await this.cli.daemon()!==daemon||!this.journal.admitStart(r.id,a,this.now()))throw Error('Attempt fenced before container start');
      return this.cli.attach(id,async()=>{if(!await this.stop(r.id))throw Error('Container stop unverified');});
    }catch(e){
      await this.stop(r.id).catch(()=>false);
      throw e;
    }
  }
  async stop(resourceId:string){
    const r=this.journal.get(resourceId);
    if(!r)return false;
    if(r.cleaned)return true;
    if(await this.cli.daemon()!==r.daemonId)return false;
    const id=r.containerId??await this.cli.find(r.name);
    if(id){
      const absent=await this.cli.absent(id);
      if(!absent){
        if(!await this.cli.owned(id,r.id,r.attemptId,r.imageId,r.name,r.authVolume))return false;
        await this.cli.command(['container','rm','--force',id]).catch(()=>{});
      }
      if(!await this.cli.absent(id)||await this.cli.daemon()!==r.daemonId)return false;
      return this.journal.markStopped(r.id,'verified_container_absent:'+id,true);
    }
    if(r.startAdmitted)return false;
    // Unknown create may arrive late. Never admit a start; retain cleanup tombstone.
    return this.journal.markStopped(r.id,'container_start_never_admitted',false);
  }
  async reclaim(resource:GoalAcpResource){
    return this.stop(resource.id);
  }
}
