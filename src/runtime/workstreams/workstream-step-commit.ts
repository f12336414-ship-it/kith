import type { CircuitReason, StepSettlementCommit } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import type { UpdateWorkstreamInput, WorkstreamRecord } from '../../contracts/workstream-types.js';
import type { CarryEventData, EventSettlementPlan } from './event-settlement.js';
import { buildWorkstreamNoticeJob, type WorkstreamNotices } from './workstream-notices.js';
import { parseWorkstreamNextAction } from './workstream-protocol.js';
import { readSupersedesTaskId } from './workstream-human-check.js';
import { isHalfOpenTask, isReconcileTask, pendingScopeActions, planFailureRecovery, planPartialPlatformRecovery, resolveWaitWakeAt, TRANSIENT_FAILURE_RE } from './workstream-recovery.js';
import { buildPendingAction, type WorkstreamTriggerOptions } from './workstream-schedule.js';
import type { WorkstreamRuntimeDeps } from './monitoring-bridge.js';

export interface StepCommitEffect {
  patch?: UpdateWorkstreamInput;
  notice?: { title: string; body: string; urgency: 'normal' | 'urgent' };
  activity?: { text: string; level: 'ok' | 'warn' | 'error' };
  enqueue?: { key: string; options: WorkstreamTriggerOptions; delayMs: number };
  circuit?: CircuitReason;
}

const carryOpts = (base: WorkstreamTriggerOptions, carryData?: CarryEventData, runIndex?: number, supersedesTaskId?: string): WorkstreamTriggerOptions => ({
  ...base,
  ...(carryData ? { data: carryData } : {}),
  ...(runIndex ? { runIndex } : {}),
  ...(supersedesTaskId ? { supersedesTaskId } : {}),
});

export function prepareDoneEffect(
  deps: Pick<WorkstreamRuntimeDeps, 'actionRepo' | 'taskRepo'>,
  ws: WorkstreamRecord,
  burstTurn: number,
  retryCount: number,
  rawOutput: string,
  receipt: TaskReceipt,
  opts: { retryBaseMs: number; defaultWakeFallbackMs: number; carryData?: CarryEventData; runIndex?: number }
): StepCommitEffect {
  const parentId = receipt.taskId;
  const act = parseWorkstreamNextAction(rawOutput);
  if (receipt.platformIssues?.length) {
    const liveTasks = deps.taskRepo?.listActive() ?? ws.recentRuns;
    const partial = act?.action === 'ask_user' ? null
      : planPartialPlatformRecovery(ws, receipt, burstTurn, retryCount, pendingScopeActions(deps.actionRepo, ws.slug, liveTasks, parentId), opts.retryBaseMs);
    if (partial) {
      return {
        activity: { text: partial.logSummary, level: 'warn' },
        enqueue: { key: `retry:${parentId}`, options: carryOpts(partial.options, opts.carryData, opts.runIndex), delayMs: partial.delayMs },
      };
    }
    const reason = receipt.platformIssues.map((i) => `【${i.platform}】${i.detail}`).join('，').slice(0, 320);
    const notice = act?.action !== 'ask_user' ? { title: `${ws.title} 部分平台受阻`, body: reason, urgency: 'urgent' as const } : undefined;
    if (!act || act.action === 'done') return { notice, patch: { waitFor: 'user', waitReason: reason } };
    if (act.action === 'wait' || act.action === 'ask_user') act.reason = `${reason}。${act.reason}`;
    if (notice && act.action === 'wait') return { notice, ...(act.waitFor ? { patch: { waitFor: act.waitFor, waitReason: act.reason } } : {}) };
  }
  if (!act) {
    if (ws.monitor) return { patch: { waitFor: 'monitor', waitReason: '等待内置监听检测到新变化' } };
    if (ws.nextWakeup) return { patch: { waitFor: 'time', waitReason: ws.nextWakeup.note } };
    return {};
  }
  if (act.action === 'continue') {
    if (burstTurn + 1 < ws.maxTurnsPerBurst) {
      const options = carryOpts({ source: 'continue', autonomyLimit: ws.autonomy, summary: act.nextGoal, burstTurn: burstTurn + 1 }, opts.carryData, opts.runIndex);
      return { enqueue: { key: `continue:${parentId}`, options, delayMs: 0 } };
    }
    const reason = `已连续自主推进 ${ws.maxTurnsPerBurst} 步，达到单轮上限，可点击「立即跑一轮」继续`;
    return { circuit: 'burst', patch: { waitFor: 'circuit_open', waitReason: reason }, notice: { title: ws.title, body: reason, urgency: 'normal' } };
  }
  if (act.action === 'wait') {
    const resolved = resolveWaitWakeAt(act, ws, opts.defaultWakeFallbackMs);
    if (!resolved.ok) {
      return {
        patch: { waitFor: 'user', waitReason: act.reason, wakeAt: null },
        notice: { title: ws.title, body: '定时唤醒未登记，缺少有效时间或时区，已切换人工确认。', urgency: 'urgent' },
      };
    }
    return {
      ...(resolved.autoFilled ? { activity: { text: '未提供下次唤醒时间，已自动补登兜底定时', level: 'ok' } } : {}),
      patch: { waitFor: act.waitFor, waitReason: act.reason, wakeAt: resolved.wakeAt },
    };
  }
  if (act.action === 'ask_user') {
    return { patch: { waitFor: 'user', waitReason: act.reason }, notice: { title: `${ws.title} 需要你拍板`, body: act.reason, urgency: 'urgent' } };
  }
  return { patch: { status: 'done', waitFor: '', waitReason: '' }, notice: { title: `${ws.title} 已完成`, body: act.summary, urgency: 'normal' } };
}

export function prepareFailedEffect(
  deps: Pick<WorkstreamRuntimeDeps, 'actionRepo' | 'failoverModel' | 'taskRepo'>,
  ws: WorkstreamRecord,
  task: TaskRecord,
  receipt: TaskReceipt,
  summary: string,
  burstTurn: number,
  retryCount: number,
  opts: { retryBaseMs: number; halfOpenDelayMs: number; carryData?: CarryEventData; runIndex?: number }
): StepCommitEffect {
  const liveTasks = deps.taskRepo?.listActive() ?? ws.recentRuns;
  const pendingActions = pendingScopeActions(deps.actionRepo, ws.slug, liveTasks, task.id);
  const supersedesTaskId = readSupersedesTaskId(task);
  if (isReconcileTask(task)) {
    if (pendingActions.length === 0 && TRANSIENT_FAILURE_RE.test(summary) && retryCount < 2) {
      return {
        activity: { text: `只读核验遇到瞬时故障，保持只读模式重试（第 ${retryCount + 1} 次）`, level: 'warn' },
        enqueue: {
          key: `retry:${task.id}`,
          delayMs: opts.retryBaseMs * (retryCount + 1),
          options: carryOpts({
            source: 'retry',
            autonomyLimit: 'manual',
            recoveryMode: 'reconcile_readonly',
            burstTurn,
            retryCount: retryCount + 1,
            summary: '只读核验上次连接中断，本轮仍严格只读（严禁重复写入或发布），请核对线上状态与本地产物并收口。',
          }, opts.carryData, opts.runIndex, supersedesTaskId),
        },
      };
    }
    const reason = `只读核验失败，已熔断等待人工核对：${summary.slice(0, 100)}`;
    return {
      activity: { text: '只读核验失败，按安全规则熔断等待人工核对（禁止自动升级为可写任务）', level: 'error' },
      circuit: 'effect_started',
      patch: { waitFor: 'circuit_open', waitReason: reason },
      notice: { title: `${ws.title} 只读核验受阻`, body: reason, urgency: 'urgent' },
    };
  }
  const dec = planFailureRecovery({
    ws, task, receipt, summary, burstTurn, retryCount,
    pendingActions,
    retryBaseMs: opts.retryBaseMs, halfOpenDelayMs: opts.halfOpenDelayMs,
    isHalfOpenRun: isHalfOpenTask(task), failoverModel: deps.failoverModel,
  });
  if (dec.action === 'retry') {
    return {
      activity: { text: dec.logSummary, level: 'warn' },
      enqueue: { key: `retry:${task.id}`, options: carryOpts(dec.options, opts.carryData, opts.runIndex, supersedesTaskId), delayMs: dec.delayMs },
    };
  }
  return {
    activity: { text: dec.logSummary, level: 'error' },
    circuit: dec.cause,
    patch: { waitFor: 'circuit_open', waitReason: dec.reason },
    notice: { title: `${ws.title} 执行受阻`, body: dec.reason, urgency: 'urgent' },
    ...(dec.halfOpenDelayMs
      ? {
          enqueue: {
            key: `half_open:${task.id}`,
            options: { source: 'half_open', autonomyLimit: ws.autonomy, halfOpenAttempt: 1, summary: '熔断冷却期结束，自动执行半开探活尝试恢复。' },
            delayMs: dec.halfOpenDelayMs,
          },
        }
      : {}),
  };
}

/** Persist step settlement atomically (Transaction C) and project post-commit Markdown, chat mirror, and delivery kicks. */
export function commitWorkstreamStep(
  deps: Pick<WorkstreamRuntimeDeps, 'schedule' | 'workstreams' | 'proactive' | 'events'>,
  noticesApi: WorkstreamNotices,
  isStopped: boolean,
  taskId: string,
  slug: string,
  plan?: EventSettlementPlan,
  effect?: StepCommitEffect,
): boolean {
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
      ? (effect.patch.wakeAt
          ? { topicKey: 'ws:' + slug, note: effect.patch.waitReason || '定时跟进', wakeAtIso: effect.patch.wakeAt }
          : { topicKey: 'ws:' + slug, clear: true })
      : undefined;
    const committed = deps.schedule.commitStepSettlement({
      taskId, eventOps: plan?.ops, enqueue, openCircuit, controlPatch, wakeUp,
      notices: noticeJobs.length ? noticeJobs : undefined,
    });
    if (committed === false) return false;
    if (effect?.patch) deps.workstreams.projectControlMarkdown?.(slug);
    if (!isStopped) deps.proactive.kickDeliveries?.();
    if (effect?.notice) noticesApi.recordChatMirror(slug, effect.notice.title, effect.notice.body, effect.notice.urgency, `step:${taskId}`, stepNotice?.job.item.id);
    if (plan?.exhaustedNotice) noticesApi.recordChatMirror(plan.exhaustedNotice.slug, plan.exhaustedNotice.title, plan.exhaustedNotice.body, 'urgent', `evt_exhausted:${taskId}`);
    return true;
  }
  if (effect?.notice) noticesApi.send(slug, effect.notice.title, effect.notice.body, effect.notice.urgency, `step:${taskId}`);
  if (plan?.exhaustedNotice) noticesApi.send(plan.exhaustedNotice.slug, plan.exhaustedNotice.title, plan.exhaustedNotice.body, 'urgent', `evt_exhausted:${taskId}`);
  if (effect?.patch) deps.workstreams.updateWorkstream(slug, effect.patch);
  for (const op of plan?.ops ?? []) deps.events?.resolveByIds(op.eventIds, op.status, op.error, op.externalActionId);
  if (enqueue) deps.schedule.enqueueAction(enqueue.action, enqueue.source);
  if (openCircuit) deps.schedule.openCircuit(openCircuit.slug, openCircuit.taskId, openCircuit.reason);
  deps.schedule.markStepApplied(taskId);
  return true;
}
