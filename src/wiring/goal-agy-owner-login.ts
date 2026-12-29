import {createHash} from 'node:crypto';
import {GoalNativeEgress} from '../adapters/sandbox/goal-native-egress.js';
import {configuredProxyUrl} from '../contracts/configured-proxy.js';
import type {GoalAcpDockerCli} from '../adapters/sandbox/goal-acp-docker-cli.js';
import {GoalAcpDockerSandbox} from '../adapters/sandbox/goal-acp-docker-sandbox.js';
import {agyAuthorizationMetadataDigest} from '../adapters/sandbox/goal-agy-qualification-protocol.js';
import {GoalAgyPrivateTerminal,type AgyOwnerTerminal} from '../adapters/sandbox/goal-agy-private-terminal.js';
import type {SqliteGoalAgyOwnerTickets} from '../adapters/storage/sqlite-goal-agy-owner-ticket.js';
import type {SqliteGoalAgyQualificationResources} from '../adapters/storage/sqlite-goal-agy-qualification.js';
import {AGY_LOGIN_HOSTS,agyArtifact,type AgyQualificationPlatform} from './goal-native-agy-qualification.js';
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
    return await controller.run({stage:'login',imageId:r.imageId,volume,proxyUrl,signal:d.signal,networkStillReviewed:stillReviewed,ownerCode:async(url,s)=>{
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
