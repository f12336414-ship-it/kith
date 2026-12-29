import type {AcpTransportFactory} from '../contracts/acp-transport.js';
import type {GoalSandboxOwner,GoalSandboxProfileRef,GoalSandboxServices} from '../contracts/goal-sandbox-backend.js';
import {GoalSandboxPreflightUnavailableError} from '../contracts/goal-provider-health.js';
import type {GoalExecutionKind} from '../contracts/goal-native-provider.js';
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
  if(kind==='api'){
    if(c.sandboxProfile||c.sandboxRequirement||c.executionImageId)throw Error('Controlled API cannot claim an isolated execution environment');
    return;
  }
  if(!c.sandboxProfile||!c.sandboxRequirement)throw new GoalSandboxPreflightUnavailableError();
}
function selectedFactory(backends:GoalSandboxBackends,c:GoalSandboxModelSelection,owner:GoalSandboxOwner,services:GoalSandboxServices):AcpTransportFactory{
  return {async open(options){
    if(!c.sandboxProfile||!c.sandboxRequirement||!c.executionKind||c.executionKind==='api')throw new GoalSandboxPreflightUnavailableError();
    options.signal?.throwIfAborted();
    const a=await backends.attest(c.sandboxProfile);
    if(!a)throw new GoalSandboxPreflightUnavailableError();
    const selected=selectGoalSandbox(c.sandboxRequirement,c.executionKind,[c.sandboxProfile],[a]);
    if(selected.status!=='ready')throw new GoalSandboxPreflightUnavailableError();
    options.signal?.throwIfAborted();
    const child=await backends.transport(selected.pin.ref,owner,services,selected.pin).open(options);
    // Outer runtime must prove the selected isolation; native ACP's inner mode is separately checked by AcpEngine.
    if(!verifyGoalSandboxEnforcement(selected.pin,child.sandboxAttestation)){
      await child.stop();
      throw Error('Sandbox placement enforcement unverified');
    }
    return child;
  }};
}
export function openGoalSandboxSession(backends:GoalSandboxBackends,c:GoalSandboxModelSelection,owner:GoalSandboxOwner,
  live:()=>boolean,acpConnection?:(pin:ModelPin)=>{baseUrl:string;key:string;proxyUrl?:string}){
  validateGoalSandboxSelection(c);
  const make=(s:GoalSandboxServices)=>selectedFactory(backends,c,owner,s);
  if(c.executionKind==='native-codex')return new GoalNativeAcpProvider(c.pin,owner.taskId,make,live);
  if(c.executionKind!=='acp-api'||!acpConnection)throw new GoalSandboxPreflightUnavailableError('sandbox_model_bridge_unavailable');
  let upstream:ReturnType<NonNullable<typeof acpConnection>>;
  try{upstream=acpConnection(c.pin);}catch{throw new GoalSandboxPreflightUnavailableError('sandbox_model_bridge_unavailable');}
  return new GoalAcpProvider(c.pin,owner.taskId,make,upstream,live);
}
