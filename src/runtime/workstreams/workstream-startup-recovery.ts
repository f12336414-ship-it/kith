import { parseWorkstreamScopeSlug, workstreamScopeId } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { EventInboxRepo, ExternalActionRepo, MessageRepo, SchedulerControlRepo, TaskRepo, TaskVerificationRepo, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import type { WorkstreamRecord } from '../../contracts/workstream-types.js';
import type { TaskLifecycleService } from '../tasks/task-lifecycle-service.js';
import { parseFrontmatter } from '../../domain/memory/frontmatter.js';
import { extractCarryEventData, readStepRunIndex } from './event-settlement.js';
import type { WorkstreamActivityTracker } from './workstream-activity.js';
import { restrictAutonomy } from './workstream-context.js';
import { readStep } from './workstream-protocol.js';
import { pendingScopeActions } from './workstream-recovery.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';
import type { WorkstreamService } from './workstream-service.js';
import {
  assessWorkstreamSafety,
  clearSupersededHumanCheckTasks,
  hasRemainingHumanCheck,
  parseWorkstreamTaskMeta,
  readSupersedesTaskId,
  resolveRootHumanCheckTarget,
} from './workstream-human-check.js';
import { canClearEffectCircuit, collectRootActions, evaluateRootVerification } from './workstream-verification.js';
import { transitionWorkstreamWait } from './workstream-state-machine.js';

function readOriginScopeId(task: TaskRecord): string | undefined {
  try {
    const raw = JSON.parse(task.payloadJson) as { _originScopeId?: unknown };
    return typeof raw._originScopeId === 'string' && raw._originScopeId.trim() ? raw._originScopeId.trim() : undefined;
  } catch {
    return undefined;
  }
}

function notifyCrossScopeSuperseded(
  deps: { messageRepo?: Pick<MessageRepo, 'append' | 'getById'>; eventBus?: Pick<EventBusPort, 'emit'> },
  ws: Pick<WorkstreamRecord, 'slug' | 'title'>,
  doneTask: Pick<TaskRecord, 'id' | 'title' | 'updatedAt'>,
  cancelledTasks: readonly TaskRecord[],
): void {
  if (!deps.messageRepo || cancelledTasks.length === 0) return;
  const wsScope = workstreamScopeId(ws.slug);
  const doneOrigin = 'id' in doneTask && 'payloadJson' in doneTask ? readOriginScopeId(doneTask as TaskRecord) : undefined;
  const notifiedScopes = new Set<string>();
  for (const oldTask of cancelledTasks) {
    const originScope = readOriginScopeId(oldTask);
    if (!originScope || originScope === wsScope || originScope === doneOrigin || notifiedScopes.has(originScope)) continue;
    notifiedScopes.add(originScope);
    const messageId = `ws-bridge-${doneTask.id}-${originScope}`;
    if (deps.messageRepo.getById?.(messageId)) continue;
    const content = `[工位进展] ${ws.title} 已完成「${doneTask.title}」，已接替此前中断的「${oldTask.title}」（完整报告请前往「工作 → ${ws.title} → 作业聊天」查看）。`;
    const createdAt = doneTask.updatedAt || new Date().toISOString();
    deps.messageRepo.append({ id: messageId, sessionId: 'workstream-bridge', scopeId: originScope, role: 'assistant', content, createdAt }, content);
    deps.eventBus?.emit('chat.done', { sessionId: 'workstream-bridge', scopeId: originScope, taskId: doneTask.id, messageId, content, stopReason: 'end_turn' });
  }
}

export function clearCircuitOnWorkstreamRecovery(
  receipt: TaskReceipt,
  deps: {
    workstreams: WorkstreamService;
    schedule: WorkstreamScheduleRepo;
    actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listByTask'> & Partial<Pick<ExternalActionRepo, 'getById'>>;
    verifications?: TaskVerificationRepo;
    taskRepo?: Pick<TaskRepo, 'listActive'> & Partial<TaskRepo>; taskLifecycle?: TaskLifecycleService;
    events?: Pick<EventInboxRepo, 'resolveByTask'>;
    messageRepo?: Pick<MessageRepo, 'append' | 'getById'>;
    eventBus?: Pick<EventBusPort, 'emit'>;
    activity?: WorkstreamActivityTracker;
  },
): boolean {
  if (receipt.status !== 'done' || receipt.platformIssues?.length || !receipt.scopeId?.startsWith('ws:')) return false;
  const slug = receipt.scopeId.slice(3);
  const circuit = deps.schedule.getCircuit(slug);
  const ws = deps.workstreams.getWorkstream(slug);
  const activeTasks = deps.taskRepo?.listActive() ?? ws?.recentRuns;
  if (!ws || ws.status !== 'active' || pendingScopeActions(deps.actionRepo, slug, activeTasks, receipt.taskId).length > 0) return false;
  const task = deps.taskRepo?.getById?.(receipt.taskId);
  const targetId = task ? readSupersedesTaskId(task) : undefined;
  const targetTask = targetId ? deps.taskRepo?.getById?.(targetId) : undefined;
  const scopePending = pendingScopeActions(deps.actionRepo, slug, activeTasks, receipt.taskId);
  const rootActions = collectRootActions(targetTask, deps.actionRepo);
  const taskVers = targetTask && deps.verifications ? deps.verifications.listByTask(targetTask.id) : [];
  const ver = evaluateRootVerification({ rootTask: targetTask, rootActions, scopePendingActions: scopePending, taskVerifications: taskVers, circuit });
  if (!ver.canSettleRoot) return false;
  const isUserTask = Boolean(task && task.kind !== 'workstream-step' && task.kind !== 'system-sandbox');
  let recovered = false;
  if (circuit || ws.waitFor === 'circuit_open') {
    if (circuit && circuit.taskId === receipt.taskId) return false;
    const allowClear = !circuit || canClearEffectCircuit({
      circuit, settledTaskId: targetId, settledCanClose: ver.canSettleRoot,
      taskRepo: deps.taskRepo, actionRepo: deps.actionRepo, verifications: deps.verifications, scopePendingActions: scopePending,
    });
    if (allowClear) {
      if (circuit) deps.schedule.clearCircuit(slug);
      transitionWorkstreamWait(deps.workstreams, slug, { type: 'circuit_cleared', ws });
      deps.activity?.recordRecovery(slug, '工位修复/核验任务已成功完成，自动解除熔断', 'ok', receipt.taskId);
      recovered = true;
    }
  }
  if (task && deps.taskRepo) {
    const cancelledCount = targetId
      ? clearSupersededHumanCheckTasks(deps.taskRepo, slug, [targetId], '后续接替任务已完成并核验，已收口原中断任务。',
          ver.status === 'failed_safe' ? (id) => deps.events?.resolveByTask(id, 'queued', '核验确认未生效，释放事件占用') : undefined, deps.taskLifecycle)
      : 0;
    if (cancelledCount > 0) {
      if (targetTask) notifyCrossScopeSuperseded(deps, ws, task, [targetTask]);
      recovered = true;
    }
    const latestWs = recovered ? deps.workstreams.getWorkstream(slug) : ws;
    if (!deps.schedule.getCircuit(slug) && (isUserTask || cancelledCount > 0) && latestWs?.waitFor === 'user' && !latestWs.waitReason?.includes('定时未登记') && !hasRemainingHumanCheck(deps.taskRepo, slug)) {
      transitionWorkstreamWait(deps.workstreams, slug, { type: 'user_wait_resolved', ws: latestWs });
      deps.activity?.recordRecovery(slug, '工位后续任务已完成且无待核对任务，自动解除等待确认状态', 'ok', receipt.taskId);
      recovered = true;
    }
  }
  return recovered;
}

function readPrevSummary(task: TaskRecord): string {
  try {
    const parsed = JSON.parse(task.payloadJson) as { trigger?: { summary?: unknown }; candidateArticleUrl?: unknown };
    if (typeof parsed.trigger?.summary === 'string' && parsed.trigger.summary.trim()) {
      return parsed.trigger.summary.trim().slice(0, 140);
    }
    if (typeof parsed.candidateArticleUrl === 'string' && parsed.candidateArticleUrl.trim()) {
      return `${task.title.slice(0, 90)} (${parsed.candidateArticleUrl.trim()})`;
    }
  } catch {}
  return task.title.slice(0, 140);
}

function readCheckpointDetail(task: TaskRecord): string {
  if (!task.checkpointJson) return '';
  try {
    const parsed = JSON.parse(task.checkpointJson) as Record<string, unknown>;
    if (typeof parsed.detail === 'string' && parsed.detail.trim()) return parsed.detail.trim().slice(0, 180);
  } catch {}
  return task.checkpointJson.trim().slice(0, 180);
}

export function recoverInterruptedWorkstreams(deps: {
  taskRepo: Pick<TaskRepo, 'listActive'> & Partial<TaskRepo>; taskLifecycle?: TaskLifecycleService;
  workstreams: WorkstreamService;
  schedule: WorkstreamScheduleRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listByTask'> & Partial<Pick<ExternalActionRepo, 'getById'>>;
  verifications?: TaskVerificationRepo;
  schedulerControl?: SchedulerControlRepo;
  messageRepo?: Pick<MessageRepo, 'append' | 'getById'>;
  eventBus?: Pick<EventBusPort, 'emit'>;
  activity?: WorkstreamActivityTracker;
  onCancelledTask?: (taskId: string) => void;
  triggerStep: (slug: string, opts: WorkstreamTriggerOptions) => { accepted: boolean; task?: TaskRecord };
}): string[] {
  const staleBySlug = new Map<string, TaskRecord[]>();
  const liveSlugs = new Set<string>();
  const activeTasks = deps.taskRepo.listActive();
  for (const task of activeTasks) {
    const slug = readStep(task.payloadJson).slug || parseWorkstreamScopeSlug(task.scopeId);
    if (!slug) continue;
    if (task.status === 'needs_human_check') (staleBySlug.get(slug) ?? staleBySlug.set(slug, []).get(slug)!).push(task);
    else liveSlugs.add(slug);
  }

  const recovered: string[] = [];
  for (const meta of deps.workstreams.automaticTargets()) {
    const circuit = deps.schedule.getCircuit(meta.slug);
    if (meta.waitFor !== 'circuit_open' && !circuit) continue;
    const ws = deps.workstreams.getWorkstream(meta.slug);
    const latest = ws?.recentRuns[0];
    if (!ws || ws.status !== 'active' || ws.activeRunCount || latest?.status !== 'done') continue;
    if (latest.receipt?.platformIssues?.length || (circuit && latest.id === circuit.taskId)) continue;
    const scopePending = pendingScopeActions(deps.actionRepo, ws.slug, activeTasks);
    if (scopePending.length > 0) continue;
    const latestRootId = readSupersedesTaskId(latest);
    const lookupTask = (id: string) => deps.taskRepo.getById?.(id) ?? ws.recentRuns.find((r) => r.id === id) ?? null;
    const latestRoot = latestRootId ? lookupTask(latestRootId) : null;
    const loopVer = evaluateRootVerification({
      rootTask: latestRoot, rootActions: collectRootActions(latestRoot, deps.actionRepo),
      scopePendingActions: scopePending, taskVerifications: latestRootId && deps.verifications ? deps.verifications.listByTask(latestRootId) : [], circuit,
    });
    if (!loopVer.canSettleRoot) continue;
    if (circuit && !canClearEffectCircuit({
      circuit, settledTaskId: latestRootId, settledCanClose: loopVer.canSettleRoot,
      taskRepo: { getById: lookupTask }, actionRepo: deps.actionRepo, verifications: deps.verifications, scopePendingActions: scopePending,
    })) continue;
    if (circuit) deps.schedule.clearCircuit(ws.slug);
    transitionWorkstreamWait(deps.workstreams, ws.slug, { type: 'circuit_cleared', ws });
    deps.activity?.recordRecovery(ws.slug, '启动核对发现工位最新任务已成功完成，自动解除历史熔断', 'ok', latest.id);
    recovered.push(ws.slug);
  }
  for (const meta of deps.workstreams.automaticTargets()) {
    if (liveSlugs.has(meta.slug)) continue;
    const ws = deps.workstreams.getWorkstream(meta.slug);
    if (!ws || ws.status !== 'active' || pendingScopeActions(deps.actionRepo, ws.slug, activeTasks).length > 0) continue;
    let staleList = staleBySlug.get(meta.slug) ?? [];
    let settledAny = false;
    for (const run of ws.recentRuns) {
      if (run.status !== 'done' || run.receipt?.platformIssues?.length) continue;
      const targetId = readSupersedesTaskId(run);
      const targetTask = targetId ? staleList.find((t) => t.id === targetId) : undefined;
      if (!targetId || !targetTask) continue;
      const tVer = evaluateRootVerification({
        rootTask: targetTask,
        rootActions: deps.actionRepo?.listByTask ? deps.actionRepo.listByTask(targetTask.id) : [],
        taskVerifications: deps.verifications ? deps.verifications.listByTask(targetTask.id) : [],
      });
      if (!tVer.canSettleRoot) continue;
      const count = clearSupersededHumanCheckTasks(deps.taskRepo, ws.slug, [targetId], '启动核对发现显式接替任务已完成并核验，已收口原中断任务。', tVer.status === 'failed_safe' ? deps.onCancelledTask : undefined, deps.taskLifecycle);
      if (count > 0) {
        notifyCrossScopeSuperseded(deps, ws, run, [targetTask]);
        staleList = staleList.filter((t) => t.id !== targetId);
        if (staleList.length) staleBySlug.set(meta.slug, staleList); else staleBySlug.delete(meta.slug);
        if (!recovered.includes(ws.slug)) recovered.push(ws.slug);
        settledAny = true;
      }
    }
    const latest = ws.recentRuns[0];
    const freshWs = deps.workstreams.getWorkstream(ws.slug) ?? ws;
    const freshPending = pendingScopeActions(deps.actionRepo, ws.slug, deps.taskRepo.listActive());
    if (!deps.schedule.getCircuit(ws.slug) && freshPending.length === 0 && latest?.status === 'done' && !latest.receipt?.platformIssues?.length && freshWs.waitFor === 'user' && !freshWs.waitReason?.includes('定时未登记') && ((latest.kind !== 'workstream-step' && latest.kind !== 'system-sandbox') || settledAny) && !hasRemainingHumanCheck(deps.taskRepo, ws.slug)) {
      transitionWorkstreamWait(deps.workstreams, ws.slug, { type: 'user_wait_resolved', ws: freshWs });
      deps.activity?.recordRecovery(ws.slug, '启动核对发现工位后续任务已完成且无待核对任务，自动解除历史等待确认状态', 'ok', latest.id);
      if (!recovered.includes(ws.slug)) recovered.push(ws.slug);
    }
  }
  for (const meta of deps.workstreams.automaticTargets()) {
    if (meta.waitFor) continue;
    const ws = deps.workstreams.getWorkstream(meta.slug);
    if (!ws || ws.status !== 'active' || ws.activeRunCount || ws.nextWakeup) continue;
    const rawWake = parseFrontmatter(ws.rawContent).meta.wakeAt;
    const wakeMs = rawWake ? Date.parse(rawWake) : NaN;
    const latest = ws.recentRuns[0];
    if (!Number.isFinite(wakeMs) || latest?.status !== 'done' || latest.receipt?.platformIssues?.length) continue;
    if (wakeMs > Date.parse(latest.updatedAt)) continue;
    transitionWorkstreamWait(deps.workstreams, ws.slug, { type: 'stale_wake_cleaned' });
    deps.activity?.recordRecovery(ws.slug, '已清理过期的历史定时标记', 'ok', latest.id);
    if (!recovered.includes(ws.slug)) recovered.push(ws.slug);
  }
  const freshActiveTasks = deps.taskRepo.listActive();
  for (const meta of deps.workstreams.automaticTargets()) {
    try {
      const circuit = deps.schedule.getCircuit(meta.slug);
      const safety = assessWorkstreamSafety(meta.slug, { activeTasks: freshActiveTasks, actionRepo: deps.actionRepo, circuit });
      const stale = safety.loopHumanChecks;
      if (!stale.length || safety.liveTasks.length > 0 || stale.some((t) => t.humanCheckReason !== 'crash_interrupted')) continue;
      const ws = deps.workstreams.getWorkstream(meta.slug);
      if (!ws || ws.status !== 'active' || ws.autonomy === 'manual') continue;
      const uncertain = safety.unresolvedActions;
      const needReadOnly = safety.requiresReadOnly;
      const readOnlyReconcile = stale.some((t) => parseWorkstreamTaskMeta(t).isReadOnlyReconcile && t.humanCheckReason === 'crash_interrupted') && needReadOnly;
      if (ws.waitFor === 'user' || ((ws.waitFor === 'circuit_open' || circuit) && !readOnlyReconcile)) continue;

      const latest = stale[0];
      const target = resolveRootHumanCheckTarget(stale, safety.allHumanChecks) ?? latest;
      const latestMeta = parseWorkstreamTaskMeta(latest);
      const prevRunIndex = readStepRunIndex(latest.payloadJson);
      const prevCarry = extractCarryEventData(latest.payloadJson);
      const ckpt = readCheckpointDetail(latest);
      const stopGen = deps.schedulerControl?.getControlState().stopGeneration ?? 0;
      const baseOpts: Omit<WorkstreamTriggerOptions, 'summary'> = {
        source: 'continue' as const,
        autonomyLimit: needReadOnly ? 'manual' as const : restrictAutonomy(latestMeta.autonomy, ws.autonomy),
        supersedesTaskId: target.id,
        parentTaskId: latest.id,
        ...(needReadOnly ? {
          reconcileAuth: {
            rootTaskId: target.id,
            initiatedBy: 'startup' as const,
            initiatedControlRevision: ws.controlRevision ?? 1,
            initiatedWaitFor: ws.waitFor,
            initiatedStopGeneration: stopGen,
          },
        } : {}),
        ...(prevRunIndex ? { runIndex: prevRunIndex } : {}), ...(prevCarry ? { data: prevCarry } : {}),
      };
      const refText = `${readPrevSummary(latest)}${ckpt ? `；检查点：${ckpt}` : ''}`;
      const anyEffectStarted = safety.allHumanChecks.some((t) => Boolean(t.effectStarted));
      const opts: WorkstreamTriggerOptions = uncertain.length > 0
        ? { ...baseOpts, recoveryMode: 'reconcile_readonly', summary: `服务重启恢复只读核验：上次任务（${refText}）中断，存在未决台账 ${uncertain.map((a) => `${a.id}(${a.platform}${a.targetHint ? `:${a.targetHint}` : ''})`).join('、')}。请先只读核对线上状态并调用 kith_action_reconcile 收口，再报告核验结果与证据（严禁重复发帖）。` }
        : needReadOnly
          ? { ...baseOpts, recoveryMode: 'reconcile_readonly', summary: `服务重启只读核验：上次任务（${refText}）${anyEffectStarted ? '已产生副作用操作' : '处于只读核验/待核对状态'}（无未决台账）后中断。请先只读核对检查点、本地产物与线上状态确认是否已生效，再报告核验结果与证据（本轮只读，严禁重复写入或发布）。` }
          : { ...baseOpts, recoveryMode: 'transient', summary: `服务重启自动恢复：上次任务（${refText}）中断，当前无未决台账（uncertain=0）。请先核对检查点与近期记录确认是否已生效（避免重复发布），再继续完成已登记的当前片段。` };
      const res = deps.triggerStep(ws.slug, opts);
      if (!res.accepted) continue;
      const msg = uncertain.length > 0
        ? `检测到重启中断且存在 ${uncertain.length} 笔未决台账，已自动发起只读核对恢复`
        : needReadOnly ? '检测到重启中断且存在副作用/只读核验约束（无未决台账），已降级为只读核对恢复' : '检测到重启中断（无未决台账），已自动恢复继续推进';
      deps.activity?.recordRecovery(ws.slug, msg, needReadOnly ? 'warn' : 'ok', res.task?.id);
      recovered.push(ws.slug);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[kith] Startup recovery failed for workstream ${meta.slug}:`, msg);
      deps.activity?.recordRecovery(meta.slug, `启动自动恢复失败：${msg.slice(0, 120)}`, 'warn');
    }
  }
  return recovered;
}
