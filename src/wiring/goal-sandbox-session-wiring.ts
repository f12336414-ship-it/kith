import type {AcpTransportFactory} from '../contracts/acp-transport.js';
import type {GoalSandboxOwner,GoalSandboxProfileRef,GoalSandboxServices} from '../contracts/goal-sandbox-backend.js';
import {GoalSandboxPreflightUnavailableError,NativeProviderUnavailableError} from '../contracts/goal-provider-health.js';
import {isGoalExecutionKind,isNativeExecutionKind,canonicalNativeProtocolPolicy,sameNativeProtocolPolicy,LEGACY_NATIVE_CODEX_MODE,type GoalExecutionKind,type GoalNativeProtocolPolicy} from '../contracts/goal-native-provider.js';
import {selectGoalSandbox,verifyGoalSandboxEnforcement,type GoalSandboxRequirement} from '../domain/goals/goal-sandbox-policy.js';
import type {GoalSandboxBackends} from '../runtime/goal-sandbox-backends.js';
import type {ModelPin} from '../contracts/model-types.js';
import {GoalNativeAcpProvider} from '../adapters/engines/acp/goal-native-acp-provider.js';
import {GoalAcpProvider} from '../adapters/engines/acp/goal-acp-provider.js';
/** A placement is selected by trusted host configuration, never by model arguments. */
export interface GoalSandboxModelSelection{
  pin:ModelPin;executionKind?:GoalExecutionKind;executionImageId?:string;
  sandboxProfile?:GoalSandboxProfileRef;sandboxRequirement?:Exclude<GoalSandboxRequirement,'controlled_api'>;
}
export function validateGoalSandboxSelection(c:GoalSandboxModelSelection){
  const kind=c.executionKind??'api';
  if(!isGoalExecutionKind(kind))throw Error('Invalid execution kind');
  if(kind==='api'){
    if(c.sandboxProfile||c.sandboxRequirement||c.executionImageId)throw Error('Controlled API cannot claim an isolated execution environment');
    return;
  }
  if(!c.sandboxProfile||!c.sandboxRequirement)throw new GoalSandboxPreflightUnavailableError();
}
function selectedFactory(backends:GoalSandboxBackends,c:GoalSandboxModelSelection,owner:GoalSandboxOwner,services:GoalSandboxServices,nativePolicy?:GoalNativeProtocolPolicy):AcpTransportFactory{
  return {async open(options){
    if(!c.sandboxProfile||!c.sandboxRequirement||!c.executionKind||c.executionKind==='api')throw new GoalSandboxPreflightUnavailableError();
    options.signal?.throwIfAborted();
    const a=await backends.attest(c.sandboxProfile);
    if(!a||c.executionKind==='native-acp'&&!sameNativeProtocolPolicy(nativePolicy,a.descriptor.nativePolicy))throw new GoalSandboxPreflightUnavailableError();
    const selected=selectGoalSandbox(c.sandboxRequirement,c.executionKind,[c.sandboxProfile],[a]);
    if(selected.status!=='ready')throw new GoalSandboxPreflightUnavailableError();
    options.signal?.throwIfAborted();
    const child=await backends.transport(selected.pin.ref,owner,services,selected.pin).open(options);
    // Outer runtime must prove the selected isolation; native ACP's inner mode is separately checked by AcpEngine.
    const requiredMode=c.executionKind==='native-codex'?LEGACY_NATIVE_CODEX_MODE:nativePolicy?.requiredMode;
    if(!verifyGoalSandboxEnforcement(selected.pin,child.sandboxAttestation)){
      await child.stop();
      throw new GoalSandboxPreflightUnavailableError();
    }
    if(isNativeExecutionKind(c.executionKind)&&(!requiredMode||child.requiredMode!==requiredMode)){
      await child.stop();
      throw new NativeProviderUnavailableError('inner_permission_configuration_rejected');
    }
    return child;
  }};
}
export function openGoalSandboxSession(backends:GoalSandboxBackends,c:GoalSandboxModelSelection,owner:GoalSandboxOwner,
  live:()=>boolean,acpConnection?:(pin:ModelPin)=>{baseUrl:string;key:string;proxyUrl?:string}){
  validateGoalSandboxSelection(c);
  const nativePolicy=c.executionKind==='native-acp'?canonicalNativeProtocolPolicy(c.sandboxProfile&&backends.describe(c.sandboxProfile)?.nativePolicy):null;
  if(c.executionKind==='native-acp'&&!nativePolicy)throw new GoalSandboxPreflightUnavailableError();
  const make=(s:GoalSandboxServices)=>selectedFactory(backends,c,owner,s,nativePolicy??undefined);
  if(isNativeExecutionKind(c.executionKind))return new GoalNativeAcpProvider(c.pin,owner.taskId,make,live,nativePolicy??undefined);
  if(c.executionKind!=='acp-api'||!acpConnection)throw new GoalSandboxPreflightUnavailableError('sandbox_model_bridge_unavailable');
  let upstream:ReturnType<NonNullable<typeof acpConnection>>;
  try{upstream=acpConnection(c.pin);}catch{throw new GoalSandboxPreflightUnavailableError('sandbox_model_bridge_unavailable');}
  return new GoalAcpProvider(c.pin,owner.taskId,make,upstream,live);
}
