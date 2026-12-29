import type {GoalNativeAuthVolume} from './goal-acp-sandbox.js';
export interface GoalNativeProviderConfig{
  imageId:string;volume:GoalNativeAuthVolume;requiredMode:string;hosts:readonly string[];proxyUrl?:string;
}
export type GoalExecutionKind='api'|'acp-api'|'native-codex';

/** UI compatibility metadata, never an execution or authentication attestation. */
export type GoalNativeAdapterState='configured'|'image_required'|'qualification_required'|'unsupported'|'invalid_binding';
export interface GoalNativeAdapterStatus{
  adapter:GoalNativeAdapterState;detail:string;
}
export interface GoalNativeConnectionStatus extends GoalNativeAdapterStatus{
  /** The connection record is retained, not proof of current account authentication. */
  binding:'retained';login:'unknown';model:'history_only'|'not_checked';
}
export interface GoalModelHealthStatus{
  configured:boolean;label:string;status:string;blocked?:boolean;retryAt?:number;policyBlocked?:boolean;
  native?:GoalNativeConnectionStatus;modelPin?:'fixed'|'missing'|'unavailable';
}
