import type { MemoryConstraintCheckInput, MemoryConstraintCheckResult } from '../../contracts/memory-constraints.js';
import type { ToolExecutionContext } from '../../contracts/runtime-ports.js';
import type { TaskRecord } from '../../contracts/types.js';

// Only persisted host metadata, never arguments or a model's role claim.
export function isPlanWorker(task: Pick<TaskRecord, 'kind' | 'capabilityCeiling' | 'originKind'>): boolean {
  return task.kind === 'workstream-step' || isMissionWorker(task);
}

export function isMissionWorker(task: Pick<TaskRecord, 'kind' | 'capabilityCeiling' | 'originKind'>): boolean {
  return ['mission-step', 'temp-worker'].includes(task.kind) || task.originKind === 'mission'
    || Boolean(task.capabilityCeiling?.missionId || task.capabilityCeiling?.missionNodeId);
}

export function requiresPlanBinding(task: TaskRecord): boolean {
  if (isMissionWorker(task)) return true;
  if (task.kind !== 'workstream-step') return false;
  try { return Object.hasOwn(JSON.parse(task.payloadJson || '{}'), 'executionSlice'); } catch { return true; }
}

const COORDINATOR_ONLY = new Set([
  'kith_workstream_create', 'kith_mission_create', 'kith_mission_cancel', 'kith_promote_temp_role',
  'kith_schedule_wakeup', 'kith_monitor_plan_save', 'kith_subscription_save',
  'kith_mission_status', 'kith_monitor_plan_list', 'kith_subscription_list',
]);
const PLAN_WORKER_DENIED = new Set([
  'kith_dispatch_task', 'kith_cancel_task', 'kith_summon_temp_worker', 'kith_notify_user',
  'kith_memory_correct', 'kith_memory_forget',
]);
export function workerAuthorityDenial(tool: string, input: unknown, planWorker: boolean): string | null {
  if (COORDINATOR_ONLY.has(tool) || (tool === 'kith_memory_save' &&
    (input as { target?: unknown } | undefined)?.target === 'project')) {
    return '工位及全局计划由协调层维护；执行任务仅提交结果和证据';
  }
  if (planWorker && (PLAN_WORKER_DENIED.has(tool) || (tool === 'kith_memory_save' &&
    (input as {target?:unknown}|undefined)?.target === 'core'))) return '计划执行任务禁止自行编排、取消其他任务、直接播报全局进度或改写个人长期记忆';
  return null;
}

export function requiresVerifiedCoordinator(tool: string, input: unknown): boolean {
  return COORDINATOR_ONLY.has(tool) || tool === 'kith_dispatch_task' || tool === 'kith_cancel_task'
    || (tool === 'kith_memory_save' && (input as {target?:unknown}|undefined)?.target === 'project');
}

export function coordinatorOnly(ctx: ToolExecutionContext | undefined, isVerified?: () => boolean): void {
  if (ctx?.lane !== 'chat' || ctx.taskId) throw new Error('仅协调对话可修改全局计划及工位控制');
  if (isVerified?.() !== true) throw new Error('全局操作仅允许已验证的本人协调对话');
}

export function assertLocalWorker(
  ctx: ToolExecutionContext | undefined, lookup: (id: string) => TaskRecord | null,
  targetTaskId?: string, isVerified?: () => boolean,
): void {
  if (!ctx?.taskId && ctx?.lane === 'chat') { coordinatorOnly(ctx,isVerified); return; }
  const task = ctx?.taskId && lookup(ctx.taskId);
  if (!task || ctx?.lane !== 'task') throw new Error('Requires a trusted active worker context');
  if (isPlanWorker(task)) throw new Error('计划执行任务禁止自行编排、取消任务或播报全局进度');
  if (targetTaskId && targetTaskId !== task.id) {
    const target = lookup(targetTaskId);
    if (!target || target.parentTaskId !== task.id || target.scopeId !== task.scopeId || isPlanWorker(target)) {
      throw new Error('执行任务只能取消本作用域内自己派发的普通子任务');
    }
  }
}

export type CoordinatorPolicyCheck = (input: MemoryConstraintCheckInput) => MemoryConstraintCheckResult | null;
export function enforceCoordinatorPolicy(
  check: CoordinatorPolicyCheck | undefined, context: MemoryConstraintCheckInput,
  targetScope: string, resolveWorkId?: (slug: string) => string | undefined,
): void {
  if (!check) throw new Error('本地执行策略服务不可用');
  for (const scopeId of new Set([context.scopeId, targetScope])) {
    const hit = check({ ...context, scopeId, workId: scopeId.startsWith('ws:') ? resolveWorkId?.(scopeId.slice(3)) : undefined });
    if (hit) throw new Error(hit.reason + (hit.decision === 'ask' ? '；请在管理台由本人核对操作' : ''));
  }
}
