import type {GoalSandboxProfileRef} from './goal-sandbox-backend.js';
import type {ModelPin} from './model-types.js';
import type {GoalExecutionKind} from './goal-native-provider.js';
export interface GoalProviderIdentity{pin:ModelPin;executionKind?:GoalExecutionKind;executionImageId?:string;sandboxProfile?:GoalSandboxProfileRef}
export const NATIVE_PROVIDER_BLOCKERS=['inner_namespace_unavailable','inner_daemon_directory_unavailable','inner_sandbox_os_denied','inner_sandbox_binary_missing','inner_permission_configuration_rejected','inner_sandbox_command_failed','inner_allowed_command_unverified','inner_pid_namespace_unverified','inner_credential_canary_readable','inner_deny_proof_unverified','native_startup_unavailable','native_login_unavailable','native_adapter_unavailable'] as const;
export type NativeProviderBlocker=typeof NATIVE_PROVIDER_BLOCKERS[number];
/** Created only by the host ACP initialization boundary, before any model prompt is submitted. */
export class NativeProviderUnavailableError extends Error{
  constructor(readonly reason:NativeProviderBlocker){
    super('Native ACP unavailable: '+reason);
    this.name='NativeProviderUnavailableError';
  }
}
export function nativeProviderBlocker(e:unknown):NativeProviderBlocker|null{
  return e instanceof NativeProviderUnavailableError&&NATIVE_PROVIDER_BLOCKERS.includes(e.reason)?e.reason:null;
}
export class GoalSandboxPreflightUnavailableError extends Error{
  constructor(readonly reason:'sandbox_preflight_unavailable'|'sandbox_minimum_incompatible'|'sandbox_model_bridge_unavailable'='sandbox_preflight_unavailable'){
    super('Sandbox placement unavailable: '+reason);this.name='GoalSandboxPreflightUnavailableError';
  }
}
export type GoalProviderBlocker=NativeProviderBlocker|'sandbox_preflight_unavailable'|'sandbox_minimum_incompatible'|'sandbox_model_bridge_unavailable';
export function goalProviderBlocker(e:unknown):GoalProviderBlocker|null{
  return e instanceof GoalSandboxPreflightUnavailableError?e.reason:nativeProviderBlocker(e);
}
export interface GoalProviderHealth{reason:GoalProviderBlocker;checkedAt:number;retryAt:number;failures:number}
