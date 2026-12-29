import {createHash} from 'node:crypto';
import {isGoalExecutionKind,isNativeExecutionKind,canonicalNativeProtocolPolicy,type GoalExecutionKind} from '../../contracts/goal-native-provider.js';
import type {GoalSandboxAttestation,GoalSandboxDescriptor,GoalSandboxFeature,GoalSandboxProfileRef,GoalSandboxRequirement} from '../../contracts/goal-sandbox-backend.js';

/** Set only from trusted owner/lane/model configuration. A Task/Skill/model cannot relax this placement requirement. */
export type {GoalSandboxRequirement} from '../../contracts/goal-sandbox-backend.js';
export type GoalSandboxBlocker='invalid_owner_selection'|'profile_not_discovered'|'ambiguous_profile'|'invalid_attestation'|'backend_not_ready'|
  'provider_incompatible'|'isolation_insufficient'|'location_incompatible'|'features_missing';

export interface GoalSandboxPin{
  ref:GoalSandboxProfileRef;
  requirement:GoalSandboxRequirement;
  executionKind:GoalExecutionKind;
  instanceId:string;
  proofRevision:string;
  fingerprint:string;
}
interface Rejection{ref:GoalSandboxProfileRef;reason:GoalSandboxBlocker;missingFeatures?:readonly GoalSandboxFeature[]}
export type GoalSandboxSelection={status:'ready';pin:GoalSandboxPin}|{status:'blocked';reason:'invalid_owner_selection'|'no_verified_profile';rejections:readonly Rejection[]};

const apiFeatures:readonly GoalSandboxFeature[]=['network-egress-control','credential-isolation','managed-gateway','verified-stop-recovery'];
const isolatedFeatures:readonly GoalSandboxFeature[]=[...apiFeatures,'filesystem-isolation','process-isolation'];
const allFeatures:readonly GoalSandboxFeature[]=[...isolatedFeatures,'native-inner-isolation'];
const requirements:readonly GoalSandboxRequirement[]=['local_isolated','isolated_environment','controlled_api'];
const backendId=/^[a-z][a-z0-9_.-]{0,63}$/;
const sha=/^[a-f0-9]{64}$/;
function exactRef(ref:GoalSandboxProfileRef){return !!ref&&typeof ref.backendId==='string'&&backendId.test(ref.backendId)&&typeof ref.profileId==='string'&&sha.test(ref.profileId);}
function sameRef(a:GoalSandboxProfileRef|undefined,b:GoalSandboxProfileRef){return a?.backendId===b?.backendId&&a?.profileId===b?.profileId;}
function stableIdentity(x:unknown):x is string{return typeof x==='string'&&/^[a-zA-Z0-9_.:-]{1,256}$/.test(x);}
function ownerPolicyValid(requirement:GoalSandboxRequirement,kind:GoalExecutionKind,refs:readonly GoalSandboxProfileRef[]){
  return requirements.includes(requirement)&&isGoalExecutionKind(kind)&&Array.isArray(refs)&&refs.length>0&&refs.length<=16&&refs.every(exactRef)&&
    new Set(refs.map(r=>JSON.stringify([r.backendId,r.profileId]))).size===refs.length;
}
function validDescriptor(d:GoalSandboxDescriptor){
  return !!d&&exactRef(d.ref)&&['host-process','container'].includes(d.isolation)&&['owner-local','independent','host-api'].includes(d.location)&&
    Array.isArray(d.executionKinds)&&d.executionKinds.length>0&&new Set(d.executionKinds).size===d.executionKinds.length&&d.executionKinds.every(isGoalExecutionKind)&&
    Array.isArray(d.features)&&new Set(d.features).size===d.features.length&&d.features.every(f=>allFeatures.includes(f))&&
    (d.executionKinds.includes('native-acp')?!!canonicalNativeProtocolPolicy(d.nativePolicy)&&d.executionKinds.length===1:d.nativePolicy===undefined)&&
    (d.isolation==='host-process'?(d.location==='host-api'?d.executionKinds.every(k=>k==='api'):d.location==='owner-local'):d.location!=='host-api');
}
function rejected(ref:GoalSandboxProfileRef,reason:GoalSandboxBlocker,missingFeatures?:readonly GoalSandboxFeature[]):Rejection{
  return {ref,reason,...(missingFeatures?.length?{missingFeatures}:{})};
}
function inspect(ref:GoalSandboxProfileRef,requirement:GoalSandboxRequirement,kind:GoalExecutionKind,attestations:readonly GoalSandboxAttestation[]):GoalSandboxPin|Rejection{
  const matches=attestations.filter(a=>a&&sameRef(a.descriptor?.ref,ref));
  if(matches.length!==1)return rejected(ref,matches.length?'ambiguous_profile':'profile_not_discovered');
  const {descriptor:d,availability:a}=matches[0];
  if(!validDescriptor(d)||!a||!['preflight','enforced'].includes(a.stage)||!['ready','unavailable','unverified'].includes(a.state))return rejected(ref,'invalid_attestation');
  if(a.state!=='ready')return rejected(ref,'backend_not_ready');
  if(!stableIdentity(a.instanceId)||!stableIdentity(a.proofRevision))return rejected(ref,'invalid_attestation');
  if(!d.executionKinds.includes(kind)||(requirement==='controlled_api'?kind!=='api':kind==='api'))return rejected(ref,'provider_incompatible');
  // The existing API execution transport has no guest process. Never pretend it is running in an isolated backend.
  if(requirement==='controlled_api'&&d.isolation!=='host-process'||requirement==='isolated_environment'&&d.isolation!=='container')return rejected(ref,'isolation_insufficient');
  if(requirement==='local_isolated'&&d.location!=='owner-local'||requirement==='controlled_api'&&d.location!=='host-api')return rejected(ref,'location_incompatible');
  // Native-inner isolation is a per-open enforced proof, never a preflight declaration.
  if(a.stage==='preflight'&&d.features.includes('native-inner-isolation'))return rejected(ref,'invalid_attestation');
  const required=requirement==='controlled_api'?apiFeatures:isolatedFeatures;
  const missing=required.filter(f=>!d.features.includes(f));
  if(missing.length)return rejected(ref,'features_missing',missing);
  const profile={backendId:ref.backendId,profileId:ref.profileId};
  const featureIdentity=d.features.filter(f=>f!=='native-inner-isolation').slice().sort();
  const fingerprint=createHash('sha256').update(JSON.stringify(['goal-sandbox-pin-v1',profile,requirement,kind,d.isolation,d.location,
    [...d.executionKinds].sort(),featureIdentity,a.instanceId,a.proofRevision,...(d.nativePolicy?[canonicalNativeProtocolPolicy(d.nativePolicy)]:[])])).digest('hex');
  return {ref:profile,requirement,executionKind:kind,instanceId:a.instanceId,proofRevision:a.proofRevision,fingerprint};
}
/** Only explicitly configured profile refs, in owner order. No discovery-based fallback or weakened trust boundary. */
export function selectGoalSandbox(requirement:GoalSandboxRequirement,kind:GoalExecutionKind,orderedProfiles:readonly GoalSandboxProfileRef[],attestations:readonly GoalSandboxAttestation[]):GoalSandboxSelection{
  if(!ownerPolicyValid(requirement,kind,orderedProfiles)||!Array.isArray(attestations))return {status:'blocked',reason:'invalid_owner_selection',rejections:[]};
  const rejections:Rejection[]=[];
  for(const ref of orderedProfiles){
    const result=inspect(ref,requirement,kind,attestations);
    if('fingerprint' in result)return {status:'ready',pin:result};
    rejections.push(result);
  }
  return {status:'blocked',reason:'no_verified_profile',rejections};
}
/** Revalidate the immutable pin against the current trusted requirement and exact current profile. Never reselect a different backend here. */
export function verifyGoalSandboxPin(pin:GoalSandboxPin,requirement:GoalSandboxRequirement,kind:GoalExecutionKind,orderedProfiles:readonly GoalSandboxProfileRef[],attestations:readonly GoalSandboxAttestation[]):boolean{
  if(!pin||pin.requirement!==requirement||pin.executionKind!==kind||!exactRef(pin.ref)||!ownerPolicyValid(requirement,kind,orderedProfiles)||!Array.isArray(attestations)||
    !orderedProfiles.some(r=>sameRef(r,pin.ref)))return false;
  const current=inspect(pin.ref,requirement,kind,attestations);
  return 'fingerprint' in current&&current.fingerprint===pin.fingerprint&&current.instanceId===pin.instanceId&&current.proofRevision===pin.proofRevision;
}
/** Before using an isolated transport, its adapter proves actual outer enforcement. Native inner proof is a later, separate handshake. */
export function verifyGoalSandboxEnforcement(pin:GoalSandboxPin,attestation:GoalSandboxAttestation){
  return !!pin&&!!attestation&&attestation.availability?.stage==='enforced'&&verifyGoalSandboxPin(pin,pin.requirement,pin.executionKind,[pin.ref],[attestation]);
}
/** Only the real native handshake may produce this additional feature. It must remain tied to the exact outer pin. */
export function verifyGoalSandboxNativeInner(pin:GoalSandboxPin,attestation:GoalSandboxAttestation){
  return isNativeExecutionKind(pin?.executionKind)&&verifyGoalSandboxEnforcement(pin,attestation)&&attestation.descriptor.features.includes('native-inner-isolation');
}
