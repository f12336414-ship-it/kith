import {
  isTrustedEvidenceSource,
  isTrustedVerificationEvidence,
  isUnverifiedExternalAction,
  type ExternalActionRecord,
  type TaskVerificationRecord,
} from '../../contracts/external-action-types.js';
import type { ExternalActionRepo, TaskRepo, TaskVerificationRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import { TaskLifecycleService } from '../tasks/task-lifecycle-service.js';
import type { WorkstreamRuntimeDeps } from './monitoring-bridge.js';
import { assessWorkstreamSafety, needsReadOnlyReconcileForTask, parseWorkstreamTaskMeta, resolveRootHumanCheckTarget } from './workstream-human-check.js';
import { collectLiveTaskIds, listScopeUnverifiedActions, partitionPendingActions, transitionWorkstreamWait } from './workstream-state-machine.js';

export type RootVerificationStatus = 'not_required' | 'pending' | 'confirmed' | 'failed_safe' | 'mixed_settled';

export interface RootVerificationSnapshot {
  requiresVerification: boolean;
  status: RootVerificationStatus;
  canSettleRoot: boolean;
  confirmedActionIds: string[];
  failedSafeActionIds: string[];
  pendingActionIds: string[];
  pendingOperationKeys: string[];
  missingReason?: string;
}

const isTrustedTaskVer = (v: TaskVerificationRecord): boolean =>
  (v.status === 'confirmed' || v.status === 'failed_safe') && isTrustedEvidenceSource(v.evidenceSource);

export interface ConfirmWorkstreamVerificationInput {
  taskId?: string;
  operationKey?: string;
  actionId?: string;
  outcome: 'confirmed' | 'failed_safe';
  actor?: string;
  note?: string;
  externalUrl?: string;
  externalId?: string;
}

export function collectRootActions(
  rootTask: TaskRecord | null | undefined,
  actionRepo?: Partial<Pick<ExternalActionRepo, 'listByTask' | 'getById'>>,
): ExternalActionRecord[] {
  if (!rootTask || !actionRepo) return [];
  const byTask = actionRepo.listByTask ? actionRepo.listByTask(rootTask.id) : [];
  if (byTask.length > 0 || !actionRepo.getById) return byTask;
  try {
    const raw = JSON.parse(rootTask.payloadJson) as { actionId?: unknown };
    if (typeof raw.actionId === 'string' && raw.actionId.trim()) {
      const bound = actionRepo.getById(raw.actionId.trim());
      if (bound) return [bound];
    }
  } catch {}
  return [];
}

export function evaluateRootVerification(input: {
  rootTask?: import('../../contracts/types.js').TaskRecord | null;
  rootActions?: readonly ExternalActionRecord[];
  scopePendingActions?: readonly ExternalActionRecord[];
  taskVerifications?: readonly TaskVerificationRecord[];
  circuit?: { taskId?: string; reason?: string } | null;
}): RootVerificationSnapshot {
  const rootTask = input.rootTask ?? null;
  const rootActions = [...(input.rootActions ?? [])];
  const scopePending = [...(input.scopePendingActions ?? [])];
  const verifications = [...(input.taskVerifications ?? [])];
  const requiresVerification = Boolean(rootTask && needsReadOnlyReconcileForTask(rootTask))
    || rootActions.length > 0 || scopePending.length > 0 || input.circuit?.reason === 'effect_started';

  if (!requiresVerification) {
    return { requiresVerification: false, status: 'not_required', canSettleRoot: true, confirmedActionIds: [], failedSafeActionIds: [], pendingActionIds: [], pendingOperationKeys: [] };
  }

  const confirmedActionIds: string[] = [];
  const failedSafeActionIds: string[] = [];
  const pendingActionIds: string[] = [];
  const seenActionIds = new Set<string>();
  for (const a of rootActions) {
    seenActionIds.add(a.id);
    if (isTrustedVerificationEvidence(a)) (a.status === 'confirmed' ? confirmedActionIds : failedSafeActionIds).push(a.id);
    else pendingActionIds.push(a.id);
  }
  for (const a of scopePending) {
    if (!seenActionIds.has(a.id) && isUnverifiedExternalAction(a)) pendingActionIds.push(a.id);
  }
  if (pendingActionIds.length > 0) {
    return {
      requiresVerification: true, status: 'pending', canSettleRoot: false,
      confirmedActionIds, failedSafeActionIds, pendingActionIds, pendingOperationKeys: [],
      missingReason: `存在未核实外部操作：${pendingActionIds.join('、')}（需要 adapter/verified_readonly/user_reconcile 可信证据）`,
    };
  }
  if (rootActions.length > 0) {
    const status: RootVerificationStatus =
      confirmedActionIds.length > 0 && failedSafeActionIds.length > 0 ? 'mixed_settled'
        : confirmedActionIds.length > 0 ? 'confirmed' : 'failed_safe';
    return { requiresVerification: true, status, canSettleRoot: true, confirmedActionIds, failedSafeActionIds, pendingActionIds: [], pendingOperationKeys: [] };
  }

  const pendingVers = verifications.filter((v) => !isTrustedTaskVer(v));
  const settledVers = verifications.filter(isTrustedTaskVer);
  if (pendingVers.length > 0 || settledVers.length === 0) {
    return {
      requiresVerification: true, status: 'pending', canSettleRoot: false,
      confirmedActionIds: [], failedSafeActionIds: [], pendingActionIds: [],
      pendingOperationKeys: pendingVers.map((v) => v.operationKey),
      missingReason: rootTask
        ? `任务 ${rootTask.id} 已产生潜在副作用但缺少可信核验结论（请由适配器只读核验或人工确认已生效/未生效）`
        : '工位处于 effect_started 风险状态，缺少可信核验结论',
    };
  }
  const hasConf = settledVers.some((v) => v.status === 'confirmed');
  const hasFail = settledVers.some((v) => v.status === 'failed_safe');
  const status: RootVerificationStatus = hasConf && hasFail ? 'mixed_settled' : hasConf ? 'confirmed' : 'failed_safe';
  return { requiresVerification: true, status, canSettleRoot: true, confirmedActionIds: [], failedSafeActionIds: [], pendingActionIds: [], pendingOperationKeys: [] };
}

function resolveCircuitRoot(
  circuitTaskId: string,
  taskRepo?: Partial<Pick<TaskRepo, 'getById'>>,
): { rootId: string; rootTask: TaskRecord | null } {
  const visited = new Set<string>();
  let curId = circuitTaskId;
  let curTask = taskRepo?.getById?.(curId) ?? null;
  while (curTask && !visited.has(curId)) {
    visited.add(curId);
    const meta = parseWorkstreamTaskMeta(curTask);
    if (!meta.isReadOnlyReconcile || curTask.effectStarted || !meta.supersedesTaskId) break;
    curId = meta.supersedesTaskId;
    curTask = taskRepo?.getById?.(curId) ?? null;
  }
  return { rootId: curId, rootTask: curTask };
}

export function canClearEffectCircuit(input: {
  circuit: { taskId?: string; reason?: string } | null | undefined;
  settledTaskId?: string;
  settledCanClose: boolean;
  taskRepo?: Partial<Pick<TaskRepo, 'getById'>>;
  actionRepo?: Partial<Pick<ExternalActionRepo, 'listByTask' | 'getById'>>;
  verifications?: Pick<TaskVerificationRepo, 'listByTask'>;
  scopePendingActions: readonly ExternalActionRecord[];
}): boolean {
  const { circuit, settledTaskId, settledCanClose, taskRepo, actionRepo, verifications, scopePendingActions } = input;
  if (!circuit) return false;
  if (circuit.reason !== 'effect_started') return settledCanClose;
  if (!circuit.taskId || circuit.taskId === settledTaskId) return settledCanClose;
  const { rootId, rootTask } = resolveCircuitRoot(circuit.taskId, taskRepo);
  if (rootId === settledTaskId) return settledCanClose;
  if (!rootTask) return false;
  return evaluateRootVerification({
    rootTask,
    rootActions: collectRootActions(rootTask, actionRepo),
    scopePendingActions,
    taskVerifications: verifications?.listByTask(rootId) ?? [],
    circuit,
  }).canSettleRoot;
}

export function confirmWorkstreamVerification(
  deps: Pick<WorkstreamRuntimeDeps, 'workstreams' | 'schedule' | 'taskRepo' | 'taskLifecycle' | 'actionRepo' | 'verifications' | 'events'>,
  slug: string,
  input: ConfirmWorkstreamVerificationInput,
) {
  const ws = deps.workstreams.getWorkstream(slug);
  if (!ws) return { ok: false, reason: 'not_found' as const };
  const scopeId = `ws:${ws.slug}`;
  const activeTasks = deps.taskRepo?.listActive() ?? [];
  const circuit = deps.schedule.getCircuit(ws.slug);
  const safety = deps.taskRepo
    ? assessWorkstreamSafety(ws.slug, { activeTasks, actionRepo: deps.actionRepo, circuit })
    : null;
  const actionRecord = input.actionId ? deps.actionRepo?.getById?.(input.actionId) : null;
  const explicitTaskId = input.taskId?.trim();
  const targetId = explicitTaskId
    || (input.actionId
      ? actionRecord?.taskId
      : (safety ? resolveRootHumanCheckTarget(safety.loopHumanChecks, safety.allHumanChecks)?.id : undefined));
  const targetTask = targetId ? (deps.taskRepo?.getById?.(targetId) ?? activeTasks.find((t) => t.id === targetId) ?? null) : null;
  if (targetTask && targetTask.scopeId && targetTask.scopeId !== scopeId) {
    return { ok: false, reason: 'task_scope_mismatch' as const, settled: false };
  }
  const circuitRootId = circuit?.taskId ? resolveCircuitRoot(circuit.taskId, deps.taskRepo).rootId : undefined;
  const matchesEffectCircuit = circuit?.reason === 'effect_started' && (!circuit.taskId || circuit.taskId === targetId || circuitRootId === targetId);
  if (input.taskId?.trim() && !input.actionId && targetTask?.status !== 'needs_human_check' && !matchesEffectCircuit) {
    return { ok: false, reason: 'task_not_awaiting_human_check' as const, settled: false };
  }
  if (input.actionId) {
    if (!deps.actionRepo?.finish) return { ok: false, reason: 'action_not_reconcilable' as const, settled: false };
    if (actionRecord && actionRecord.scopeId !== scopeId) return { ok: false, reason: 'action_scope_mismatch' as const, settled: false };
    // Mail is reconciled only by the paired-owner management path, not a generic workstream resolution.
    if (actionRecord?.platform === 'email' && actionRecord.actionType === 'send') return { ok: false, reason: 'mail_owner_review_required' as const };
    const reconciled = deps.actionRepo.finish(
      {
        actionId: input.actionId,
        status: input.outcome,
        externalUrl: input.externalUrl?.trim() || undefined,
        externalId: input.externalId?.trim() || undefined,
        note: input.note?.trim() || `人工确认：${input.outcome}`,
      },
      { taskId: actionRecord?.taskId ?? input.taskId?.trim() ?? 'manual_verify', scopeId },
      'uncertain',
      'user_reconcile',
    );
    if (!reconciled) return { ok: false, reason: 'action_not_reconcilable' as const, settled: false };
  } else if (targetId && deps.verifications) {
    deps.verifications.upsert({
      taskId: targetId, operationKey: input.operationKey?.trim() || '__task__', scopeId,
      status: input.outcome, evidenceSource: 'user_reconcile', verifiedBy: input.actor || 'user',
      note: input.note, verifiedAt: new Date().toISOString(),
    });
  }
  const scopePending = partitionPendingActions(
    listScopeUnverifiedActions(deps.actionRepo, scopeId),
    collectLiveTaskIds(activeTasks, scopeId, targetId),
  ).unresolvedActions;
  const ver = evaluateRootVerification({
    rootTask: targetTask,
    rootActions: collectRootActions(targetTask, deps.actionRepo),
    scopePendingActions: scopePending,
    taskVerifications: targetId && deps.verifications ? deps.verifications.listByTask(targetId) : [],
    circuit,
  });
  if (ver.canSettleRoot && targetTask && targetTask.status === 'needs_human_check') {
    const lifecycle = TaskLifecycleService.from(deps.taskLifecycle, deps.taskRepo);
    lifecycle?.settleHumanCheck(targetTask.id, `人工核验确认：${input.outcome}`);
    if (ver.status === 'failed_safe') deps.events?.resolveByTask(targetTask.id, 'queued', '人工确认未生效，释放事件占用');
  }
  if (circuit?.reason === 'effect_started' && canClearEffectCircuit({
    circuit, settledTaskId: targetId, settledCanClose: ver.canSettleRoot,
    taskRepo: deps.taskRepo, actionRepo: deps.actionRepo, verifications: deps.verifications,
    scopePendingActions: scopePending,
  })) {
    deps.schedule.clearCircuit(ws.slug);
  }
  const liveCircuit = deps.schedule.getCircuit(ws.slug);
  const remainingSafety = deps.taskRepo
    ? assessWorkstreamSafety(ws.slug, { activeTasks: deps.taskRepo.listActive(), actionRepo: deps.actionRepo, circuit: liveCircuit })
    : null;
  const remaining = remainingSafety?.allHumanChecks.length ?? 0;
  const remainingPending = remainingSafety?.unresolvedActions.length ?? scopePending.length;
  if (ver.canSettleRoot && remaining === 0 && remainingPending === 0 && !liveCircuit && (ws.waitFor === 'circuit_open' || ws.waitFor === 'user')) {
    transitionWorkstreamWait(deps.workstreams, ws.slug, { type: 'user_wait_resolved', ws });
  }
  return { ok: true, settled: ver.canSettleRoot, verification: ver };
}
