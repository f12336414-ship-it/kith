import type {ModelPin} from './model-types.js';
import type {GoalExecutionKind} from './goal-native-provider.js';
export interface GoalProviderIdentity{pin:ModelPin;executionKind?:GoalExecutionKind;executionImageId?:string}
export const NATIVE_PROVIDER_BLOCKERS=['inner_namespace_unavailable','inner_daemon_directory_unavailable','inner_sandbox_os_denied','inner_sandbox_binary_missing','inner_permission_configuration_rejected','inner_sandbox_command_failed','inner_allowed_command_unverified','inner_pid_namespace_unverified','inner_credential_canary_readable','inner_deny_proof_unverified','native_startup_unavailable','native_login_unavailable','native_adapter_unavailable'] as const;
export type NativeProviderBlocker=typeof NATIVE_PROVIDER_BLOCKERS[number];
export function nativeProviderBlocker(e:unknown):NativeProviderBlocker|null{
  const m=/^Native ACP unavailable: ([a-z_]+)$/.exec(e instanceof Error?e.message:String(e));
  return m&&NATIVE_PROVIDER_BLOCKERS.includes(m[1] as NativeProviderBlocker)?m[1] as NativeProviderBlocker:null;
}
export interface GoalProviderHealth{reason:NativeProviderBlocker;checkedAt:number;retryAt:number;failures:number}
