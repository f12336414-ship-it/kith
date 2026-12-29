import {createHash} from 'node:crypto';
import type {GoalNativeProviderConfig} from '../contracts/goal-native-provider.js';
/** This identifier selects a dedicated credential volume, not a credential or host directory. */
export function nativeCodexConfig(imageId:string,connectionId:string,profileId?:string,proxyUrl?:string):GoalNativeProviderConfig{
  if(!/^[a-f0-9]{64}$/.test(imageId)||!connectionId||connectionId.length>240||(profileId?.length??0)>240)throw Error('Invalid native identity');
  const profile=createHash('sha256').update(JSON.stringify(['codex',connectionId,profileId??''])).digest('hex');
  return {imageId,volume:{name:'kith-native-auth-'+profile.slice(0,32),profile},requiredMode:'permission-profile:kith_native',
    hosts:['auth.openai.com','chatgpt.com','api.openai.com'],proxyUrl};
}
