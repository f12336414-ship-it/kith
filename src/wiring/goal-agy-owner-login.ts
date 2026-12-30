import {chmodSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {HttpError} from '../adapters/channels/web-http.js';
import type {SettingsStore} from '../adapters/config/settings-store.js';
import {GoalNativeEgress} from '../adapters/sandbox/goal-native-egress.js';
import {configuredProxyUrl} from '../contracts/configured-proxy.js';
import {GoalAcpDockerCli} from '../adapters/sandbox/goal-acp-docker-cli.js';
import {GoalAcpDockerSandbox} from '../adapters/sandbox/goal-acp-docker-sandbox.js';
import {agyAuthorizationCode,agyAuthorizationMetadataDigest} from '../adapters/sandbox/goal-agy-qualification-protocol.js';
import {GoalAgyPrivateTerminal,type AgyOwnerTerminal} from '../adapters/sandbox/goal-agy-private-terminal.js';
import {openGoalAgyQualificationStore,type SqliteGoalAgyOwnerTickets} from '../adapters/storage/sqlite-goal-agy-owner-ticket.js';
import type {SqliteGoalAgyQualificationResources} from '../adapters/storage/sqlite-goal-agy-qualification.js';
import {AGY_LOGIN_HOSTS,agyArtifact,newAgyProtocolProbeVolume,type AgyQualificationPlatform} from './goal-native-agy-qualification.js';
import {reviewedNativeAuthVolume} from './goal-native-config.js';
import {GoalAgyQualificationController,type AgyQualificationResult} from './goal-agy-qualification-controller.js';

interface ProbeReceipt{
  imageId:string;daemonId:string;probeVolumeProfile:string;stopped:'confirmed';
  observation:'protocol_preflight_passed_auth_required'|'authorization_metadata_observed';authorizationMetadataDigest?:string;
}
/** Supplied only by trusted, source-reviewed local owner glue after real independent probes.
 * Not a generic JSON readiness API, not a scheduler descriptor, not a user/model supplied pin.
 * Review must separately confirm fresh empty UID65532-owned login volume preparation.
 */
export interface AgyReviewedOwnerLogin{
  platform:AgyQualificationPlatform;imageId:string;baseImageId:string;artifactSha256:string;buildManifestDigest:string;
  daemonId:string;reviewDigest:string;protocol:ProbeReceipt;metadata:readonly [ProbeReceipt,ProbeReceipt];
  connectionId:string;connectionRevision:string;profileId?:string;freshVolumeProfile:string;
}
const hex=/^[a-f0-9]{64}$/;
const digest=(x:unknown)=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function routeValue(raw:string){
  if(typeof raw!=='string')throw Error('Explicit network route required');
  return raw.trim()?configuredProxyUrl(raw.trim()).href:'';
}
export function agyOwnerLoginScope(review:AgyReviewedOwnerLogin,proxyUrl:string):string|null{
  try{
    if(![review.imageId,review.baseImageId,review.buildManifestDigest,review.reviewDigest,review.freshVolumeProfile].every(v=>hex.test(v))||
      agyArtifact(review.platform).sha256!==review.artifactSha256||!review.daemonId||review.daemonId.length>128||
      !review.connectionId||!review.connectionRevision||review.connectionId.length>256||review.connectionRevision.length>256||
      review.profileId!==undefined&&(!review.profileId||review.profileId.length>256))return null;
    const [a,b]=review.metadata,probes=[review.protocol,a,b];
    if(review.metadata.length!==2||!a||!b||review.protocol.observation!=='protocol_preflight_passed_auth_required'||
      a.observation!=='authorization_metadata_observed'||b.observation!=='authorization_metadata_observed'||
      !hex.test(a.authorizationMetadataDigest??'')||a.authorizationMetadataDigest!==b.authorizationMetadataDigest||
      probes.some(p=>p.imageId!==review.imageId||p.daemonId!==review.daemonId||p.stopped!=='confirmed'||!hex.test(p.probeVolumeProfile))||
      new Set(probes.map(p=>p.probeVolumeProfile)).size!==3)return null;
    const volume=reviewedNativeAuthVolume('agy',review.connectionId,review.profileId);
    if(volume.profile!==review.freshVolumeProfile||probes.some(p=>p.probeVolumeProfile===volume.profile))return null;
    return digest(['agy-login-only-v2',AGY_LOGIN_HOSTS,routeValue(proxyUrl),review.platform,review.imageId,review.baseImageId,review.artifactSha256,review.buildManifestDigest,
      review.daemonId,review.reviewDigest,probes.map(p=>[p.probeVolumeProfile,p.observation,p.authorizationMetadataDigest??null]),
      review.connectionId,review.connectionRevision,review.profileId??null,volume]);
  }catch{return null;}
}
interface OwnerLoginOptions{
  /** Only source-reviewed local authority, not a public API. Defaults to no qualification. */
  review:AgyReviewedOwnerLogin|null;decisionDigest:string;tickets:SqliteGoalAgyOwnerTickets;resources:SqliteGoalAgyQualificationResources;
  cli:GoalAcpDockerCli;terminal:AgyOwnerTerminal;signal:AbortSignal;now?:()=>number;
  /** Snapshot of the paired owner's network setting. Explicit empty string is direct; missing is invalid. */
  proxyUrl:string;
  /** Re-read connection metadata and the current route from the trusted store, never an account credential. */
  currentConnection:()=>Promise<{id:string;revision:string;profileId?:string;proxyUrl:string}|null>;
  onBlockedHost?:(host:string)=>void;onDiagnostic?:(code:string)=>void;
}
/** Actual caller must be the person in their private local terminal, not a remote assistant.
 * Does not create a volume, copy old profiles, expand egress/proxy or enable runtime admission.
 */
export async function runAgyOwnerLogin(d:OwnerLoginOptions):Promise<AgyQualificationResult>{
  const blocked:AgyQualificationResult={state:'qualification_required',productionReady:false,observation:'none',stopped:'not_started',reason:'owner_authorization_required'};
  const r=d.review?structuredClone(d.review):null,now=d.now??Date.now;
  if(!r)return {...blocked,reason:'unreviewed_image'};
  let proxyUrl:string;
  try{proxyUrl=routeValue(d.proxyUrl);}catch{return {...blocked,reason:'login_route_unavailable'};}
  const scope=agyOwnerLoginScope(r,proxyUrl);
  if(!scope)return {...blocked,reason:'unreviewed_image'};
  if(!d.tickets.eligible(d.decisionDigest,scope,now())||d.signal.aborted)return blocked;
  const volume=reviewedNativeAuthVolume('agy',r.connectionId,r.profileId),cli=d.cli;
  const unchanged=async()=>{const x=await d.currentConnection();
    return x?.id===r.connectionId&&x.revision===r.connectionRevision&&x.profileId===r.profileId&&routeValue(x.proxyUrl)===proxyUrl;};
  const stillReviewed=async()=>await cli.daemon()===r.daemonId&&await unchanged();
  try{
    if(!await stillReviewed())return {...blocked,reason:'unreviewed_image'};
    await cli.checkImage(r.imageId);await cli.checkAuthVolume(volume);
    // Recover exact known resources only when the old owner is independently proved inactive.
    const sandbox=new GoalAcpDockerSandbox(d.resources,cli,now);
    for(const resource of d.resources.recoveryCandidates())if(resource.daemonId===r.daemonId&&resource.imageId===r.imageId&&resource.authVolume?.name===volume.name)await sandbox.reclaim(resource);
    if(d.resources.outstanding().some(x=>x.daemonId===r.daemonId&&x.authVolume?.name===volume.name))return {...blocked,stopped:'unverified',reason:'physical_stop_unverified'};
    if(await cli.command(['container','ls','--all','--filter','volume='+volume.name,'--format','{{.ID}}']))return {...blocked,stopped:'unverified',reason:'physical_stop_unverified'};
    if(!await d.terminal.confirm(d.signal)||d.signal.aborted)return blocked;
    if(!d.tickets.eligible(d.decisionDigest,scope,now())||!await unchanged())return blocked;
    const route=new GoalNativeEgress(AGY_LOGIN_HOSTS,undefined,undefined,proxyUrl);
    const preflight=new AbortController(),bounded=AbortSignal.any([d.signal,preflight.signal,AbortSignal.timeout(15000)]);
    try{await Promise.all(AGY_LOGIN_HOSTS.map(host=>route.verifyTls(host,bounded)));}
    catch{return {...blocked,reason:'login_route_unavailable'};}
    finally{preflight.abort();}
    // Only the exact current decision may consume its ticket once; abort/failure never refunds it.
    const controller=new GoalAgyQualificationController({cli,resources:d.resources,now,authority:{
      reviewedImage:image=>image===r.imageId,reviewedDaemon:daemon=>daemon===r.daemonId,
      authorizeLogin:async(image,v)=>image===r.imageId&&v.name===volume.name&&v.profile===volume.profile&&await stillReviewed()&&
        !d.signal.aborted&&d.tickets.consume(d.decisionDigest,scope,now()),
      reviewAuthorizationUrl:(url,image)=>image===r.imageId&&agyAuthorizationMetadataDigest(url)===r.metadata[0].authorizationMetadataDigest,
    }});
    return await controller.run({stage:'login',imageId:r.imageId,volume,proxyUrl,signal:d.signal,networkStillReviewed:stillReviewed,onBlockedHost:d.onBlockedHost,onDiagnostic:d.onDiagnostic,ownerCode:async(url,s)=>{
      if(s.aborted||!await stillReviewed())throw Error('Reviewed connection changed');
      const code=await d.terminal.code(url,s);
      if(!await stillReviewed()||s.aborted)throw Error('Reviewed connection changed');
      return code;
    }});
  }catch{return {...blocked,reason:'login_unverified'};}
}

/** Owner personally invokes this from a reviewed private local launcher. No default CLI
 * or production route is installed; the reviewed authority and user ticket must already exist.
 * Signal handling gives the controller an opportunity to prove stop and restore local echo. */
export async function runAgyOwnerLoginAtLocalTerminal(d:Omit<OwnerLoginOptions,'terminal'|'signal'>){
  const control=new AbortController(),abort=()=>control.abort();
  const terminal=new GoalAgyPrivateTerminal();
  process.on('SIGINT',abort);process.on('SIGTERM',abort);
  process.on('SIGHUP',abort);
  try{return await runAgyOwnerLogin({...d,signal:control.signal,terminal});}
  finally{
    process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);
    process.removeListener('SIGHUP',abort);
  }
}

/** Accept either a bare Google authorization code or an official/loopback callback URL containing `code`. */
export function extractAgyAuthorizationCode(raw:unknown):string|null{
  if(typeof raw!=='string')return null;
  const trimmed=raw.trim();
  if(!trimmed)return null;
  const direct=agyAuthorizationCode(trimmed);
  if(direct)return direct;
  try{
    const u=new URL(trimmed);
    const official=u.protocol==='https:'&&u.hostname==='antigravity.google'&&!u.port;
    const loopback=u.protocol==='http:'&&(u.hostname==='localhost'||u.hostname==='127.0.0.1');
    if((!official&&!loopback)||u.username||u.password)return null;
    return agyAuthorizationCode(u.searchParams.get('code'));
  }catch{return null;}
}

export interface AgyWebLoginFlow{
  flowId:string;
  connectionId:string;
  status:'awaiting_code'|'succeeded'|'failed';
  authUrl?:string;
  detail?:string;
}
function formatLoginFailure(reason:AgyQualificationResult['reason'],hosts?:ReadonlySet<string>,diag?:string):string{
  const extra=[hosts?.size?'被拦/失败域名：'+[...hosts].join(', '):'',diag?'诊断：'+diag:''].filter(Boolean).join('；');
  const suffix=extra?'（'+extra+'）':'';
  if(reason==='login_route_unavailable')return '无法通过当前网络代理访问 Google 登录域名，请检查代理配置'+suffix;
  if(reason==='physical_stop_unverified')return '登录容器停止状态待核实，请稍后重试'+suffix;
  if(reason==='unreviewed_image')return '审查镜像或连接配置已变更，请重新校验'+suffix;
  return '登录未完成（'+reason+'），请确认授权码有效后重试'+suffix;
}
interface ActiveWebLogin{
  flowId:string;connectionId:string;abort:AbortController;
  submitCode?:(code:string)=>void;rejectCode?:(err:Error)=>void;
  done:Promise<AgyQualificationResult>;blockedHosts:Set<string>;diag:string;
  status:'starting'|'awaiting_code'|'submitting';
}

const AGY_DIST_MODULES=['goal-agy-qualification-entry.js','goal-agy-qualification-protocol.js','goal-acp-guest-relay.js','goal-acp-guest-proxy.js','goal-acp-guest-tunnels.js','goal-acp-relay-frame.js'] as const;
const currentAgyPlatform=():AgyQualificationPlatform=>process.arch==='arm64'?'linux/arm64':'linux/amd64';
async function createAndBootstrapAuthVolume(cli:GoalAcpDockerCli,volume:ReturnType<typeof reviewedNativeAuthVolume>,imageId:string):Promise<boolean>{
  const existing=await cli.command(['volume','ls','--filter','name=^'+volume.name+'$','--format','{{.Name}}']);
  let created=false;
  if(!existing){
    await cli.command(['volume','create','--driver','local','--label','kith.native.profile='+volume.profile,'--label','kith.native.provider='+volume.providerId,volume.name]);
    await cli.command(['run','--rm','--network=none','--read-only','--cap-drop=ALL','--cap-add=CHOWN','--security-opt=no-new-privileges=true','--user=0:0','--mount','type=volume,src='+volume.name+',dst=/home/kith/native-auth,volume-nocopy','--entrypoint=/usr/bin/chown','sha256:'+imageId,'65532:65532','/home/kith/native-auth']);
    created=true;
  }
  await cli.checkAuthVolume(volume);
  const attached=await cli.command(['container','ls','--all','--filter','volume='+volume.name,'--format','{{.ID}}']);
  if(attached)throw new HttpError(409,'该账号隔离卷正被容器占用，请待其完全停止后重试');
  return created;
}
function distModulesDigest():Record<string,string>{
  const out:Record<string,string>={};
  for(const name of AGY_DIST_MODULES){
    try{out[name]=createHash('sha256').update(readFileSync(new URL(`../adapters/sandbox/${name}`,import.meta.url))).digest('hex');}
    catch{out[name]='missing';}
  }
  return out;
}
const SAFE_CONN_ID=/^[A-Za-z0-9_-]{1,128}$/;
function hasValidImageAudit(review:AgyReviewedOwnerLogin,expectedImageId:string):boolean{
  if(!review||review.imageId!==expectedImageId)return false;
  if(![review.imageId,review.baseImageId,review.buildManifestDigest,review.reviewDigest].every(v=>hex.test(v)))return false;
  try{if(agyArtifact(review.platform).sha256!==review.artifactSha256)return false;}catch{return false;}
  if(!review.daemonId||review.daemonId.length>128||!Array.isArray(review.metadata)||review.metadata.length!==2)return false;
  const [a,b]=review.metadata,probes=[review.protocol,a,b];
  if(!review.protocol||!a||!b||review.protocol.observation!=='protocol_preflight_passed_auth_required'||
    a.observation!=='authorization_metadata_observed'||b.observation!=='authorization_metadata_observed'||
    !hex.test(a.authorizationMetadataDigest??'')||a.authorizationMetadataDigest!==b.authorizationMetadataDigest)return false;
  return !probes.some(p=>p.imageId!==review.imageId||p.daemonId!==review.daemonId||p.stopped!=='confirmed'||!hex.test(p.probeVolumeProfile))&&
    new Set(probes.map(p=>p.probeVolumeProfile)).size===3;
}

/** Paired-owner Web UI facade over the audited Docker-isolated AGY login controller. */
export class GoalAgyWebLoginManager{
  private active:ActiveWebLogin|null=null;
  constructor(
    private readonly workspace:string,
    private readonly settings:SettingsStore,
    private readonly deps?:{cli?:GoalAcpDockerCli;now?:()=>number;urlTimeoutMs?:number;agyImageId?:string},
  ){}
  private readReviewFile(file:string):AgyReviewedOwnerLogin|null{
    try{
      const stat=lstatSync(file);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>=65536)return null;
      return JSON.parse(readFileSync(file,'utf8')) as AgyReviewedOwnerLogin;
    }catch{return null;}
  }
  private loadReview(connectionId?:string):AgyReviewedOwnerLogin|null{
    if(connectionId&&SAFE_CONN_ID.test(connectionId)){
      const scoped=this.readReviewFile(join(this.workspace,'agy-qualification-reviews',`${connectionId}.json`));
      if(scoped&&scoped.connectionId===connectionId)return scoped;
    }
    const legacy=this.readReviewFile(join(this.workspace,'agy-qualification-review.json'));
    if(!connectionId||legacy?.connectionId===connectionId)return legacy;
    return null;
  }
  private loadBaseImageReview():AgyReviewedOwnerLogin|null{
    const expectedImageId=this.deps?.agyImageId;
    if(!expectedImageId||!hex.test(expectedImageId))return null;
    const legacy=this.readReviewFile(join(this.workspace,'agy-qualification-review.json'));
    if(legacy&&hasValidImageAudit(legacy,expectedImageId))return legacy;
    try{
      const dir=join(this.workspace,'agy-qualification-reviews');
      for(const name of readdirSync(dir)){
        if(!name.endsWith('.json'))continue;
        const candidate=this.readReviewFile(join(dir,name));
        if(candidate&&hasValidImageAudit(candidate,expectedImageId))return candidate;
      }
    }catch{}
    return null;
  }
  private currentConnection(connectionId:string){
    const cfg=this.settings.get(),models=cfg.models;
    const c=models.connections.find(x=>x.id===connectionId&&x.kind==='acp'&&x.acp.preset==='agy');
    if(!c||c.kind!=='acp')return null;
    const proxyUrl=typeof cfg.network?.proxyUrl==='string'?cfg.network.proxyUrl:'';
    return {id:c.id,revision:String(models.revision),profileId:c.acp.profileId||undefined,proxyUrl};
  }
  private openDb(){
    return openGoalAgyQualificationStore(join(this.workspace,'agy-qualification.db'));
  }
  isReady(connectionId:string,revision:number,profileId?:string,proxyUrl?:string):boolean{
    const review=this.loadReview(connectionId);
    if(!review||review.connectionId!==connectionId||review.connectionRevision!==String(revision))return false;
    if(review.profileId!==(profileId||undefined))return false;
    return agyOwnerLoginScope(review,typeof proxyUrl==='string'?proxyUrl:'')!==null;
  }
  canPrepare(connectionId:string,proxyUrl?:string):boolean{
    if(!this.deps?.agyImageId||!hex.test(this.deps.agyImageId))return false;
    if(!SAFE_CONN_ID.test(connectionId)||!this.currentConnection(connectionId))return false;
    try{routeValue(typeof proxyUrl==='string'?proxyUrl:'');}catch{return false;}
    return true;
  }
  private async runImageAudit(cli:GoalAcpDockerCli,imageId:string,daemonId:string,proxyUrl:string):Promise<Pick<AgyReviewedOwnerLogin,'platform'|'imageId'|'baseImageId'|'artifactSha256'|'buildManifestDigest'|'daemonId'|'reviewDigest'|'protocol'|'metadata'>>{
    const platform=currentAgyPlatform(),artifactSha256=agyArtifact(platform).sha256;
    const store=this.openDb();
    try{
      const controller=new GoalAgyQualificationController({
        cli,resources:store.resources,now:this.deps?.now,
        authority:{reviewedImage:img=>img===imageId,reviewedDaemon:d=>d===daemonId,authorizeLogin:async()=>false,reviewAuthorizationUrl:()=>false},
      });
      const probe=async(stage:'selftest'|'authorization_metadata')=>{
        const vol=newAgyProtocolProbeVolume();
        const created=await createAndBootstrapAuthVolume(cli,vol,imageId);
        try{
          const res=await controller.run({stage,imageId,volume:vol,proxyUrl,signal:AbortSignal.timeout(45_000)});
          return {vol,res};
        }finally{
          if(created)await cli.command(['volume','rm',vol.name]).catch(()=>{});
        }
      };
      const p1=await probe('selftest');
      if(p1.res.observation!=='protocol_preflight_passed_auth_required'||p1.res.stopped!=='confirmed'){
        throw new HttpError(502,'AGY 隔离镜像协议探针未通过：'+p1.res.reason);
      }
      const p2=await probe('authorization_metadata');
      const p3=await probe('authorization_metadata');
      if(p2.res.observation!=='authorization_metadata_observed'||p2.res.stopped!=='confirmed'||
        p3.res.observation!=='authorization_metadata_observed'||p3.res.stopped!=='confirmed'||
        !hex.test(p2.res.authorizationMetadataDigest??'')||p2.res.authorizationMetadataDigest!==p3.res.authorizationMetadataDigest){
        throw new HttpError(502,'AGY 隔离镜像 OAuth 元数据独立探针校验未通过');
      }
      const protocol:ProbeReceipt={imageId,daemonId,probeVolumeProfile:p1.vol.profile,stopped:'confirmed',observation:'protocol_preflight_passed_auth_required'};
      const metadata:readonly [ProbeReceipt,ProbeReceipt]=[
        {imageId,daemonId,probeVolumeProfile:p2.vol.profile,stopped:'confirmed',observation:'authorization_metadata_observed',authorizationMetadataDigest:p2.res.authorizationMetadataDigest},
        {imageId,daemonId,probeVolumeProfile:p3.vol.profile,stopped:'confirmed',observation:'authorization_metadata_observed',authorizationMetadataDigest:p3.res.authorizationMetadataDigest},
      ];
      const baseImageId=imageId;
      const buildManifestDigest=digest([platform,imageId,baseImageId,artifactSha256,distModulesDigest()]);
      const reviewDigest=digest(['agy-owner-review-v1',platform,imageId,daemonId,protocol,metadata]);
      return {platform,imageId,baseImageId,artifactSha256,buildManifestDigest,daemonId,reviewDigest,protocol,metadata};
    }finally{store.close();}
  }
  async prepare(connectionId:string):Promise<{ready:true;connectionId:string;volumeName:string;volumeProfile:string}>{
    if(this.active)throw new HttpError(409,'已有进行中的隔离登录会话，请先完成或取消');
    if(!SAFE_CONN_ID.test(connectionId))throw new HttpError(400,'连接标识无效');
    const cur=this.currentConnection(connectionId);
    if(!cur)throw new HttpError(404,'未找到对应的 AGY 隔离连接');
    const expectedImageId=this.deps?.agyImageId;
    if(!expectedImageId||!hex.test(expectedImageId))throw new HttpError(400,'AGY 隔离镜像尚未配置，无法准备隔离账号');
    try{routeValue(cur.proxyUrl);}catch{throw new HttpError(400,'当前网络代理配置无效，请先修正代理地址');}
    const cli=this.deps?.cli??new GoalAcpDockerCli();
    const daemonId=await cli.daemon().catch(()=>{throw new HttpError(503,'Docker 隔离守护进程不可用，请确认容器运行环境已启动');});
    await cli.checkImage(expectedImageId).catch(()=>{throw new HttpError(409,'已审核 AGY 隔离镜像不可用，请检查镜像配置');});
    const cached=this.loadBaseImageReview();
    const audit=cached&&cached.daemonId===daemonId
      ?cached
      :await this.runImageAudit(cli,expectedImageId,daemonId,cur.proxyUrl);
    const volume=reviewedNativeAuthVolume('agy',cur.id,cur.profileId);
    const probeProfiles=[audit.protocol.probeVolumeProfile,audit.metadata[0].probeVolumeProfile,audit.metadata[1].probeVolumeProfile];
    if(probeProfiles.includes(volume.profile))throw new HttpError(409,'隔离凭据卷标识与历史探针冲突');
    await createAndBootstrapAuthVolume(cli,volume,audit.imageId);
    const review:AgyReviewedOwnerLogin={
      platform:audit.platform,imageId:audit.imageId,baseImageId:audit.baseImageId,artifactSha256:audit.artifactSha256,
      buildManifestDigest:audit.buildManifestDigest,daemonId:audit.daemonId,reviewDigest:audit.reviewDigest,
      protocol:audit.protocol,metadata:audit.metadata,connectionId:cur.id,connectionRevision:cur.revision,
      ...(cur.profileId!==undefined?{profileId:cur.profileId}:{}),freshVolumeProfile:volume.profile,
    };
    if(!agyOwnerLoginScope(review,cur.proxyUrl))throw new HttpError(500,'隔离登录审查作用域校验失败');
    const dir=join(this.workspace,'agy-qualification-reviews');
    mkdirSync(dir,{recursive:true,mode:0o700});
    const target=join(dir,`${cur.id}.json`),tmp=`${target}.${randomUUID()}.tmp`;
    try{
      writeFileSync(tmp,JSON.stringify(review,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
      renameSync(tmp,target);
      chmodSync(target,0o600);
    }finally{rmSync(tmp,{force:true});}
    return {ready:true,connectionId:cur.id,volumeName:volume.name,volumeProfile:volume.profile};
  }
  async start(connectionId:string):Promise<AgyWebLoginFlow>{
    if(this.active)throw new HttpError(409,'已有进行中的隔离登录会话，请先完成或取消');
    const review=this.loadReview(connectionId),cur=this.currentConnection(connectionId);
    const scope=review&&cur?agyOwnerLoginScope(review,cur.proxyUrl):null;
    if(!review||!cur||!scope||review.connectionId!==cur.id||review.connectionRevision!==cur.revision||review.profileId!==cur.profileId)
      throw new HttpError(400,'当前连接尚未完成隔离登录前置审查，请先执行准备校验');
    const store=this.openDb(),{resources,tickets}=store;
    const now=(this.deps?.now??Date.now)();
    const decisionDigest=digest(randomUUID());
    if(!tickets.issue(decisionDigest,scope,now,now+15*60_000)){
      store.close();
      throw new HttpError(500,'无法创建登录票据');
    }
    const flowId=randomUUID(),abort=new AbortController();
    let resolveUrl!:(url:string)=>void;
    const urlPromise=new Promise<string>(r=>{resolveUrl=r;});
    let submitCode!:(code:string)=>void,rejectCode!:(err:Error)=>void;
    const codePromise=new Promise<string>((res,rej)=>{submitCode=res;rejectCode=rej;});
    void codePromise.catch(()=>{});
    const terminal:AgyOwnerTerminal={
      confirm:async()=>true,
      code:async(url,signal)=>{
        resolveUrl(url);
        let onAbort:()=>void=()=>{};
        const aborted=new Promise<never>((_,rej)=>{
          onAbort=()=>rej(Error('aborted'));
          signal.addEventListener('abort',onAbort,{once:true});
          if(signal.aborted)onAbort();
        });
        try{return await Promise.race([codePromise,aborted]);}
        finally{signal.removeEventListener('abort',onAbort);}
      },
    };
    const blockedHosts=new Set<string>();
    const entry:ActiveWebLogin={flowId,connectionId,abort,submitCode,rejectCode,done:Promise.resolve({state:'qualification_required',productionReady:false,observation:'none',stopped:'not_started',reason:'login_unverified'}),blockedHosts,diag:'',status:'starting'};
    const done=runAgyOwnerLogin({
      review,decisionDigest,tickets,resources,cli:this.deps?.cli??new GoalAcpDockerCli(),
      terminal,signal:abort.signal,now:this.deps?.now,proxyUrl:cur.proxyUrl,
      onBlockedHost:h=>{if(blockedHosts.size<8)blockedHosts.add(h);},
      onDiagnostic:c=>{entry.diag=c;},
      currentConnection:async()=>this.currentConnection(connectionId),
    }).finally(()=>{
      store.close();
      if(this.active?.flowId===flowId)this.active=null;
    });
    entry.done=done;
    this.active=entry;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const timedOut=new Promise<{kind:'timeout'}>(r=>{timer=setTimeout(()=>r({kind:'timeout'}),this.deps?.urlTimeoutMs??45_000);timer.unref();});
    const outcome=await Promise.race([
      urlPromise.then(authUrl=>({kind:'url' as const,authUrl})),
      done.then(res=>({kind:'done' as const,res})),
      timedOut,
    ]);
    if(timer)clearTimeout(timer);
    if(outcome.kind==='url'){
      entry.status='awaiting_code';
      return {flowId,connectionId,status:'awaiting_code',authUrl:outcome.authUrl};
    }
    if(outcome.kind==='done'){
      const res=outcome.res;
      return res.observation==='local_auth_present'&&res.stopped==='confirmed'
        ?{flowId,connectionId,status:'succeeded',detail:'隔离卷已有有效登录状态，登录容器已安全停止。'}
        :{flowId,connectionId,status:'failed',detail:formatLoginFailure(res.reason,blockedHosts,entry.diag)};
    }
    abort.abort();
    rejectCode(Error('timeout'));
    await done.catch(()=>{});
    return {flowId,connectionId,status:'failed',detail:'启动隔离登录容器超时，已停止并清理容器。'};
  }
  async submitCode(flowId:string,rawInput:unknown):Promise<AgyWebLoginFlow>{
    const flow=this.active;
    if(!flow||flow.flowId!==flowId)throw new HttpError(404,'登录会话不存在或已结束，请重新点击登录');
    if(flow.status!=='awaiting_code')throw new HttpError(409,'登录会话正在处理中，请稍候');
    const code=extractAgyAuthorizationCode(rawInput);
    if(!code)throw new HttpError(400,'授权码格式无效：请粘贴 Google 返回的授权码（如 4/0A...）或完整回调链接');
    flow.status='submitting';
    flow.submitCode!(code);
    const res=await flow.done;
    return res.observation==='local_auth_present'&&res.stopped==='confirmed'
      ?{flowId,connectionId:flow.connectionId,status:'succeeded',detail:'隔离账号登录成功，登录容器已安全停止。'}
      :{flowId,connectionId:flow.connectionId,status:'failed',detail:formatLoginFailure(res.reason,flow.blockedHosts,flow.diag)};
  }
  async cancel(flowId:string):Promise<{ok:true}>{
    const flow=this.active;
    if(flow&&flow.flowId===flowId){
      flow.abort.abort();
      flow.rejectCode?.(Error('cancelled'));
      await Promise.race([flow.done.catch(()=>{}),new Promise(r=>setTimeout(r,10_000).unref())]);
    }
    return {ok:true};
  }
  async close():Promise<void>{
    if(this.active)await this.cancel(this.active.flowId);
  }
}
