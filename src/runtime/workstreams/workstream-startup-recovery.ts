import { parseWorkstreamScopeSlug, workstreamScopeId } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type { EventInboxRepo, ExternalActionRepo, MessageRepo, TaskRepo, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import type { WorkstreamRecord } from '../../contracts/workstream-types.js';
import { parseFrontmatter } from '../../domain/memory/frontmatter.js';
import { extractCarryEventData, readStepRunIndex } from './event-settlement.js';
import type { WorkstreamActivityTracker } from './workstream-activity.js';
import { restrictAutonomy } from './workstream-context.js';
import { readStep } from './workstream-protocol.js';
import { pendingScopeActions } from './workstream-recovery.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';
import type { WorkstreamService } from './workstream-service.js';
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
    actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
    taskRepo?: Pick<TaskRepo, 'listActive' | 'updateStatus'> & { getById?: TaskRepo['getById'] };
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
  const isUserTask = Boolean(task && task.kind !== 'workstream-step' && task.kind !== 'system-sandbox');
  let recovered = false;
  if (circuit || ws.waitFor === 'circuit_open') {
    if (circuit && circuit.taskId === receipt.taskId) return false;
    if (circuit) deps.schedule.clearCircuit(slug);
    transitionWorkstreamWait(deps.workstreams, slug, { type: 'circuit_cleared', ws });
    deps.activity?.recordRecovery(slug, '工位修复/核验任务已成功完成，自动解除熔断', 'ok', receipt.taskId);
    recovered = true;
  }
  if (isUserTask && task && deps.taskRepo) {
    const cancelled = clearStaleHumanCheckTasksWithRecords(
      deps.taskRepo, slug, '后续任务已完成，自动清理过期中断任务。',
      (id) => deps.events?.resolveByTask(id, 'queued', '后续任务已完成，释放事件占用'),
      task.createdAt, task.kind,
    );
    notifyCrossScopeSuperseded(deps, ws, task, cancelled);
    const latestWs = recovered ? deps.workstreams.getWorkstream(slug) : ws;
    if (latestWs?.waitFor === 'user' && !latestWs.waitReason?.includes('定时未登记')) {
      transitionWorkstreamWait(deps.workstreams, slug, { type: 'user_wait_resolved', ws: latestWs });
      deps.activity?.recordRecovery(slug, '工位后续任务已完成，自动解除等待确认状态', 'ok', receipt.taskId);
      recovered = true;
    } else if (cancelled.length > 0) {
      recovered = true;
    }
  }
  return recovered;
}

function isReadOnlyReconcileTask(task: TaskRecord): boolean {
  if (task.kind === 'workstream-reconcile') return true;
  try {
    const parsed = JSON.parse(task.payloadJson) as { readOnly?: unknown; trigger?: { recoveryMode?: unknown } };
    return parsed.readOnly === true || parsed.trigger?.recoveryMode === 'reconcile_readonly';
  } catch {
    return false;
  }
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

export const isWorkstreamLoopTask = (t: TaskRecord): boolean => t.kind === 'workstream-step' || t.kind === 'workstream-reconcile';

export function listWorkstreamHumanCheckIds(taskRepo: Pick<TaskRepo, 'listActive'>, slug: string): string[] {
  return taskRepo.listActive()
    .filter((t) => t.status === 'needs_human_check' && isWorkstreamLoopTask(t)
      && (readStep(t.payloadJson).slug || parseWorkstreamScopeSlug(t.scopeId)) === slug)
    .map((t) => t.id);
}

export function clearStaleHumanCheckTasksWithRecords(
  taskRepo: Pick<TaskRepo, 'listActive' | 'updateStatus'>,
  slug: string,
  reason: string,
  onCancelledTask?: (taskId: string) => void,
  beforeIso?: string,
  completedKind?: string,
): TaskRecord[] {
  const cancelled: TaskRecord[] = [];
  const now = new Date().toISOString();
  for (const task of taskRepo.listActive()) {
    if (task.status !== 'needs_human_check' || task.humanCheckReason === 'approval_interrupted') continue;
    if (completedKind && task.kind !== completedKind && task.kind !== 'workstream-step') continue;
    const taskSlug = readStep(task.payloadJson).slug || parseWorkstreamScopeSlug(task.scopeId);
    if (taskSlug !== slug) continue;
    if (beforeIso && task.createdAt >= beforeIso) continue;
    taskRepo.updateStatus(task.id, 'cancelled', JSON.stringify({ taskId: task.id, status: 'cancelled', summary: reason, finishedAt: now }));
    onCancelledTask?.(task.id);
    cancelled.push(task);
  }
  return cancelled;
}

export function clearSupersededHumanCheckTasks(
  taskRepo: Pick<TaskRepo, 'listActive' | 'updateStatus'>,
  slug: string,
  taskIds: readonly string[],
  reason: string,
  onCancelledTask?: (taskId: string) => void,
): number {
  const allow = new Set(taskIds);
  const now = new Date().toISOString();
  let count = 0;
  for (const task of taskRepo.listActive()) {
    if (task.status !== 'needs_human_check' || !allow.has(task.id)) continue;
    const taskSlug = readStep(task.payloadJson).slug || parseWorkstreamScopeSlug(task.scopeId);
    if (taskSlug !== slug) continue;
    taskRepo.updateStatus(task.id, 'cancelled', JSON.stringify({ taskId: task.id, status: 'cancelled', summary: reason, finishedAt: now }));
    onCancelledTask?.(task.id);
    count += 1;
  }
  return count;
}

export function recoverInterruptedWorkstreams(deps: {
  taskRepo: Pick<TaskRepo, 'listActive' | 'updateStatus'>;
  workstreams: WorkstreamService;
  schedule: WorkstreamScheduleRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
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
    if (pendingScopeActions(deps.actionRepo, ws.slug, activeTasks).length > 0) continue;
    if (circuit) deps.schedule.clearCircuit(ws.slug);
    transitionWorkstreamWait(deps.workstreams, ws.slug, { type: 'circuit_cleared', ws });
    deps.activity?.recordRecovery(ws.slug, '启动核对发现工位最新任务已成功完成，自动解除历史熔断', 'ok', latest.id);
    recovered.push(ws.slug);
  }
  for (const meta of deps.workstreams.automaticTargets()) {
    if (liveSlugs.has(meta.slug)) continue;
    const ws = deps.workstreams.getWorkstream(meta.slug);
    const latest = ws?.recentRuns[0];
    if (!ws || ws.status !== 'active' || latest?.status !== 'done') continue;
    if (latest.receipt?.platformIssues?.length || pendingScopeActions(deps.actionRepo, ws.slug, activeTasks).length > 0) continue;
    const staleList = staleBySlug.get(meta.slug) ?? [];
    const canHeal = (t: TaskRecord) => t.humanCheckReason !== 'approval_interrupted' && (t.kind === latest.kind || t.kind === 'workstream-step');
    if (!staleList.some((t) => t.id === latest.parentTaskId) && staleList.some((t) => t.createdAt < latest.createdAt && canHeal(t))) {
      const cancelled = clearStaleHumanCheckTasksWithRecords(deps.taskRepo, ws.slug, '启动核对发现后续任务已完成，自动清理过期中断任务。', deps.onCancelledTask, latest.createdAt, latest.kind);
      notifyCrossScopeSuperseded(deps, ws, latest, cancelled);
      const cancelledIds = new Set(cancelled.map((t) => t.id));
      const remaining = staleList.filter((t) => !cancelledIds.has(t.id));
      if (remaining.length) staleBySlug.set(meta.slug, remaining); else staleBySlug.delete(meta.slug);
      if (cancelled.length > 0 && !recovered.includes(ws.slug)) recovered.push(ws.slug);
    }
    const freshWs = deps.workstreams.getWorkstream(ws.slug) ?? ws;
    if (freshWs.waitFor === 'user' && !freshWs.waitReason?.includes('定时未登记') && latest.kind !== 'workstream-step' && latest.kind !== 'system-sandbox') {
      transitionWorkstreamWait(deps.workstreams, ws.slug, { type: 'user_wait_resolved', ws: freshWs });
      deps.activity?.recordRecovery(ws.slug, '启动核对发现工位后续任务已完成，自动解除历史等待确认状态', 'ok', latest.id);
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
  for (const meta of deps.workstreams.automaticTargets()) {
    try {
      const stale = (staleBySlug.get(meta.slug) ?? []).filter(isWorkstreamLoopTask);
      if (!stale.length || liveSlugs.has(meta.slug) || stale.some((t) => t.humanCheckReason !== 'crash_interrupted')) continue;
      const ws = deps.workstreams.getWorkstream(meta.slug);
      if (!ws || ws.status !== 'active' || ws.autonomy === 'manual') continue;
      const uncertain = pendingScopeActions(deps.actionRepo, ws.slug, activeTasks);
      const anyEffectStarted = stale.some((t) => Boolean(t.effectStarted));
      const readOnlyReconcile = stale.every(isReadOnlyReconcileTask) && (uncertain.length > 0 || anyEffectStarted);
      if (ws.waitFor === 'user' || ((ws.waitFor === 'circuit_open' || deps.schedule.getCircuit(ws.slug)) && !readOnlyReconcile)) continue;

      const latest = stale[0];
      const prevRunIndex = readStepRunIndex(latest.payloadJson);
      const prevCarry = extractCarryEventData(latest.payloadJson);
      const ckpt = readCheckpointDetail(latest);
      const baseOpts = {
        source: 'continue' as const, autonomyLimit: restrictAutonomy(readStep(latest.payloadJson).autonomy, ws.autonomy),
        supersedeHumanCheckTaskIds: [latest.id], supersedesTaskId: latest.id,
        ...(prevRunIndex ? { runIndex: prevRunIndex } : {}), ...(prevCarry ? { data: prevCarry } : {}),
      };
      const needReadOnly = uncertain.length > 0 || anyEffectStarted;
      const refText = `${readPrevSummary(latest)}${ckpt ? `；检查点：${ckpt}` : ''}`;
      const opts: WorkstreamTriggerOptions = uncertain.length > 0
        ? { ...baseOpts, recoveryMode: 'reconcile_readonly', summary: `服务重启恢复只读核验：上次任务（${refText}）中断，存在未决台账 ${uncertain.map((a) => `${a.id}(${a.platform}${a.targetHint ? `:${a.targetHint}` : ''})`).join('、')}。请先只读核对线上状态并调用 kith_action_reconcile 收口，再输出下一步计划（严禁重复发帖）。` }
        : anyEffectStarted
          ? { ...baseOpts, recoveryMode: 'reconcile_readonly', summary: `服务重启只读核验：上次任务（${refText}）已执行副作用操作（无未决台账）后中断。请先只读核对检查点、本地产物与线上状态确认是否已生效，再输出下一步计划（本轮只读，严禁重复写入或发布）。` }
          : { ...baseOpts, recoveryMode: 'transient', summary: `服务重启自动恢复：上次任务（${refText}）中断，当前无未决台账（uncertain=0）。请先核对检查点与近期记录确认是否已生效（避免重复发布），再继续完成当前工作流。` };
      const res = deps.triggerStep(ws.slug, opts);
      if (!res.accepted) continue;
      const msg = uncertain.length > 0
        ? `检测到重启中断且存在 ${uncertain.length} 笔未决台账，已自动发起只读核对恢复`
        : anyEffectStarted ? '检测到重启中断且任务已产生副作用（无未决台账），已降级为只读核对恢复' : '检测到重启中断（无未决台账），已自动恢复继续推进';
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
