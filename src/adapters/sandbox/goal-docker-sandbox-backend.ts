import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {nativeAuthMountTarget,type GoalAcpResource,type GoalAcpResourceJournal} from '../../contracts/goal-acp-sandbox.js';
import {canonicalNativeProtocolPolicy,LEGACY_NATIVE_CODEX_MODE,type GoalNativeLaunchProfile} from '../../contracts/goal-native-provider.js';
import type {GoalSandboxAvailability,GoalSandboxBackend,GoalSandboxDescriptor,GoalSandboxOwner,GoalSandboxOwnerRef,GoalSandboxOwnerRoute,GoalSandboxPlacementProof,GoalSandboxProfileRef,GoalSandboxServices,GoalSandboxStopProof,GoalSandboxTransportFactory} from '../../contracts/goal-sandbox-backend.js';
import {GoalAcpDockerCli} from './goal-acp-docker-cli.js';
import {GoalAcpDockerSandbox} from './goal-acp-docker-sandbox.js';
import {GoalNativeEgress} from './goal-native-egress.js';

export type DockerSandboxProfile={kind:'acp-api';imageId:string}|GoalNativeLaunchProfile;
type WorkerJournal=GoalAcpResourceJournal&{activeForAttempt(id:string):boolean;cleanupCandidates():readonly GoalAcpResource[]};
type AuxJournal=GoalAcpResourceJournal&{activeForSlot(id:string):boolean;recoverable():readonly GoalAcpResource[]};
const backend='docker';
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const sha=/^[a-f0-9]{64}$/;
const implementation=digest(['goal-docker-backend-v1',...['./goal-docker-sandbox-backend.js','./goal-acp-docker-cli.js','./goal-acp-docker-sandbox.js','./goal-acp-host-relay.js','./goal-acp-host-tunnels.js','./goal-acp-relay-frame.js','./goal-native-egress.js','./goal-native-proxy-dial.js','../../contracts/goal-acp-sandbox.js','../../contracts/goal-native-provider.js','../engines/acp/goal-native-acp-provider.js','../engines/acp/acp-engine.js','../engines/acp/acp-session-protocol.js','../engines/acp/acp-tool-call.js'].map(name=>createHash('sha256').update(readFileSync(new URL(name,import.meta.url))).digest('hex'))]);
function canonical(p:DockerSandboxProfile):DockerSandboxProfile{
  if(p?.kind==='acp-api'&&sha.test(p.imageId))return {kind:p.kind,imageId:p.imageId};
  if(p?.kind!=='native-codex'&&p?.kind!=='native-acp')throw Error('Invalid reviewed Docker profile');
  const c=p.config,mount=nativeAuthMountTarget(c?.volume);
  if(!c||!sha.test(c.imageId)||!mount||
    !Array.isArray(c.hosts)||!c.hosts.length||c.hosts.length>32||new Set(c.hosts).size!==c.hosts.length||c.proxyUrl!==undefined&&(typeof c.proxyUrl!=='string'||c.proxyUrl.length>2048))throw Error('Invalid reviewed native Docker profile');
  const hosts=[...c.hosts].sort();
  // Validates the exact host allowlist without making a network request.
  new GoalNativeEgress(hosts,undefined,undefined,c.proxyUrl);
  if(p.kind==='native-codex'){
    if(mount!=='/home/kith/codex'||p.config.requiredMode!==LEGACY_NATIVE_CODEX_MODE)throw Error('Invalid legacy native Docker profile');
    return {kind:p.kind,config:{imageId:c.imageId,volume:{name:c.volume.name,profile:c.volume.profile},requiredMode:p.config.requiredMode,hosts,proxyUrl:c.proxyUrl}};
  }
  const policy=canonicalNativeProtocolPolicy(p.config.policy),v=p.config.volume;
  if(!policy||mount!=='/home/kith/native-auth'||v.providerId!==policy.providerId)throw Error('Invalid reviewed native ACP policy or credential mount');
  return {kind:p.kind,config:{imageId:c.imageId,volume:{name:v.name,profile:v.profile,providerId:v.providerId,mountTarget:v.mountTarget},policy,hosts,proxyUrl:c.proxyUrl}};
}
/** Exact trusted launch policy identity. No launch parameters or secret material enter the generic ref. */
export function dockerSandboxProfileRef(profile:DockerSandboxProfile):GoalSandboxProfileRef{
  return {backendId:backend,profileId:digest([implementation,canonical(profile)])};
}
function placement(ref:GoalSandboxProfileRef,daemon:string):GoalSandboxPlacementProof{
  const instanceId=digest([backend,'local-daemon',daemon]);
  return {instanceId,proofRevision:digest(['verified-docker-outer-v1',ref.profileId,instanceId,implementation])};
}
const denied=(reason:string):GoalSandboxAvailability=>({state:'unavailable',reason,stage:'preflight',instanceId:null,proofRevision:null});
/** Pin every daemon check in the unmodified ownership/admission path to the attested instance. */
function fencedCli(cli:GoalAcpDockerCli,daemon:string,active:()=>boolean):GoalAcpDockerCli{
  return {command:cli.command.bind(cli),checkImage:cli.checkImage.bind(cli),checkAuthVolume:cli.checkAuthVolume.bind(cli),
    create:(...args)=>{if(!active())throw Error('Sandbox launch fenced');return cli.create(...args);},find:cli.find.bind(cli),owned:cli.owned.bind(cli),absent:cli.absent.bind(cli),
    attach:(...args)=>{if(!active())throw Error('Sandbox start fenced');return cli.attach(...args);},
    daemon:async()=>{const live=await cli.daemon();if(live!==daemon)throw Error('Pinned Docker daemon changed');
      return live;}};
}
interface Options{
  profiles:()=>readonly DockerSandboxProfile[];worker:WorkerJournal;auxiliary:AuxJournal;now?:()=>number;cli?:GoalAcpDockerCli;
}
/** The only layer aware of image IDs, dedicated credential volumes, relay mode and Docker journals. */
export class GoalDockerSandboxBackend implements GoalSandboxBackend{
  readonly id=backend;
  private readonly cli:GoalAcpDockerCli;
  private readonly now:()=>number;
  constructor(private readonly d:Options){this.cli=d.cli??new GoalAcpDockerCli();this.now=d.now??Date.now;}
  private profile(ref:GoalSandboxProfileRef){
    if(ref.backendId!==backend||!sha.test(ref.profileId))return null;
    try{
      for(const p of this.d.profiles()){
        const c=canonical(p);
        if(dockerSandboxProfileRef(c).profileId===ref.profileId)return c;
      }
    }catch{}
    return null;
  }
  describe(ref:GoalSandboxProfileRef):GoalSandboxDescriptor|null{
    const p=this.profile(ref);
    if(!p)return null;
    return {ref:{...ref},isolation:'container',location:'owner-local',executionKinds:[p.kind],...(p.kind==='native-acp'?{nativePolicy:p.config.policy}:{}),
      features:['filesystem-isolation','network-egress-control','process-isolation','credential-isolation','managed-gateway','verified-stop-recovery']};
  }
  private async preflight(ref:GoalSandboxProfileRef){
    const p=this.profile(ref);
    if(!p)return null;
    const cli=this.cli,daemon=await cli.daemon();
    if(typeof daemon!=='string'||!daemon||daemon.length>128||/[\r\n]/.test(daemon))return null;
    await cli.checkImage(p.kind==='acp-api'?p.imageId:p.config.imageId);
    if(p.kind!=='acp-api')await cli.checkAuthVolume(p.config.volume);
    if(await cli.daemon()!==daemon||!this.profile(ref))return null;
    return {p,daemon,proof:placement(ref,daemon)};
  }
  async availability(ref:GoalSandboxProfileRef):Promise<GoalSandboxAvailability>{
    if(!this.profile(ref))return denied('docker_profile_unavailable');
    try{
      const checked=await this.preflight(ref);
      return checked?{state:'ready',reason:'docker_outer_preflight_verified',stage:'preflight',...checked.proof}:denied('docker_profile_or_daemon_changed');
    }catch{return denied('docker_preflight_failed');}
  }
  transport(ref:GoalSandboxProfileRef,owner:GoalSandboxOwner,services:GoalSandboxServices,expected?:GoalSandboxPlacementProof):GoalSandboxTransportFactory{
    const pinned={...ref},o={...owner},wanted=expected?{...expected}:undefined;
    return {open:async options=>{
      const checked=await this.preflight(pinned);
      if(!checked||wanted&&(wanted.instanceId!==checked.proof.instanceId||wanted.proofRevision!==checked.proof.proofRevision)||!services.active())throw Error('Docker execution placement unverified');
      options.signal?.throwIfAborted();
      const p=checked.p,descriptor=this.describe(pinned);
      if(!descriptor||o.scope!=='attempt'&&o.scope!=='auxiliary')throw Error('Unsupported Docker owner profile');
      const journal=o.scope==='attempt'?this.d.worker:this.d.auxiliary;
      const active=()=>services.active()&&!!this.profile(pinned);
      const sandbox=new GoalAcpDockerSandbox(journal,fencedCli(this.cli,checked.daemon,active),this.now);
      // The existing Docker sandbox guarantees verified image, exact container ownership, journaled start, and stopped proof.
      const native=p.kind==='acp-api'?null:p.config,egress=native?new GoalNativeEgress(native.hosts,undefined,undefined,native.proxyUrl):null;
      const relay={...services,active,...(egress?{tunnel:(h:string,n:number,s:AbortSignal)=>egress.open(h,n,s)}:{})};
      const policy=p.kind==='acp-api'?undefined:{volume:p.config.volume,requiredMode:p.kind==='native-acp'?p.config.policy.requiredMode:p.config.requiredMode};
      const factory=sandbox.factory(o,p.kind==='acp-api'?p.imageId:p.config.imageId,relay,true,policy);
      if(!active())throw Error('Docker execution profile revoked');
      const transport=await factory.open(options);
      if(!active()){
        await transport.stop();
        throw Error('Docker execution profile revoked');
      }
      return {...transport,sandboxAttestation:{descriptor,availability:{stage:'enforced',state:'ready',reason:'docker_outer_ownership_and_start_verified',...checked.proof}}};
    }};
  }
  private journal(o:GoalSandboxOwnerRef){return o.scope==='attempt'?this.d.worker:this.d.auxiliary;}
  ownerActive(o:GoalSandboxOwnerRef){
    return o.scope==='attempt'?this.d.worker.activeForAttempt(o.id):o.scope==='auxiliary'?this.d.auxiliary.activeForSlot(o.id):true;
  }
  async recoverOwner(o:GoalSandboxOwnerRef,route?:GoalSandboxOwnerRoute):Promise<GoalSandboxStopProof>{
    try{
      if(o.scope!=='attempt'&&o.scope!=='auxiliary')return {confirmed:false,evidence:'docker_unknown_owner_scope'};
      const journal=this.journal(o),sandbox=new GoalAcpDockerSandbox(journal,this.cli,this.now);
      const outstanding=journal.outstanding().filter(r=>r.attemptId===o.id);
      if(route?.placement&&outstanding.some(r=>placement(route.ref,r.daemonId).instanceId!==route.placement!.instanceId))return {confirmed:false,evidence:'docker_owner_placement_inconsistent'};
      for(const r of outstanding)if(!await sandbox.reclaim(r))return {confirmed:false,evidence:'docker_owner_stop_unverified'};
      if(this.ownerActive(o))return {confirmed:false,evidence:'docker_owner_still_active'};
      return {confirmed:true,evidence:'docker_execution_absent_or_start_never_admitted',cleanupPending:journal.outstanding().some(r=>r.attemptId===o.id)};
    }catch{return {confirmed:false,evidence:'docker_owner_stop_unverified'};}
  }
  async sweep(){
    const worker=new GoalAcpDockerSandbox(this.d.worker,this.cli,this.now),aux=new GoalAcpDockerSandbox(this.d.auxiliary,this.cli,this.now);
    const outcomes=await Promise.allSettled([...this.d.worker.cleanupCandidates().map(r=>worker.reclaim(r)),...this.d.auxiliary.recoverable().map(r=>aux.reclaim(r))]);
    if(outcomes.some(r=>r.status!=='fulfilled'||!r.value))throw Error('Docker resource reclamation unverified');
  }
}
