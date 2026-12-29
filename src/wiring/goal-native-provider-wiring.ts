import {GoalNativeAcpProvider} from '../adapters/engines/acp/goal-native-acp-provider.js';
import {GoalNativeEgress} from '../adapters/sandbox/goal-native-egress.js';
import type {GoalAcpDockerSandbox} from '../adapters/sandbox/goal-acp-docker-sandbox.js';
import type {GoalExecutionOwner} from '../contracts/goal-acp-sandbox.js';
import type {GoalNativeProviderConfig} from '../contracts/goal-native-provider.js';
import type {ModelPin} from '../contracts/model-types.js';
export function openGoalNativeProvider(pin:ModelPin,owner:GoalExecutionOwner,config:GoalNativeProviderConfig,sandbox:GoalAcpDockerSandbox,live:()=>boolean){
  const egress=new GoalNativeEgress(config.hosts,undefined,undefined,config.proxyUrl);
  return new GoalNativeAcpProvider(pin,owner.taskId,s=>sandbox.factory(owner,config.imageId,{...s,tunnel:(host,port,signal)=>egress.open(host,port,signal)},true,{volume:config.volume,requiredMode:config.requiredMode}),live);
}
