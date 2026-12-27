import type { ExternalActionRecord } from '../../contracts/external-action-types.js';
import type { ModelChoice, ModelPin } from '../../contracts/model-types.js';
import type { CircuitReason, StepSettlementCommit } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import type { ReconcileAuthContext, UpdateWorkstreamInput, WorkstreamRecord } from '../../contracts/workstream-types.js';
import type { CarryEventData, EventSettlementPlan } from './event-settlement.js';
import type { WorkstreamRuntimeDeps } from './monitoring-bridge.js';
import { parseWorkstreamTaskMeta } from './workstream-human-check.js';
import { buildWorkstreamNoticeJob, type WorkstreamNotices } from './workstream-notices.js';
import { parseWorkstreamNextAction } from './workstream-protocol.js';
import { isHalfOpenTask, isReconcileTask, planFailureRecovery, planPartialPlatformRecovery, resolveWaitWakeAt, TRANSIENT_FAILURE_RE } from './workstream-recovery.js';
import { buildPendingAction, type WorkstreamTriggerOptions } from './workstream-schedule.js';
import { evaluateRootVerification, type RootVerificationSnapshot } from './workstream-verification.js';
export { evaluateRootVerification };

export interface StepCommitEffect {
  patch?: UpdateWorkstreamInput;
  notice?: { title: string; body: string; urgency: 'normal' | 'urgent' };
  activity?: { text: string; level: 'ok' | 'warn' | 'error' };
  enqueue?: { key: string; options: WorkstreamTriggerOptions; delayMs: number };
  circuit?: CircuitReason;
  clearCircuitSlug?: string;
  settleHumanCheckTasks?: StepSettlementCommit['settleHumanCheckTasks'];
  recordVerifications?: StepSettlementCommit['recordVerifications'];
  expectedControlRevision?: number;
}

const carryOpts = (
  base: WorkstreamTriggerOptions, carryData?: CarryEventData, runIndex?: number,
  supersedesTaskId?: string, parentTaskId?: string, reconcileAuth?: ReconcileAuthContext,
): WorkstreamTriggerOptions => ({
  ...base,
  ...(carryData ? { data: carryData } : {}), ...(runIndex ? { runIndex } : {}),
  ...(supersedesTaskId ? { supersedesTaskId } : {}), ...(parentTaskId ? { parentTaskId } : {}),
  ...(reconcileAuth ? { reconcileAuth } : {}),
});

export function decideWorkstreamStepSettlement(input: {
  ws: WorkstreamRecord; task: TaskRecord; rootTask?: TaskRecord | null;
  receipt: TaskReceipt; rawOutput: string; burstTurn: number; retryCount: number;
  verification: RootVerificationSnapshot; pendingActions: readonly ExternalActionRecord[];
  circuit?: { taskId: string; reason: CircuitReason } | null; otherHumanCheckCount: number;
  retryBaseMs: number; halfOpenDelayMs: number; defaultWakeFallbackMs: number;
  carryData?: CarryEventData; runIndex?: number; reconcileAuth?: ReconcileAuthContext;
  failoverModel?: (pin: ModelPin, reason: string, scopeId?: string) => ModelChoice | null;
}): StepCommitEffect {
  const { ws, task, rootTask, receipt, rawOutput, burstTurn, retryCount, verification, pendingActions, circuit, reconcileAuth } = input;
  const parentId = receipt.taskId;
  const supersedesTaskId = rootTask?.id ?? parseWorkstreamTaskMeta(task).supersedesTaskId;
  const isRO = isReconcileTask(task) || verification.requiresVerification;

  if (receipt.status === 'failed') {
    if (isReconcileTask(task) || (verification.requiresVerification && !verification.canSettleRoot)) {
      if (TRANSIENT_FAILURE_RE.test(receipt.summary) && retryCount < 2) {
        return {
          activity: { text: `只读核验遇到瞬时故障，保持只读模式重试（第 ${retryCount + 1} 次）`, level: 'warn' },
          enqueue: {
            key: `retry:${task.id}`, delayMs: input.retryBaseMs * (retryCount + 1),
            options: carryOpts({
              source: 'retry', autonomyLimit: 'manual', recoveryMode: 'reconcile_readonly',
              burstTurn, retryCount: retryCount + 1,
              summary: '只读核验上次连接中断，本轮仍严格只读（严禁重复写入或发布），请核对线上状态与本地产物并收口。',
            }, input.carryData, input.runIndex, supersedesTaskId, task.id, reconcileAuth),
          },
        };
      }
      const reason = `只读核验失败，已熔断等待人工核对：${receipt.summary.slice(0, 100)}`;
      return {
        activity: { text: '只读核验失败，按安全规则熔断等待人工核对（禁止自动升级为可写任务）', level: 'error' },
        circuit: 'effect_started', patch: { waitFor: 'circuit_open', waitReason: reason },
        notice: { title: `${ws.title} 只读核验受阻`, body: reason, urgency: 'urgent' },
      };
    }
    const dec = planFailureRecovery({
      ws, task, receipt, summary: receipt.summary, burstTurn, retryCount, pendingActions,
      retryBaseMs: input.retryBaseMs, halfOpenDelayMs: input.halfOpenDelayMs,
      isHalfOpenRun: isHalfOpenTask(task), failoverModel: input.failoverModel,
    });
    if (dec.action === 'retry') {
      return {
        activity: { text: dec.logSummary, level: 'warn' },
        enqueue: { key: `retry:${task.id}`, options: carryOpts(dec.options, input.carryData, input.runIndex, supersedesTaskId, task.id, reconcileAuth), delayMs: dec.delayMs },
      };
    }
    return {
      activity: { text: dec.logSummary, level: 'error' }, circuit: dec.cause,
      patch: { waitFor: 'circuit_open', waitReason: dec.reason },
      notice: { title: `${ws.title} 执行受阻`, body: dec.reason, urgency: 'urgent' },
      ...(dec.halfOpenDelayMs ? { enqueue: { key: `half_open:${task.id}`, options: { source: 'half_open', autonomyLimit: ws.autonomy, halfOpenAttempt: 1, summary: '熔断冷却期结束，自动执行半开探活尝试恢复。' }, delayMs: dec.halfOpenDelayMs } } : {}),
    };
  }

  const act = parseWorkstreamNextAction(rawOutput);
  if (isRO && !verification.canSettleRoot) {
    const missing = verification.missingReason || '尚未取得可信核验结论';
    if (act?.action === 'continue') {
      if (burstTurn + 1 < ws.maxTurnsPerBurst) {
        return {
          activity: { text: '核验仍为 pending，下一轮继续严格只读（禁止升级为可写任务）', level: 'warn' },
          enqueue: {
            key: `continue:${parentId}`, delayMs: 0,
            options: carryOpts({ source: 'continue', autonomyLimit: 'manual', recoveryMode: 'reconcile_readonly', burstTurn: burstTurn + 1, summary: `[只读核验续查] ${act.nextGoal}（${missing}；本轮仍严禁写入或发布）` }, input.carryData, input.runIndex, supersedesTaskId, task.id, reconcileAuth),
          },
        };
      }
      const reason = `只读核验已连续推进 ${ws.maxTurnsPerBurst} 步仍未确认，等待人工核对：${missing}`;
      return { circuit: 'effect_started', patch: { waitFor: 'circuit_open', waitReason: reason }, notice: { title: `${ws.title} 需人工核对`, body: reason, urgency: 'urgent' } };
    }
    if (act?.action === 'wait') {
      const resolved = resolveWaitWakeAt(act, ws, input.defaultWakeFallbackMs);
      if (!resolved.ok) return { patch: { waitFor: 'user', waitReason: `${act.reason}（${missing}）`, wakeAt: null }, notice: { title: `${ws.title} 核验待人工确认`, body: `${act.reason}（${missing}）`, urgency: 'urgent' } };
      return { patch: { waitFor: act.waitFor, waitReason: `${act.reason}（${missing}）`, wakeAt: resolved.wakeAt }, activity: { text: `核验仍为 pending，保留原任务待核对并等待 ${act.waitFor}`, level: 'warn' } };
    }
    const reason = act?.action === 'ask_user' ? `${act.reason}（${missing}）` : `只读核验已完成本轮但尚未确认结果：${missing}`;
    return { patch: { waitFor: 'user', waitReason: reason }, notice: { title: `${ws.title} 需人工确认核验结果`, body: reason, urgency: 'urgent' } };
  }

  const canClearCircuit = Boolean(circuit && circuit.taskId !== receipt.taskId && !receipt.platformIssues?.length);
  const settleIds = rootTask && rootTask.status === 'needs_human_check' && !receipt.platformIssues?.length ? [rootTask.id] : [];
  const settleHumanCheckTasks = settleIds.length > 0
    ? { slug: ws.slug, taskIds: settleIds, reason: `核验已完成（${verification.status}），已收口原待核对任务。`, releaseEventTaskIds: verification.status === 'failed_safe' ? settleIds : [] }
    : undefined;
  const clearCircuitSlug = canClearCircuit ? ws.slug : undefined;

  if (receipt.platformIssues?.length) {
    const partial = act?.action === 'ask_user' ? null : planPartialPlatformRecovery(ws, receipt, burstTurn, retryCount, pendingActions, input.retryBaseMs);
    if (partial) return { activity: { text: partial.logSummary, level: 'warn' }, enqueue: { key: `retry:${parentId}`, options: carryOpts(partial.options, input.carryData, input.runIndex, supersedesTaskId, task.id), delayMs: partial.delayMs } };
    const reason = receipt.platformIssues.map((i) => `【${i.platform}】${i.detail}`).join('，').slice(0, 320);
    const notice = act?.action !== 'ask_user' ? { title: `${ws.title} 部分平台受阻`, body: reason, urgency: 'urgent' as const } : undefined;
    if (!act || act.action === 'done') return { notice, patch: { waitFor: 'user', waitReason: reason } };
    if (act.action === 'wait' || act.action === 'ask_user') act.reason = `${reason}。${act.reason}`;
    if (notice && act.action === 'wait') return { notice, ...(act.waitFor ? { patch: { waitFor: act.waitFor, waitReason: act.reason } } : {}) };
  }
  if (!act) {
    const clearWait = (canClearCircuit || settleIds.length > 0) && input.otherHumanCheckCount === 0 && (ws.waitFor === 'circuit_open' || ws.waitFor === 'user');
    const idlePatch: UpdateWorkstreamInput | undefined = ws.monitor
      ? { waitFor: 'monitor', waitReason: '等待内置监听检测到新变化' }
      : ws.nextWakeup ? { waitFor: 'time', waitReason: ws.nextWakeup.note }
      : clearWait ? { waitFor: '', waitReason: '', wakeAt: null } : undefined;
    return { settleHumanCheckTasks, clearCircuitSlug, ...(idlePatch ? { patch: idlePatch } : {}) };
  }
  if (act.action === 'continue') {
    const clearWaitPatch: UpdateWorkstreamInput | undefined = (canClearCircuit || settleIds.length > 0) && input.otherHumanCheckCount === 0 && (ws.waitFor === 'circuit_open' || ws.waitFor === 'user')
      ? { waitFor: '', waitReason: '' } : undefined;
    if (burstTurn + 1 < ws.maxTurnsPerBurst) return { settleHumanCheckTasks, clearCircuitSlug, ...(clearWaitPatch ? { patch: clearWaitPatch } : {}), enqueue: { key: `continue:${parentId}`, delayMs: 0, options: carryOpts({ source: 'continue', autonomyLimit: ws.autonomy, summary: act.nextGoal, burstTurn: burstTurn + 1 }, input.carryData, input.runIndex) } };
    const reason = `已连续自主推进 ${ws.maxTurnsPerBurst} 步，达到单轮上限，可点击「立即跑一轮」继续`;
    return { settleHumanCheckTasks, circuit: 'burst', patch: { waitFor: 'circuit_open', waitReason: reason }, notice: { title: ws.title, body: reason, urgency: 'normal' } };
  }
  if (act.action === 'wait') {
    const resolved = resolveWaitWakeAt(act, ws, input.defaultWakeFallbackMs);
    if (!resolved.ok) return { settleHumanCheckTasks, clearCircuitSlug, patch: { waitFor: 'user', waitReason: act.reason, wakeAt: null }, notice: { title: ws.title, body: '定时唤醒未登记，缺少有效时间或时区，已切换人工确认。', urgency: 'urgent' } };
    return { settleHumanCheckTasks, clearCircuitSlug, ...(resolved.autoFilled ? { activity: { text: '未提供下次唤醒时间，已自动补登兜底定时', level: 'ok' } } : {}), patch: { waitFor: act.waitFor, waitReason: act.reason, wakeAt: resolved.wakeAt } };
  }
  if (act.action === 'ask_user') return { settleHumanCheckTasks, clearCircuitSlug, patch: { waitFor: 'user', waitReason: act.reason }, notice: { title: `${ws.title} 需要你拍板`, body: act.reason, urgency: 'urgent' } };
  return { settleHumanCheckTasks, clearCircuitSlug, patch: { status: 'done', waitFor: '', waitReason: '' }, notice: { title: `${ws.title} 已完成`, body: act.summary, urgency: 'normal' } };
}

/** Persist step settlement atomically (Transaction C) and project post-commit Markdown, chat mirror, and delivery kicks. */
export function commitWorkstreamStep(
  deps: Pick<WorkstreamRuntimeDeps, 'schedule' | 'workstreams' | 'proactive' | 'events'>,
  noticesApi: WorkstreamNotices, isStopped: boolean, taskId: string, slug: string,
  plan?: EventSettlementPlan, effect?: StepCommitEffect,
): boolean | 'conflict' {
  const enqueue = effect?.enqueue ? { action: buildPendingAction(slug, effect.enqueue.key, effect.enqueue.options, Date.now() + effect.enqueue.delayMs), source: effect.enqueue.options.source } : undefined;
  const openCircuit = effect?.circuit ? { slug, taskId, reason: effect.circuit } : undefined;
  const stepNotice = effect?.notice ? buildWorkstreamNoticeJob(slug, effect.notice.title, effect.notice.body, effect.notice.urgency, `step:${taskId}`) : undefined;
  const exhausted = plan?.exhaustedNotice ? buildWorkstreamNoticeJob(plan.exhaustedNotice.slug, plan.exhaustedNotice.title, plan.exhaustedNotice.body, 'urgent', `evt_exhausted:${taskId}`) : undefined;
  const noticeJobs: NonNullable<StepSettlementCommit['notices']> = [stepNotice, exhausted].filter((n): n is NonNullable<typeof stepNotice> => Boolean(n));
  const controlPatch = effect?.patch ? {
    slug,
    ...(effect.patch.status ? { status: effect.patch.status } : {}),
    ...(effect.patch.autonomy ? { autonomy: effect.patch.autonomy } : {}),
    ...(effect.patch.waitFor !== undefined ? { waitFor: effect.patch.waitFor } : {}),
    ...(effect.patch.waitReason !== undefined ? { waitReason: effect.patch.waitReason } : {}),
  } : undefined;
  if (deps.schedule.commitStepSettlement) {
    const wakeUp: StepSettlementCommit['wakeUp'] = effect?.patch && 'wakeAt' in effect.patch && effect.patch.wakeAt !== undefined
      ? (effect.patch.wakeAt ? { topicKey: 'ws:' + slug, note: effect.patch.waitReason || '定时跟进', wakeAtIso: effect.patch.wakeAt } : { topicKey: 'ws:' + slug, clear: true })
      : undefined;
    const committed = deps.schedule.commitStepSettlement({
      taskId, expectedControlRevision: effect?.expectedControlRevision,
      settleHumanCheckTasks: effect?.settleHumanCheckTasks, recordVerifications: effect?.recordVerifications,
      clearCircuitSlug: effect?.clearCircuitSlug, eventOps: plan?.ops, enqueue, openCircuit, controlPatch, wakeUp,
      notices: noticeJobs.length ? noticeJobs : undefined,
    });
    if (committed === false || committed === 'conflict') return committed;
    if (effect?.patch) deps.workstreams.projectControlMarkdown?.(slug);
    if (!isStopped) deps.proactive.kickDeliveries?.();
    if (effect?.notice) noticesApi.recordChatMirror(slug, effect.notice.title, effect.notice.body, effect.notice.urgency, `step:${taskId}`, stepNotice?.job.item.id);
    if (plan?.exhaustedNotice) noticesApi.recordChatMirror(plan.exhaustedNotice.slug, plan.exhaustedNotice.title, plan.exhaustedNotice.body, 'urgent', `evt_exhausted:${taskId}`);
    return true;
  }
  if (effect?.notice) noticesApi.send(slug, effect.notice.title, effect.notice.body, effect.notice.urgency, `step:${taskId}`);
  if (plan?.exhaustedNotice) noticesApi.send(plan.exhaustedNotice.slug, plan.exhaustedNotice.title, plan.exhaustedNotice.body, 'urgent', `evt_exhausted:${taskId}`);
  if (effect?.patch) deps.workstreams.updateWorkstream(slug, effect.patch);
  if (effect?.clearCircuitSlug) deps.schedule.clearCircuit(effect.clearCircuitSlug);
  for (const op of plan?.ops ?? []) deps.events?.resolveByIds(op.eventIds, op.status, op.error, op.externalActionId);
  if (enqueue) deps.schedule.enqueueAction(enqueue.action, enqueue.source);
  if (openCircuit) deps.schedule.openCircuit(openCircuit.slug, openCircuit.taskId, openCircuit.reason);
  deps.schedule.markStepApplied(taskId);
  return true;
}
