import type {GoalNativeAuthVolume} from './goal-acp-sandbox.js';
export interface GoalNativeProviderConfig{
  imageId:string;volume:GoalNativeAuthVolume;requiredMode:string;hosts:readonly string[];proxyUrl?:string;
}
export type GoalExecutionKind='api'|'acp-api'|'native-codex';
