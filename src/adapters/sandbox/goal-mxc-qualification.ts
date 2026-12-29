import {createHash} from 'node:crypto';
import {release} from 'node:os';

/** Independently read from the official npm distribution; no JS/native module is loaded here. */
export const GOAL_MXC_PIN=Object.freeze({
  name:'@microsoft/mxc-sdk',version:'1.3.0',contract:'1.0.0',archiveBytes:43160677,
  archiveIntegrity:'sha512-E8JQKWf3D5E82lvrNF6UiCyR5NDjK7jXOokg7zZWWGmDhLTHZJ1K67Xr7XKgpfWimKEn82UJDPPHqca2WWzQ2Q==',
  tarball:'https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-1.3.0.tgz',
});
export type GoalMxcBackend='bubblewrap'|'seatbelt'|'processcontainer';
export interface GoalMxcHost{platform:string;arch:string;nodeVersion:string;osRelease:string}
export type GoalMxcArtifactProof=Readonly<{version:'1.3.0';integrity:string;bytes:number}>;
export type GoalMxcLockProof=Readonly<{version:'1.3.0';lockDigest:string;packages:number}>;
const archiveProofs=new WeakSet<object>(),lockProofs=new WeakSet<object>();
export function verifyGoalMxcDistribution(bytes:Uint8Array):GoalMxcArtifactProof|null{
  if(!(bytes instanceof Uint8Array)||bytes.byteLength!==GOAL_MXC_PIN.archiveBytes)return null;
  const digest='sha512-'+createHash('sha512').update(bytes).digest('base64');
  if(digest!==GOAL_MXC_PIN.archiveIntegrity)return null;
  const proof=Object.freeze({version:GOAL_MXC_PIN.version,integrity:digest,bytes:bytes.byteLength});
  archiveProofs.add(proof);
  return proof;
}
/** An npm integrity-pinned lock is necessary, not an installed-file or runtime attestation. */
export function reviewGoalMxcLock(bytes:Uint8Array):GoalMxcLockProof|null{
  if(!(bytes instanceof Uint8Array)||bytes.byteLength>2097152)return null;
  try{
    const lock=JSON.parse(Buffer.from(bytes).toString('utf8'));
    if(![2,3].includes(lock.lockfileVersion)||!lock.packages||Array.isArray(lock.packages))return null;
    const entries=Object.entries(lock.packages),root=lock.packages[''],sdk=lock.packages['node_modules/@microsoft/mxc-sdk'];
    if(entries.length>512||root?.dependencies?.[GOAL_MXC_PIN.name]!==GOAL_MXC_PIN.version||
      sdk?.version!==GOAL_MXC_PIN.version||sdk.integrity!==GOAL_MXC_PIN.archiveIntegrity||sdk.resolved!==GOAL_MXC_PIN.tarball)return null;
    for(const [name,value] of entries){
      if(name==='')continue;
      const entry=value as {version?:string;integrity?:string;resolved?:string;link?:boolean};
      if(!name.startsWith('node_modules/')||name.includes('..')||entry?.link||!/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(entry?.version??'')||
        !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity??'')||typeof entry.resolved!=='string')return null;
      const url=new URL(entry.resolved);
      if(url.protocol!=='https:'||url.hostname!=='registry.npmjs.org'||url.port||url.username||url.password||url.search||url.hash||!url.pathname.endsWith('.tgz'))return null;
    }
    if(!['koffi','node-pty','semver'].every(name=>typeof sdk.dependencies?.[name]==='string'&&entries.some(([path])=>path==='node_modules/'+name||path==='node_modules/@microsoft/mxc-sdk/node_modules/'+name)))return null;
    const proof=Object.freeze({version:GOAL_MXC_PIN.version,lockDigest:createHash('sha256').update(bytes).digest('hex'),packages:entries.length-1});
    lockProofs.add(proof);
    return proof;
  }catch{return null;}
}
export const isGoalMxcArchiveProof=(p:unknown):p is GoalMxcArtifactProof=>!!p&&typeof p==='object'&&archiveProofs.has(p);
export const isGoalMxcLockProof=(p:unknown):p is GoalMxcLockProof=>!!p&&typeof p==='object'&&lockProofs.has(p);
export function actualGoalMxcHost():GoalMxcHost{return {platform:process.platform,arch:process.arch,nodeVersion:process.versions.node,osRelease:release()};}

export interface GoalMxcAdvisorySdk{getPlatformSupport():unknown;getAvailableBackends():unknown}
export interface GoalMxcAdvisory{
  source:'not_attempted'|'injected_synthetic'|'audited_host_fixture';
  verdict:'not_attempted'|'available_advisory'|'unavailable_advisory'|'malformed_advisory';
  backend:GoalMxcBackend|null;
  warnings:boolean;
}
const advisories=new WeakSet<object>();
function attestedAdvisory<T extends GoalMxcAdvisory>(value:T):T{
  const frozen=Object.freeze(value);
  advisories.add(frozen);
  return frozen;
}
export const goalMxcBackend=(platform:string):GoalMxcBackend|null=>platform==='linux'?'bubblewrap':platform==='darwin'?'seatbelt':platform==='win32'?'processcontainer':null;
function nodeVersion(v:string){
  const m=/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  return m?{major:Number(m[1]),minor:Number(m[2])}:null;
}
export function mxcHostBlockers(host:GoalMxcHost):readonly string[]{
  const errors:string[]=[],backend=goalMxcBackend(host.platform),node=nodeVersion(host.nodeVersion);
  if(!backend)errors.push('unsupported_platform');
  if(!['x64','arm64'].includes(host.arch))errors.push('unsupported_architecture');
  if(!node||node.major<24)errors.push('node24_required');
  if(host.platform==='win32'){
    if(!node||!(node.major===24&&node.minor>=21||node.major===26&&node.minor>=8))errors.push('windows_native_stdio_version_unverified');
    errors.push('windows_psec_patch_unverified','windows_required_telemetry_no_unrouted_build_attestation','windows_descendant_drain_unproven');
  }
  if(host.platform==='darwin'){
    if(Number(host.osRelease.split('.')[0])<24||!/^\d+\./.test(host.osRelease))errors.push('macos15_required');
    if(host.arch==='x64')errors.push('official_pin_intel_macos_asset_missing');
    errors.push('seatbelt_descendant_stop_best_effort','seatbelt_deprecated_primitive');
  }
  return errors;
}
const list=(x:unknown):x is string[]=>Array.isArray(x)&&x.length<=128&&x.every(v=>typeof v==='string'&&v.length<=256);
/** Advisory checks never execute a sandbox workload; not even this probe loads Windows binaries. */
export function observeGoalMxcAdvisory(sdk:GoalMxcAdvisorySdk,host:GoalMxcHost,source:'injected_synthetic'|'audited_host_fixture'):GoalMxcAdvisory{
  const backend=goalMxcBackend(host.platform),blocked=mxcHostBlockers(host).some(b=>!['seatbelt_descendant_stop_best_effort','seatbelt_deprecated_primitive'].includes(b));
  if(!backend||blocked||actualGoalMxcHost().platform==='win32')return attestedAdvisory({source:'not_attempted',verdict:'not_attempted',backend,warnings:false});
  try{
    const p=sdk.getPlatformSupport() as {isSupported?:unknown;availableMethods?:unknown;isolationWarnings?:unknown};
    const backends=sdk.getAvailableBackends();
    if(!p||typeof p.isSupported!=='boolean'||!list(p.availableMethods)||p.isolationWarnings!==undefined&&!list(p.isolationWarnings)||!Array.isArray(backends)||backends.length>32||
      backends.some(b=>!b||typeof b.backend!=='string'||!list(b.capabilities)||!list(b.warnings)))
      return attestedAdvisory({source,verdict:'malformed_advisory',backend,warnings:false});
    const matched=backends.filter(b=>b.backend===backend);
    const warnings=!!p.isolationWarnings?.length||matched.some(b=>b.warnings.length>0);
    return attestedAdvisory({source,backend,warnings,verdict:p.isSupported&&p.availableMethods.includes(backend)&&matched.length===1?'available_advisory':'unavailable_advisory'});
  }catch{
    // Native error details may contain local filesystem paths. Never expose them.
    return attestedAdvisory({source,verdict:'unavailable_advisory',backend,warnings:false});
  }
}
export interface GoalMxcProofRequirement{id:string;status:'verified_archive'|'reviewed_lock'|'vendor_documented'|'advisory_only'|'unverified'|'blocked'}
export interface GoalMxcQualificationReport{
  pinnedSdkVersion:string;contractVersion:string;host:GoalMxcHost;backend:GoalMxcBackend|null;
  advisory:GoalMxcAdvisory;proofRequirements:readonly GoalMxcProofRequirement[];blockers:readonly string[];
  status:'blocked'|'candidate_unverified';productionReady:false;credentialBackedAcpReady:false;
}
export class GoalMxcQualification{
  constructor(private readonly host=actualGoalMxcHost()){}
  report(archive?:GoalMxcArtifactProof,lock?:GoalMxcLockProof,advisory?:GoalMxcAdvisory):GoalMxcQualificationReport{
    const host=this.host,backend=goalMxcBackend(host.platform),hostBlockers=mxcHostBlockers(host);
    const a=advisory&&advisories.has(advisory)?advisory:{source:'not_attempted' as const,verdict:'not_attempted' as const,backend,warnings:false};
    const proofs:GoalMxcProofRequirement[]=[
      {id:'official_archive_integrity',status:isGoalMxcArchiveProof(archive)?'verified_archive':'unverified'},
      {id:'dependency_lock_integrities',status:isGoalMxcLockProof(lock)?'reviewed_lock':'unverified'},
      {id:'installed_sdk_and_native_dependency_identity',status:'unverified'},
      {id:'backend_availability',status:a.verdict==='available_advisory'&&a.backend===backend&&!a.warnings?'advisory_only':'unverified'},
      {id:'target_host_filesystem_positive_and_negative',status:'unverified'},
      {id:'target_host_network_egress_ingress_and_ipc',status:'unverified'},
      {id:'authoritative_descendant_stop_and_recovery',status:host.platform==='win32'||host.platform==='darwin'?'blocked':'unverified'},
      {id:'owner_crash_and_late_launch_resource_fence',status:'unverified'},
      {id:'hard_cpu_memory_pid_and_wall_limits',status:'unverified'},
      {id:'telemetry_routing_attestation',status:host.platform==='win32'?'blocked':backend?'vendor_documented':'unverified'},
      {id:'native_credential_isolation',status:'blocked'},
    ];
    const blockers=[...hostBlockers,...proofs.filter(p=>['unverified','blocked','advisory_only'].includes(p.status)).map(p=>p.id)];
    if(host.platform==='linux')blockers.push('nested_user_namespace_blocked');
    return {pinnedSdkVersion:GOAL_MXC_PIN.version,contractVersion:GOAL_MXC_PIN.contract,host,backend,advisory:a,proofRequirements:proofs,
      blockers:[...new Set(blockers)],status:hostBlockers.length?'blocked':'candidate_unverified',productionReady:false,credentialBackedAcpReady:false};
  }
  /** Qualification observations cannot be converted into an execution permit by caller JSON. */
  assertProductionReady():never{throw Error('MXC production isolation and stop/recovery have not been independently qualified');}
}
