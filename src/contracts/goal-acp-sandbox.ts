export interface GoalExecutionOwner{id:string;taskId:string;leaseToken:string}
/** The legacy shape deliberately retains its original Codex mount during recovery. */
export interface GoalLegacyNativeAuthVolume{name:string;profile:string;providerId?:never;mountTarget?:never}
export interface GoalReviewedNativeAuthVolume{name:string;profile:string;providerId:string;mountTarget:'/home/kith/native-auth'}
export type GoalNativeAuthVolume=GoalLegacyNativeAuthVolume|GoalReviewedNativeAuthVolume;
export const validNativeProviderId=(x:unknown):x is string=>typeof x==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(x);
/** Only durable, fixed mount identities. Never accept a host-provided path or unknown legacy spelling. */
export function nativeAuthMountTarget(v:unknown):'/home/kith/codex'|'/home/kith/native-auth'|null{
  if(!v||typeof v!=='object'||Array.isArray(v))return null;
  const r=v as Record<string,unknown>,keys=Object.keys(r).sort().join(',');
  if(typeof r.name!=='string'||!/^kith-native-auth-[a-f0-9]{32}$/.test(r.name)||typeof r.profile!=='string'||!/^[a-f0-9]{64}$/.test(r.profile))return null;
  if(keys==='name,profile')return '/home/kith/codex';
  return keys==='mountTarget,name,profile,providerId'&&validNativeProviderId(r.providerId)&&r.mountTarget==='/home/kith/native-auth'&&
    r.name==='kith-native-auth-'+r.profile.slice(0,32)?r.mountTarget:null;
}
export interface GoalAcpResource{
  id:string;attemptId:string;daemonId:string;name:string;imageId:string;authVolume:GoalNativeAuthVolume|null;containerId:string|null;startAdmitted:boolean;cleaned:boolean;
}
export interface GoalAcpResourceJournal{
  reserve(attempt:GoalExecutionOwner,daemonId:string,imageId:string,now:number,authVolume?:GoalNativeAuthVolume):GoalAcpResource|null;
  bind(id:string,containerId:string):boolean;
  admitStart(id:string,attempt:GoalExecutionOwner,now:number):boolean;
  markStopped(id:string,evidence:string,cleaned:boolean):boolean;
  get(id:string):GoalAcpResource|null;
  outstanding():readonly GoalAcpResource[];
}
