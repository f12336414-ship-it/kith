import type {GoalSandboxProfileRef} from './goal-sandbox-backend.js';
import type {GoalExecutionKind} from './goal-native-provider.js';
import type {ModelPin} from './model-types.js';
export interface CapabilityBinding{id:string;version:string}
export interface SkillCapabilityManifest{id:string;version:string;enabled:boolean;provides:readonly string[];requiresMcp:readonly {serviceId:string;tool:string}[]}
export interface McpCapabilityManifest{id:string;version:string;health:'available'|'degraded'|'offline';tools:readonly {name:string;provides:readonly string[]}[]}
export interface WorkerBindingSpec{skills:readonly CapabilityBinding[];mcp:readonly CapabilityBinding[]}
export interface WorkerCapabilitySet{bindings:WorkerBindingSpec;available:readonly string[];unavailable:readonly {kind:'skill'|'mcp';id:string;reason:string}[]}
export interface GoalWorkerRegistration{
  id:string;revision:string;configFingerprint?:string;displayName?:string;role?:string;modelPin?:ModelPin;executionImageId?:string;executionKind?:GoalExecutionKind;sandboxProfile?:GoalSandboxProfileRef;sandboxRequirement?:'local_isolated'|'isolated_environment';lifecycle:'permanent'|'temporary';
  runId:string|null;expiresAt:number|null;maxConcurrency:number;readOnly:boolean;resourceLocks?:readonly string[];capabilities:WorkerCapabilitySet;
}
export interface GoalWorkerRegistrationInput extends Omit<GoalWorkerRegistration,'capabilities'>{bindings:WorkerBindingSpec}
export type GoalWorkerState='eligible'|'draining'|'quarantined'|'reclaimed';
export interface CapabilityCatalogSnapshot{skills:readonly SkillCapabilityManifest[];mcp:readonly McpCapabilityManifest[]}
