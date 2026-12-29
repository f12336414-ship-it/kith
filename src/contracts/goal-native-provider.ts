import {validNativeProviderId,type GoalLegacyNativeAuthVolume,type GoalReviewedNativeAuthVolume} from './goal-acp-sandbox.js';
export interface GoalNativeProviderConfig{
  imageId:string;volume:GoalLegacyNativeAuthVolume;requiredMode:string;hosts:readonly string[];proxyUrl?:string;
}
export type GoalExecutionKind='api'|'acp-api'|'native-codex'|'native-acp';
export type GoalNativeExecutionKind=Extract<GoalExecutionKind,'native-codex'|'native-acp'>;
export function isNativeExecutionKind(x:unknown):x is GoalNativeExecutionKind{return x==='native-codex'||x==='native-acp';}
export function isGoalExecutionKind(x:unknown):x is GoalExecutionKind{return x==='api'||x==='acp-api'||isNativeExecutionKind(x);}

/** A closed set of reviewed ACP tool-name encodings; not a regex or model-supplied permission rule. */
export type GoalNativeGatewayEncoding='server_tool'|'mcp_double_underscore'|'mcp_single_underscore';
const encodings:readonly GoalNativeGatewayEncoding[]=['server_tool','mcp_double_underscore','mcp_single_underscore'];
export interface GoalNativeProtocolPolicy{
  providerId:string;adapterRevision:string;requiredMode:string;gatewayEncodings:readonly GoalNativeGatewayEncoding[];
}
export function canonicalNativeProtocolPolicy(value:unknown):GoalNativeProtocolPolicy|null{
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const p=value as GoalNativeProtocolPolicy;
  if(Object.keys(p).sort().join(',')!=='adapterRevision,gatewayEncodings,providerId,requiredMode'||!validNativeProviderId(p.providerId)||
    typeof p.adapterRevision!=='string'||!/^[a-f0-9]{64}$/.test(p.adapterRevision)||typeof p.requiredMode!=='string'||!/^[A-Za-z0-9_.:-]{1,128}$/.test(p.requiredMode)||
    !Array.isArray(p.gatewayEncodings)||!p.gatewayEncodings.length||p.gatewayEncodings.length>encodings.length||
    new Set(p.gatewayEncodings).size!==p.gatewayEncodings.length||p.gatewayEncodings.some(e=>!encodings.includes(e)))return null;
  return {providerId:p.providerId,adapterRevision:p.adapterRevision,requiredMode:p.requiredMode,gatewayEncodings:[...p.gatewayEncodings].sort()};
}
export function sameNativeProtocolPolicy(a:unknown,b:unknown):boolean{
  const left=canonicalNativeProtocolPolicy(a),right=canonicalNativeProtocolPolicy(b);
  return !!left&&!!right&&JSON.stringify(left)===JSON.stringify(right);
}
export const LEGACY_NATIVE_CODEX_MODE='permission-profile:kith_native';
export const LEGACY_NATIVE_GATEWAY_ENCODINGS:readonly GoalNativeGatewayEncoding[]=['server_tool','mcp_double_underscore'];
export function nativeGatewayToolName(encoding:GoalNativeGatewayEncoding,tool:string):string{
  switch(encoding){
    case 'server_tool':return 'kith_goal_gateway_'+tool;
    case 'mcp_double_underscore':return 'mcp__kith_goal_gateway__'+tool;
    case 'mcp_single_underscore':return 'mcp_kith_goal_gateway_'+tool;
  }
}
export interface GoalReviewedNativeProviderConfig{
  imageId:string;volume:GoalReviewedNativeAuthVolume;policy:GoalNativeProtocolPolicy;hosts:readonly string[];proxyUrl?:string;
}
/** Legacy profile stays byte-compatible; future reviewed providers share native-acp. */
export type GoalNativeLaunchProfile={kind:'native-codex';config:GoalNativeProviderConfig}|{kind:'native-acp';config:GoalReviewedNativeProviderConfig};


/** UI compatibility metadata, never an execution or authentication attestation. */
export type GoalNativeAdapterState='configured'|'image_required'|'qualification_required'|'unsupported'|'invalid_binding';
export interface GoalNativeAdapterStatus{
  adapter:GoalNativeAdapterState;detail:string;
  /** Historical protocol-only observation, not current target or account qualification. */
  protocolPreflight?:{state:'historical_initialize_passed';version:string;platform:string;checkedAt:string;sessionNew?:'authentication_required'};
}
export interface GoalNativeConnectionStatus extends GoalNativeAdapterStatus{
  /** The connection record is retained; login/model become verified only after real isolated execution proof. */
  binding:'retained';login:'unknown'|'verified';model:'history_only'|'not_checked'|'verified';
}
export interface GoalModelHealthStatus{
  configured:boolean;label:string;status:string;blocked?:boolean;retryAt?:number;policyBlocked?:boolean;
  native?:GoalNativeConnectionStatus;modelPin?:'fixed'|'missing'|'unavailable';
}
