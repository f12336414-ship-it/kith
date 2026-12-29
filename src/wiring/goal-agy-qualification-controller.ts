import {randomUUID} from 'node:crypto';
import {nativeAuthMountTarget,type GoalNativeAuthVolume} from '../contracts/goal-acp-sandbox.js';
import type {AcpProcessTransport} from '../contracts/acp-transport.js';
import {GoalAcpDockerCli} from '../adapters/sandbox/goal-acp-docker-cli.js';
import {GoalAcpDockerSandbox} from '../adapters/sandbox/goal-acp-docker-sandbox.js';
import {GoalNativeEgress} from '../adapters/sandbox/goal-native-egress.js';
import {agyAuthorizationCode,agyAuthorizationMetadataDigest,parseAgyQualificationEvent} from '../adapters/sandbox/goal-agy-qualification-protocol.js';
import type {SqliteGoalAgyQualificationResources} from '../adapters/storage/sqlite-goal-agy-qualification.js';
import {AGY_LOGIN_HOSTS} from './goal-native-agy-qualification.js';
type Stage='selftest'|'authorization_metadata'|'login';
interface ReviewAuthority{
  /** Trusted source-reviewed image policy, not a caller-supplied manifest or environment flag. */
  reviewedImage(imageId:string):boolean;
  /** Optional hard daemon pin for explicitly reviewed local setup entrypoints. */
  reviewedDaemon?(daemonId:string):boolean;
  /** One explicit local-owner decision for this login-only operation. Never called by a scheduler. */
  authorizeLogin(imageId:string,volume:GoalNativeAuthVolume):Promise<boolean>;
  /** The accounts.google.com hostname alone is not enough: review the pinned client and redirect URI. */
  reviewAuthorizationUrl(url:string,imageId:string):boolean;
}
/** No reviewed AGY qualification login image has been admitted yet. Real entrypoints must use this authority until review changes it. */
export const UNQUALIFIED_AGY_AUTHORITY:ReviewAuthority=Object.freeze({reviewedImage:()=>false,authorizeLogin:async()=>false,reviewAuthorizationUrl:()=>false});
interface Options{
  cli:GoalAcpDockerCli;resources:SqliteGoalAgyQualificationResources;authority:ReviewAuthority;now?:()=>number;
}
interface Request{
  stage:Stage;imageId:string;volume:GoalNativeAuthVolume;proxyUrl?:string;signal:AbortSignal;
  /** Explicit private owner handoff. The controller never logs the URL or pasted code. */
  ownerCode?:(officialAuthorizationUrl:string,signal:AbortSignal)=>Promise<string>;
  networkStillReviewed?:()=>Promise<boolean>;
  onBlockedHost?:(host:string)=>void;
  onDiagnostic?:(code:string)=>void;
}
export interface AgyQualificationResult{
  state:'qualification_required';productionReady:false;
  observation:'none'|'protocol_preflight_passed_auth_required'|'authorization_metadata_observed'|'local_auth_present';
  authorizationMetadataDigest?:string;
  stopped:'not_started'|'confirmed'|'unverified';reason:'unreviewed_image'|'owner_authorization_required'|'protocol_unverified'|'login_unverified'|'login_route_unavailable'|'physical_stop_unverified'|'qualification_incomplete';
}
/** Setup-only controller; tests inject a synthetic reviewed-image authority and fake Docker CLI.
 * Never instantiate from Goal application or register a schedulable descriptor.
 */
export class GoalAgyQualificationController{
  constructor(private readonly d:Options){}
  async run(r:Request):Promise<AgyQualificationResult>{
    const blank:AgyQualificationResult={state:'qualification_required',productionReady:false,observation:'none',stopped:'not_started',reason:'unreviewed_image'};
    if(!/^[a-f0-9]{64}$/.test(r.imageId)||!['selftest','authorization_metadata','login'].includes(r.stage)||!this.d.authority.reviewedImage(r.imageId)||
      nativeAuthMountTarget(r.volume)!=='/home/kith/native-auth'||r.volume.providerId!==(r.stage==='login'?'agy':'agy-qualification-probe'))return blank;
    if(r.stage==='login'&&(!r.ownerCode||!await this.d.authority.authorizeLogin(r.imageId,r.volume)))return {...blank,reason:'owner_authorization_required'};
    const control=new AbortController(),signal=AbortSignal.any([r.signal,control.signal,AbortSignal.timeout(r.stage==='login'?900000:60000)]);
    signal.throwIfAborted();
    const id=randomUUID(),owner={id,taskId:'qualification:'+id,leaseToken:id},cli=this.d.cli;
    // Reuse the verified container admission and durable cleanup path, but only the two fixed setup modes.
    const setupCli:GoalAcpDockerCli={
      command:cli.command.bind(cli),daemon:async()=>{const daemon=await cli.daemon();
        if(this.d.authority.reviewedDaemon&&!this.d.authority.reviewedDaemon(daemon))throw Error('Qualification daemon not reviewed');return daemon;},checkImage:cli.checkImage.bind(cli),checkAuthVolume:cli.checkAuthVolume.bind(cli),
      create:(name,resource,image,attempt,volume)=>{signal.throwIfAborted();return cli.create(name,resource,image,attempt,volume,r.stage==='selftest'?'selftest':'login');},
      find:cli.find.bind(cli),owned:cli.owned.bind(cli),absent:cli.absent.bind(cli),attach:(container,stop)=>{signal.throwIfAborted();return cli.attach(container,stop);},
    };
    const sandbox=new GoalAcpDockerSandbox(this.d.resources,setupCli,this.d.now??Date.now);
    const egress=new GoalNativeEgress(AGY_LOGIN_HOSTS,undefined,undefined,r.proxyUrl);
    const routeReviewed=async()=>!signal.aborted&&(!r.networkStillReviewed||await r.networkStillReviewed())&&!signal.aborted;
    let transport:AcpProcessTransport|undefined,metadataDigest:string|undefined,observation:AgyQualificationResult['observation']='none',stopped:AgyQualificationResult['stopped']='not_started';
    const abort=()=>{void transport?.stop().catch(()=>{});};
    signal.addEventListener('abort',abort,{once:true});
    try{
      if(!await routeReviewed())throw Error('Reviewed route changed');
      transport=await sandbox.factory(owner,r.imageId,{active:()=>!signal.aborted,model:async()=>{throw Error('Qualification model denied');},
        mcp:async()=>{throw Error('Qualification MCP denied');},tunnel:async(host,port,s)=>{
          if(r.stage!=='login'||!await routeReviewed()){
            if(r.stage==='login'){r.onBlockedHost?.(host);console.warn('[kith] AGY login egress blocked or failed for host:',host);}
            throw Error('Qualification network denied');
          }
          let tunnel;
          try{tunnel=await egress.open(host,port,AbortSignal.any([signal,s]));}
          catch(e){
            r.onBlockedHost?.(host);
            console.warn('[kith] AGY login egress blocked or failed for host:',host);
            throw e;
          }
          let allowed=false;
          try{allowed=await routeReviewed();if(allowed)return tunnel;}
          finally{if(!allowed)tunnel.close();}
          throw Error('Reviewed route changed');}},
        false,{volume:r.volume,requiredMode:'qualification-only'}).open({lane:'task',taskId:owner.taskId,cwd:'/work',mcpServers:[],signal,onPermission:async()=>({outcome:'cancelled',reason:'Qualification has no tools'})});
      signal.throwIfAborted();
      observation=await this.observe(transport,r,signal,digest=>{metadataDigest=digest;});
    }catch{}
    finally{
      control.abort();
      signal.removeEventListener('abort',abort);
      try{
        if(transport){
          const diag=transport.diagnostic().match(/^kith_agy_login_diag=([a-z0-9_]{1,40})$/m)?.[1];
          if(diag&&r.stage==='login'){
            r.onDiagnostic?.(diag);
            console.warn('[kith] AGY login diagnostic:',diag);
          }
          await transport.stop();stopped='confirmed';
        }
        else if(this.d.resources.outstanding().some(x=>x.attemptId===id))stopped='unverified';
      }catch{stopped='unverified';}
    }
    if(stopped!=='confirmed')return {...blank,stopped,reason:stopped==='unverified'?'physical_stop_unverified':r.stage==='login'?'login_unverified':'protocol_unverified'};
    return {...blank,observation,stopped,...(metadataDigest&&observation==='authorization_metadata_observed'?{authorizationMetadataDigest:metadataDigest}:{}),reason:observation==='none'?r.stage==='login'?'login_unverified':'protocol_unverified':'qualification_incomplete'};
  }
  private async observe(transport:AcpProcessTransport,r:Request,signal:AbortSignal,metadata:(digest:string)=>void):Promise<AgyQualificationResult['observation']>{
    const reader=transport.readable.getReader(),decoder=new TextDecoder(),encoder=new TextEncoder();
    let buffer='',used=0,urlSeen=false;
    try{
      for(;;){
        signal.throwIfAborted();
        const chunk=await reader.read();
        if(chunk.done)break;
        used+=chunk.value.byteLength;
        if(used>32000)throw Error('Qualification output exceeded');
        buffer+=decoder.decode(chunk.value,{stream:true});
        for(let end;(end=buffer.indexOf('\n'))!==-1;){
          const event=parseAgyQualificationEvent(buffer.slice(0,end));
          buffer=buffer.slice(end+1);
          if(!event||event.kind==='blocked')return 'none';
          if(event.kind==='protocol')return r.stage==='selftest'&&!buffer.trim()?'protocol_preflight_passed_auth_required':'none';
          if(event.kind==='login_status')return r.stage==='login'&&!buffer.trim()?'local_auth_present':'none';
          if(event.kind==='authorization_url'){
            if(r.stage==='authorization_metadata'){
              const digest=agyAuthorizationMetadataDigest(event.url);
              if(!digest||buffer.trim())return 'none';
              metadata(digest);return 'authorization_metadata_observed';
            }
            if(r.stage!=='login'||urlSeen||!r.ownerCode||!this.d.authority.reviewAuthorizationUrl(event.url,r.imageId))return 'none';
            urlSeen=true;
            signal.throwIfAborted();
            let cancel:()=>void=()=>{};
            const aborted=new Promise<never>((_,reject)=>{
              cancel=()=>reject(Error('Qualification owner wait cancelled'));
              signal.addEventListener('abort',cancel,{once:true});
              if(signal.aborted)cancel();
            });
            const response=await Promise.race([r.ownerCode(event.url,signal),aborted]).finally(()=>signal.removeEventListener('abort',cancel));
            const code=agyAuthorizationCode(response);
            if(!code||signal.aborted)return 'none';
            const writer=transport.writable.getWriter();
            try{await writer.write(encoder.encode(JSON.stringify({kind:'authorization_code',code})+'\n'));}
            finally{writer.releaseLock();}
          }
        }
      }
      return 'none';
    }finally{reader.releaseLock();}
  }
}
