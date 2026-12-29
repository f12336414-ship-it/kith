import {randomUUID} from 'node:crypto';
import {reviewedNativeAuthVolume} from './goal-native-config.js';

export const AGY_QUALIFICATION_VERSION='1.6.2';
const release='https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208';
/** Pinned Google distributions from the official ACP Registry; Linux ARM64 was actually observed on the target Mac. */
export const AGY_QUALIFICATION_ARTIFACTS=Object.freeze({
  'linux/arm64':Object.freeze({url:release+'/linux-arm/cli_linux_arm64.tar.gz',sha256:'857296f25ea145a2f435690a67bb9b5ffabcf1d6d9841be3d03a3a0cd0b25a69'}),
  'linux/amd64':Object.freeze({url:release+'/linux-x64/cli_linux_x64.tar.gz',sha256:'5d27b2b25f8a142815bf412d9a0bbde5e0cba4839f04616e6032f142b190736a'}),
});
export type AgyQualificationPlatform=keyof typeof AGY_QUALIFICATION_ARTIFACTS;
export function agyArtifact(platform:string){
  if(!Object.hasOwn(AGY_QUALIFICATION_ARTIFACTS,platform))throw Error('Unsupported pinned AGY qualification platform');
  return AGY_QUALIFICATION_ARTIFACTS[platform as AgyQualificationPlatform];
}
/** Google OAuth + plan-discovery endpoints empirically required by antigravity 1.6.2 `login --no-browser`. */
export const AGY_LOGIN_HOSTS=Object.freeze([
  'accounts.google.com',
  'oauth2.googleapis.com',
  'antigravity.google',
  'www.googleapis.com',
  'daily-cloudcode-pa.googleapis.com',
  'businessaicode.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'aicode.googleapis.com',
]);
/** Google explicitly identifies these as personal consumer API endpoints. Never open them for login-only. */
export const AGY_CONSUMER_MODEL_HOSTS=Object.freeze(['daily-cloudcode-pa.googleapis.com','aicode.googleapis.com']);
/** Published client-service hosts, but their necessity for personal CLI login remains unproved. */
/** A protocol probe never mounts the eventual account volume. */
export const newAgyProtocolProbeVolume=()=>reviewedNativeAuthVolume('agy-qualification-probe',randomUUID());
export const AGY_UNVERIFIED_ADJACENT_HOSTS=Object.freeze([] as string[]);
export function agyQualificationPlan(platform:string,connectionId?:string,profileId?:string){
  return {
    provider:'agy',version:AGY_QUALIFICATION_VERSION,platform,artifact:agyArtifact(platform),
    qualification:'required' as const,productionReady:false,
    stage:'offline_preparation' as const,protocolPreflight:'historical_initialize_passed_auth_required' as const,
    login:{command:['antigravity','login','--no-browser'],statusCommand:['antigravity','login','--status'],
      egress:AGY_LOGIN_HOSTS,personalModelHostsNotAllowed:AGY_CONSUMER_MODEL_HOSTS,unverifiedAdjacentHostsNotAllowed:AGY_UNVERIFIED_ADJACENT_HOSTS,
      actualLoginAllowed:false,credentialImportAllowed:false},
    ...(connectionId?{candidateVolume:reviewedNativeAuthVolume('agy',connectionId,profileId)}:{}),
    prerequisites:['reviewed_candidate_image','exclusive_credential_volume','owner_once_authorization','verified_physical_stop'],
    productionBlockers:['inner_tool_policy_unverified','credential_deny_read_unverified','personal_egress_unverified','isolated_login_persistence_unverified','fixed_model_and_mode_unverified','real_account_smoke_unverified'],
    reference:'docs/GOAL-NATIVE-ACP.md',
  };
}
