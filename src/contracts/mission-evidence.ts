import { isTrustedVerificationEvidence, type ExternalActionRecord } from './external-action-types.js';
import type { TaskReceipt, TaskRecord } from './types.js';
import type { MissionNodeRecord } from './mission-types.js';
import { tempWorkerScopeId } from './context-types.js';

export type AttemptAction = Pick<ExternalActionRecord, 'id' | 'taskId' | 'scopeId' | 'platform' | 'account' | 'actionType' | 'contentHash' | 'status' | 'evidenceSource'>;

export function missionTaskMatchesNode(task: TaskRecord | null, node: MissionNodeRecord, attempt=node.attempt): boolean {
  if (!task || task.originKind !== 'mission' || task.parentTaskId || task.capabilityCeiling?.missionId !== node.missionId ||
      task.capabilityCeiling?.missionNodeId !== node.id || task.idempotencyKey !== `mis:${node.missionId}:${node.nodeKey}:a${attempt}`) return false;
  return node.workerType === 'temp' ? task.kind === 'temp-worker' && task.scopeId === tempWorkerScopeId(node.id)
    && task.capabilityCeiling.ephemeralWorker === true : task.kind === 'mission-step' && task.scopeId === `ws:${node.targetSlug}`;
}

export function durableMissionReceipt(task: TaskRecord | null): TaskReceipt | undefined {
  const receipt = task?.receipt;
  return task && receipt && (task.status === 'done' || task.status === 'failed') && receipt.status === task.status
    && receipt.taskId === task.id && (!receipt.scopeId || receipt.scopeId === task.scopeId)
    && typeof receipt.summary === 'string' && typeof receipt.finishedAt === 'string'
    && Number.isFinite(Date.parse(receipt.finishedAt)) ? receipt : undefined;
}

/** Only the durable runtime execution flag and the complete external ledger can prove a failed attempt replayable. */
function isBoundAction(task: TaskRecord | null, action: AttemptAction): boolean {
  return !!task?.scopeId && !!action && action.taskId === task.id && action.scopeId === task.scopeId
    && [action.id,action.platform,action.account,action.actionType,action.contentHash].every(v => typeof v === 'string' && !!v.trim());
}

export function hasReplaySafeActions(task: TaskRecord, actions: readonly AttemptAction[]): boolean {
  return actions.every(a => isBoundAction(task,a) && a.status === 'failed_safe' && isTrustedVerificationEvidence(a));
}

export function canRetryMissionAttempt(task: TaskRecord | null, actions: readonly AttemptAction[], manual = false): boolean {
  if (!task || task.effectStarted !== false || !hasReplaySafeActions(task,actions)) return false;
  if (task.status === 'failed' || manual && task.status === 'done') return Boolean(durableMissionReceipt(task));
  return manual && (task.status === 'cancelled' || (task.status === 'needs_human_check'
    && task.humanCheckReason !== 'receipt_unavailable' && Boolean(task.humanCheckReason)));
}

function requiresReportedOutcome(task: TaskRecord | null): boolean {
  try {
    const payload = JSON.parse(task?.payloadJson ?? '{}');
    return !payload || typeof payload !== 'object' || Array.isArray(payload) || Object.hasOwn(payload,'acceptanceCriteria');
  } catch { return true; }
}

function isValidReportedOutcome(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string,unknown>;
  if (typeof v.summary !== 'string' || !v.summary.trim() || v.summary.length > 600) return false;
  if (v.status === 'blocked') return typeof v.blocker === 'string' && !!v.blocker.trim()
    && Object.keys(v).every(k => ['status','summary','blocker'].includes(k));
  return (v.status === 'completed' || v.status === 'incomplete') && Object.keys(v).every(k => ['status','summary'].includes(k));
}

export function assessMissionAttempt(task: TaskRecord | null, actions: readonly AttemptAction[]): {
  status: 'done' | 'failed' | 'needs_review'; receipt?: TaskReceipt; reason?: string;
} {
  const receipt = durableMissionReceipt(task);
  if (!receipt) return { status: 'needs_review', reason: '没有可验证的已落盘任务回执，禁止推断成功或重跑' };
  if (actions.some(a => !isBoundAction(task,a) || !isTrustedVerificationEvidence(a))) {
    return { status: 'needs_review', receipt, reason: '存在未核实外部动作，请核对实际结果，禁止重复执行' };
  }
  const reported = receipt.reportedOutcome;
  if ((reported !== undefined || receipt.status === 'done' && requiresReportedOutcome(task)) && !isValidReportedOutcome(reported)) {
    return {status:'needs_review',receipt,reason:'缺少有效的执行结果报告，无法确认验收条件已完成'};
  }
  if (reported && reported.status !== 'completed') {
    const reason = reported.status === 'blocked' ? '执行者报告任务受阻' : reported.status === 'incomplete' ? '执行者报告任务尚未完成' : '执行者报告的结果状态无效';
    const detail = reported.status === 'blocked' && typeof reported.blocker === 'string' ? reported.blocker.trim() : typeof reported.summary === 'string' ? reported.summary.trim() : '';
    return { status:'needs_review',receipt,reason:[reason,detail].filter(Boolean).join('：').slice(0,400) };
  }
  if (receipt.platformIssues !== undefined && !Array.isArray(receipt.platformIssues)) return {status:'needs_review',receipt,reason:'平台回执数据无效'};
  const failures = receipt.platformIssues?.filter(p => p?.status !== 'done') ?? [];
  if (receipt.status === 'done' && failures.length === 0 && !actions.some(a => a.status === 'failed_safe')) {
    return { status: 'done', receipt };
  }
  const reason = failures.length ? '存在失败或未完成的平台步骤' : actions.some(a => a.status === 'failed_safe')
    ? '外部动作未成功' : receipt.summary.trim() || '任务执行失败';
  if (!canRetryMissionAttempt(task, actions)) {
    return { status: 'needs_review', receipt, reason: reason + '；执行过副作用或结果不明，禁止自动重跑' };
  }
  return { status: 'failed', receipt, reason };
}
