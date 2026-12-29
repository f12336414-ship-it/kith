import type {AcpProcessTransport,AcpTransportFactory} from './acp-transport.js';
import type {GoalExecutionKind,GoalNativeProtocolPolicy} from './goal-native-provider.js';
import type {AgentSessionOptions} from './ports.js';

/** The only launch selection runtime can carry: an immutable host-reviewed profile identity. */
export type GoalSandboxRequirement='local_isolated'|'isolated_environment'|'controlled_api';
export interface GoalSandboxProfileRef{backendId:string;profileId:string}
export type GoalSandboxFeature='filesystem-isolation'|'network-egress-control'|'process-isolation'|'credential-isolation'|'managed-gateway'|'verified-stop-recovery'|'native-inner-isolation';
export interface GoalSandboxDescriptor{
  ref:GoalSandboxProfileRef;isolation:'host-process'|'container';location:'owner-local'|'independent'|'host-api';
  executionKinds:readonly GoalExecutionKind[];features:readonly GoalSandboxFeature[];
  /** Required for native-acp, absent in legacy profiles. Included in the exact attestation. */
  nativePolicy?:GoalNativeProtocolPolicy;
}
export interface GoalSandboxAvailability{
  state:'unavailable'|'unverified'|'ready';reason:string;stage:'preflight'|'enforced';instanceId:string|null;proofRevision:string|null;
}
export interface GoalSandboxAttestation{descriptor:GoalSandboxDescriptor;availability:GoalSandboxAvailability}
export interface GoalSandboxPlacementProof{instanceId:string;proofRevision:string}
export interface GoalSandboxTransport extends AcpProcessTransport{sandboxAttestation:GoalSandboxAttestation}
export interface GoalSandboxTransportFactory extends AcpTransportFactory{
  open(options:AgentSessionOptions):Promise<GoalSandboxTransport>;
}
export interface GoalSandboxOwnerRef{scope:'attempt'|'auxiliary';id:string}
export interface GoalSandboxOwner extends GoalSandboxOwnerRef{taskId:string;leaseToken:string}
export interface GoalSandboxServices{
  active():boolean;
  model(body:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
  mcp(body:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
}
export interface GoalSandboxStopProof{confirmed:boolean;evidence:string;cleanupPending?:boolean}
export interface GoalSandboxBackend{
  readonly id:string;
  describe(ref:GoalSandboxProfileRef):GoalSandboxDescriptor|null;
  /** Preflight is not native provider login or inner isolation proof. */
  availability(ref:GoalSandboxProfileRef):Promise<GoalSandboxAvailability>;
  transport(ref:GoalSandboxProfileRef,owner:GoalSandboxOwner,services:GoalSandboxServices,expected?:GoalSandboxPlacementProof):GoalSandboxTransportFactory;
  /** True whenever execution cannot yet be independently ruled out; a stopped tombstone is not an active execution. */
  ownerActive(owner:GoalSandboxOwnerRef):boolean;
  /** Only called after current execution is fenced/stopping. Recovery does not need current launch configuration. */
  recoverOwner(owner:GoalSandboxOwnerRef,route?:GoalSandboxOwnerRoute):Promise<GoalSandboxStopProof>;
  sweep():Promise<void>;
}
export interface GoalSandboxOwnerRoute{
  readonly owner:GoalSandboxOwnerRef;readonly ref:GoalSandboxProfileRef;readonly state:'active'|'stopped';
  /** Null only for pre-proof routes. Recovery remains possible; launch never reuses an old owner. */
  readonly placement:GoalSandboxPlacementProof|null;readonly enforcementVerified:boolean;
  /** Execution may be proved stopped while its late-create/cleanup tombstone remains active. */
  readonly executionStopped:boolean;
}
export interface GoalSandboxRouteJournal{
  pin(owner:GoalSandboxOwnerRef,ref:GoalSandboxProfileRef,proof:GoalSandboxPlacementProof):boolean;
  markEnforced(owner:GoalSandboxOwnerRef,ref:GoalSandboxProfileRef,proof:GoalSandboxPlacementProof):boolean;
  get(owner:GoalSandboxOwnerRef):GoalSandboxOwnerRoute|null;
  /** CAS against the original route and placement. Pending cleanup retains an active route. */
  confirmExecutionStopped(route:GoalSandboxOwnerRoute,cleanupPending:boolean):boolean;
  /** Stable, bounded durable owner ordering for fair recovery across sweeps. */
  activeCandidates(after:GoalSandboxOwnerRef|null,limit:number):readonly GoalSandboxOwnerRoute[];
  unresolvedBackends():readonly string[];
}
