import {createHash} from 'node:crypto';
import {validNativeProviderId,type GoalReviewedNativeAuthVolume} from '../contracts/goal-acp-sandbox.js';
import {canonicalNativeProtocolPolicy,type GoalNativeProviderConfig,type GoalNativeLaunchProfile,type GoalNativeProtocolPolicy} from '../contracts/goal-native-provider.js';
/** This identifier selects a dedicated credential volume, not a credential or host directory. */
export function nativeCodexConfig(imageId:string,connectionId:string,profileId?:string,proxyUrl?:string):GoalNativeProviderConfig{
  if(!/^[a-f0-9]{64}$/.test(imageId)||!connectionId||connectionId.length>240||(profileId?.length??0)>240)throw Error('Invalid native identity');
  const profile=createHash('sha256').update(JSON.stringify(['codex',connectionId,profileId??''])).digest('hex');
  return {imageId,volume:{name:'kith-native-auth-'+profile.slice(0,32),profile},requiredMode:'permission-profile:kith_native',
    hosts:['auth.openai.com','chatgpt.com','api.openai.com'],proxyUrl};
}

/** Qualification and eventual reviewed launch use the same stable account identity; no credential is read. */
export function reviewedNativeAuthVolume(providerId:string,connectionId:string,profileId?:string):GoalReviewedNativeAuthVolume{
  if(!validNativeProviderId(providerId)||!connectionId||connectionId.length>240||(profileId?.length??0)>240)throw Error('Invalid native identity');
  const profile=createHash('sha256').update(JSON.stringify(['native-acp-v1',providerId,connectionId,profileId??''])).digest('hex');
  return {name:'kith-native-auth-'+profile.slice(0,32),profile,providerId,mountTarget:'/home/kith/native-auth'};
}
/** Source-reviewed data only. New providers use a shared volume derivation and fixed guest mount. */
export type GoalNativeLaunchDescriptor={kind:'native-codex'}|{kind:'native-acp';policy:GoalNativeProtocolPolicy;hosts:readonly string[]};
export function nativeLaunchProfile(d:GoalNativeLaunchDescriptor,imageId:string,connectionId:string,profileId?:string,proxyUrl?:string):GoalNativeLaunchProfile{
  if(d.kind==='native-codex')return {kind:d.kind,config:nativeCodexConfig(imageId,connectionId,profileId,proxyUrl)};
  if(d.kind!=='native-acp'||!/^[a-f0-9]{64}$/.test(imageId)||!connectionId||connectionId.length>240||(profileId?.length??0)>240)throw Error('Invalid native identity');
  const policy=canonicalNativeProtocolPolicy(d.policy);
  if(!policy)throw Error('Invalid reviewed native protocol policy');
  // Credential identity is stable across reviewed image/adapter changes, but never shared between providers or connections.
  const volume=reviewedNativeAuthVolume(policy.providerId,connectionId,profileId);
  return {kind:d.kind,config:{imageId,policy,volume,hosts:[...d.hosts],proxyUrl}};
}
