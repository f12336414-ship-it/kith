import { createHash } from 'node:crypto';
import type { ProactiveSignalInput } from '../contracts/runtime-types.js';
import type { UpdateWorkstreamInput, WorkstreamRecord } from '../contracts/workstream-types.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { createMonitoringBridge, type MonitoringBridge, type WorkstreamRuntimeDeps } from './monitoring-bridge.js';
import { WorkstreamNotices } from './workstream-notices.js';
import { extractCarryEventData, readStepRunIndex, type CarryEventData } from './event-router.js';
import { parseWorkstreamNextAction, readStep } from './workstream-protocol.js';
import { buildTriggerPayload, isHalfOpenTask, isReconcileTask, matchesLoginWait, pendingScopeActions, planFailureRecovery, planPartialPlatformRecovery, resolveWaitWakeAt } from './workstream-recovery.js';
import { clearCircuitOnWorkstreamRecovery, clearStaleHumanCheckTasks, recoverInterruptedWorkstreams } from './workstream-startup-recovery.js';
import { restrictAutonomy } from './workstream-context.js';
import { WorkstreamSchedule, type WorkstreamTriggerOptions } from './workstream-schedule.js';

export type { WorkstreamRuntimeDeps };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export class WorkstreamRuntime {
  private readonly schedule: WorkstreamSchedule;
  private readonly handledLoginIds = new Set<string>();
  private readonly monitorBridge: MonitoringBridge;
  private readonly notices: WorkstreamNotices;
  private readonly retryBaseMs: number;
  private readonly halfOpenDelayMs: number;
  private readonly defaultWakeFallbackMs: number;
  private unsubs: Array<() => void> = [];

  constructor(private readonly deps: WorkstreamRuntimeDeps) {
    this.schedule = new WorkstreamSchedule(deps.schedule, (slug, opts) => this.triggerStep(slug, opts));
    this.retryBaseMs = deps.retryBaseMs ?? 15_000;
    this.halfOpenDelayMs = deps.halfOpenDelayMs ?? 30 * 60_000;
    this.defaultWakeFallbackMs = deps.defaultWakeFallbackMs ?? 4 * 3600_000;
    this.notices = new WorkstreamNotices(deps);
    this.monitorBridge = createMonitoringBridge({
      workspaceDir: deps.workspaceDir, monitors: deps.monitors, subscriptions: deps.subscriptions, events: deps.events,
      actionRepo: deps.actionRepo, sandbox: deps.sandbox, proactiveRepo: deps.proactiveRepo, email: deps.email,
      listWorkstreams: () => deps.workstreams.automaticTargets(),
      listLegacyTargets: () => deps.workstreams.listMonitorTargets(),
      enqueueWork: (s, k, o, d) => this.schedule.enqueue(s, k, o, d),
      triggerStep: (s, o) => this.triggerStep(s, o),
      onDirectNotify: (slug, title, body) => this.notices.send(slug, title, body, 'urgent'),
      onMonitorTick: (slug, info) => deps.activity?.recordMonitorTick(slug, info),
    });
  }

  start(): void {
    if (this.unsubs.length) return;
    this.schedule.start(this.deps.eventBus);
    this.unsubs = [
      this.deps.eventBus.on('login.resolved', (ev) => {
        if (ev.status !== 'completed') return;
        if (this.handleLoginResolved(ev.site, ev.scopeId) && ev.id) this.trackHandledLogin(ev.id);
      }),
      this.deps.eventBus.on('evolution.updated', (ev) => {
        if (ev.status !== 'applied') return;
        for (const ws of this.deps.workstreams.automaticTargets()) {
          if (ws.waitFor === 'capability') {
            this.triggerStep(ws.slug, { source: 'capability', summary: `新能力 ${ev.summary} 已就绪，继续推进。` });
          }
        }
      }),
      this.deps.eventBus.on('task.completed', ({ receipt }) => {
        clearCircuitOnWorkstreamRecovery(receipt, this.deps);
      }),
    ];
  }

  recoverInterruptedOnStartup(): string[] {
    const activeSlugs = this.deps.workstreams.automaticTargets().map((w) => w.slug);
    this.monitorBridge.reconcileOnStartup(this.deps.taskRepo, activeSlugs);
    if (!this.deps.taskRepo) return [];
    return recoverInterruptedWorkstreams({
      taskRepo: this.deps.taskRepo, workstreams: this.deps.workstreams, schedule: this.deps.schedule,
      actionRepo: this.deps.actionRepo, activity: this.deps.activity, triggerStep: (s, o) => this.triggerStep(s, o),
    });
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.schedule.dispose();
    this.notices.retryChatWrites();
  }
  wasLoginHandled(loginRequestId: string): boolean {
    return this.handledLoginIds.has(loginRequestId);
  }
  hasLoginWaiter(site: string, scopeId?: string): boolean {
    return this.deps.workstreams.automaticTargets().some((ws) => matchesLoginWait(ws, site, scopeId));
  }

  handleLoginResolved(site: string, scopeId?: string): boolean {
    let triggered = false;
    for (const ws of this.deps.workstreams.automaticTargets()) {
      if (!matchesLoginWait(ws, site, scopeId)) continue;
      const res = this.triggerStep(ws.slug, { source: 'login', summary: `已完成 ${site} 登录，立即继续原工作。` });
      if (res.accepted || res.reason === 'already_running') triggered = true;
    }
    return triggered;
  }
  triggerStep(slug: string, opts: WorkstreamTriggerOptions): { accepted: boolean; reason?: string; task?: TaskRecord } {
    let ws = this.deps.workstreams.getWorkstream(slug);
    if (!ws) return { accepted: false, reason: 'not_found' };
    if (ws.status === 'done' || ws.status === 'archived') return { accepted: false, reason: 'closed' };
    if (ws.status !== 'active') return { accepted: false, reason: 'not_active' };
    if (opts.source !== 'user' && ws.autonomy === 'manual') return { accepted: false, reason: 'manual_mode' };
    const circuit = this.deps.schedule.getCircuit(ws.slug);
    const webhookRecovery = opts.source === 'webhook' && circuit?.reason === 'transient';
    const halfOpenRecovery = opts.source === 'half_open' && circuit?.reason === 'transient';
    if (opts.source !== 'user' && (ws.waitFor === 'user' || ((circuit || ws.waitFor === 'circuit_open') && !webhookRecovery && !halfOpenRecovery))) return { accepted: false, reason: 'waiting_user' };
    if (opts.source === 'user' && ws.activeRunCount && this.deps.taskRepo
      && clearStaleHumanCheckTasks(this.deps.taskRepo, ws.slug, '用户手动触发重新执行，已清理中断状态。') > 0) ws = this.deps.workstreams.getWorkstream(slug) ?? ws;
    if (ws.activeRunCount) return { accepted: false, reason: 'already_running' };

    const evData = (opts.data as { eventIds?: unknown } | undefined)?.eventIds;
    if (Array.isArray(evData) && this.monitorBridge.router && !this.monitorBridge.router.hasQueuedEvents(ws.slug, evData as string[])) {
      return { accepted: false, reason: 'duplicate_event' };
    }
    const summary = opts.summary.trim() || ws.nextStep || ws.focus || '继续当前下一步并自主推进。';
    const autonomy = restrictAutonomy(opts.autonomyLimit ?? ws.autonomy, ws.autonomy);
    const runIndex = opts.runIndex && opts.runIndex > 0 ? opts.runIndex : this.deps.workstreams.nextRunIndex?.(ws.slug);
    const { task, deduplicated } = this.deps.tasks.dispatchTask({
      kind: 'workstream-step',
      title: `[${ws.title}] ${summary.slice(0, 48)}`,
      queueProfile: 'workspace',
      project: ws.slug,
      sideEffect: opts.recoveryMode === 'reconcile_readonly' ? false : autonomy !== 'manual',
      skillIds: ws.skills.map((s) => s.id),
      forceRerun: !opts.idempotencyKey, idempotencyKey: opts.idempotencyKey,
      payload: buildTriggerPayload(ws, { ...opts, runIndex }, autonomy, summary),
    }, opts.modelChoice);
    if (deduplicated) return { accepted: false, reason: 'duplicate_event', task };
    this.monitorBridge.router?.onTaskDispatched(task);
    if (ws.waitFor || ws.waitReason) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: '', waitReason: '', ...(!ws.nextWakeup ? { wakeAt: null } : {}) });
    if (opts.source !== 'retry') this.deps.schedule.cancelActions(ws.slug, 'retry');
    if (opts.source !== 'half_open') this.deps.schedule.cancelActions(ws.slug, 'half_open');
    if (circuit) this.deps.schedule.clearCircuit(ws.slug);
    this.deps.activity?.recordTrigger(ws.slug, opts.source, summary, task.id);
    return { accepted: true, task };
  }

  ingestEvent(slug: string, input: { eventId?: string; summary: string; payload?: unknown }): { accepted: boolean; deduplicated?: boolean; reason?: string; task?: TaskRecord } {
    const ws = this.deps.workstreams.getWorkstreamMeta(slug);
    if (!ws) return { accepted: false, reason: 'not_found' };
    const evId = input.eventId?.trim();
    const key = evId ? `wsev:${ws.slug}:${sha256(evId)}` : undefined;
    if (key && this.deps.proactiveRepo.getSignalCursor(key)) {
      return { accepted: false, deduplicated: true, reason: 'duplicate_event' };
    }
    const res = this.triggerStep(ws.slug, { source: 'webhook', summary: input.summary.trim() || '收到外部事件', data: input.payload, idempotencyKey: key });
    if (key && (res.accepted || res.reason === 'duplicate_event')) this.deps.proactiveRepo.recordSignalIfNew(key, 'webhook', 'accepted');
    return res.reason === 'duplicate_event' ? { ...res, deduplicated: true } : res;
  }
  onWakeup(w: { topicKey: string; note: string; wakeAtIso: string }): boolean | 'defer' {
    if (!w.topicKey.startsWith('ws:')) return false;
    const hit = this.deps.workstreams.getWorkstreamMeta(w.topicKey.slice(3));
    if (!hit || w.topicKey !== 'ws:' + hit.slug || hit.status === 'done' || hit.status === 'archived') return true;
    if (hit.status !== 'active' || hit.autonomy === 'manual') return 'defer';
    const res = this.triggerStep(hit.slug, { source: 'wakeup', idempotencyKey: `wake:${w.topicKey}:${w.wakeAtIso}`, summary: w.note || '定时跟进节点触发' });
    return res.accepted || res.reason === 'duplicate_event' ? true : 'defer';
  }

  onExternalSignal(sig: ProactiveSignalInput): void {
    const key = 'signal:' + sha256(JSON.stringify([sig.signalKey, sig.cursorValue]));
    const text = `${sig.topicKey} ${sig.title} ${sig.detail}`.toLowerCase();
    for (const ws of this.deps.workstreams.automaticTargets()) {
      const matchesTopic = sig.topicKey === ws.slug || sig.topicKey === `ws:${ws.slug}`;
      const matchesWait = ws.waitFor === 'signal' && ws.keywords.some((k) => text.includes(k));
      if (matchesTopic || matchesWait) {
        this.schedule.enqueue(ws.slug, key, { source: 'signal', autonomyLimit: ws.autonomy, summary: `${sig.title}：${sig.detail}`.slice(0, 180), data: sig });
      }
    }
  }
  tickMonitors(nowMs?: number): Promise<number> {
    this.notices.retryChatWrites();
    return this.monitorBridge.tick(nowMs);
  }
  runMonitorPlanNow(planId: string) {
    if (!this.monitorBridge.coordinator) throw new Error('Structured monitoring not enabled');
    return this.monitorBridge.coordinator.runPlanNow(planId);
  }
  getEventRouter() { return this.monitorBridge.router; }

  updateAndResume(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const prev = this.deps.workstreams.getWorkstream(slug);
    const next = this.deps.workstreams.updateWorkstream(slug, patch);
    if (patch.status === 'active' && next && prev?.status === 'paused' && next.status === 'active' && next.autonomy !== 'manual' && !next.waitFor && !next.nextWakeup) {
      if (this.deps.schedule.pendingActions().some(a => a.slug === next.slug) || this.deps.schedule.getCircuit(next.slug)) return next;
      this.triggerStep(slug, { source: 'user', summary: '工作已恢复进行，继续当前下一步。' });
    }
    return next;
  }

  onTaskCompleted(task: TaskRecord, receipt: TaskReceipt, rawOutput?: string): void {
    const { slug, burstTurn, retryCount, autonomy } = readStep(task.payloadJson);
    if (!slug || !this.deps.schedule.canApplyStep(slug, task.id)) return;
    const current = this.deps.workstreams.getWorkstream(slug);
    if (!current) return;
    const settled = this.monitorBridge.router?.onTaskCompleted(task, receipt, rawOutput);
    const carryData = settled?.carryData ?? extractCarryEventData(task.payloadJson, settled?.retryEventIds);
    const runIndex = readStepRunIndex(task.payloadJson);
    if (['done', 'archived'].includes(current.status)) { this.deps.schedule.markStepApplied(task.id); return; }
    const reconcile = isReconcileTask(task) && current.autonomy !== 'manual';
    const ws = { ...current, autonomy: reconcile ? current.autonomy : restrictAutonomy(autonomy, current.autonomy) };
    if (ws.autonomy === 'manual' && !(receipt.status === 'failed' && task.effectStarted)) { this.deps.schedule.markStepApplied(task.id); return; }
    if (current.status === 'paused' && parseWorkstreamNextAction(rawOutput ?? '')?.action !== 'continue') return;
    if (current.waitFor === 'user') { this.deps.schedule.markStepApplied(task.id); return; }
    if (receipt.status === 'done') this.handleDoneReceipt(ws, burstTurn, retryCount, rawOutput ?? '', receipt, carryData, runIndex);
    else if (receipt.status === 'failed') this.handleFailedReceipt(ws, task, receipt, receipt.summary, burstTurn, retryCount, carryData, runIndex);
    this.deps.schedule.markStepApplied(task.id);
  }

  private enqueueCarry(slug: string, key: string, base: WorkstreamTriggerOptions, dueAt: number, carryData?: CarryEventData, runIndex?: number): void {
    this.schedule.enqueue(slug, key, { ...base, ...(carryData ? { data: carryData } : {}), ...(runIndex ? { runIndex } : {}) }, dueAt);
  }

  private handleDoneReceipt(
    ws: WorkstreamRecord, burstTurn: number, retryCount: number, rawOutput: string, receipt: TaskReceipt, carryData?: CarryEventData, runIndex?: number
  ): void {
    const parentId = receipt.taskId;
    const act = parseWorkstreamNextAction(rawOutput);
    if (receipt.platformIssues?.length) {
      const partial = act?.action === 'ask_user' ? null
        : planPartialPlatformRecovery(ws, receipt, burstTurn, retryCount, pendingScopeActions(this.deps.actionRepo, ws.slug), this.retryBaseMs);
      if (partial) {
        this.deps.activity?.recordRecovery(ws.slug, partial.logSummary, 'warn', parentId);
        this.enqueueCarry(ws.slug, `retry:${parentId}`, partial.options, Date.now() + partial.delayMs, carryData, runIndex);
        return;
      }
      const reason = receipt.platformIssues.map(i => '【' + i.platform + '】' + i.detail).join('，').slice(0, 320);
      if (act?.action !== 'ask_user') this.notices.send(ws.slug, ws.title + ' 部分平台受阻', reason, 'urgent');
      if (!act || act.action === 'done') { this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'user', waitReason: reason }); return; }
      if (act.action === 'wait' || act.action === 'ask_user') act.reason = reason + '。' + act.reason;
    }
    if (!act) {
      if (ws.monitor) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'monitor', waitReason: '等待内置监听检测到新变化' });
      else if (ws.nextWakeup) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'time', waitReason: ws.nextWakeup.note });
      return;
    }
    if (act.action === 'continue') {
      if (burstTurn + 1 < ws.maxTurnsPerBurst) {
        this.enqueueCarry(ws.slug, `continue:${parentId}`, { source: 'continue', autonomyLimit: ws.autonomy, summary: act.nextGoal, burstTurn: burstTurn + 1 }, Date.now(), carryData, runIndex);
      } else {
        const reason = `已连续自主推进 ${ws.maxTurnsPerBurst} 步，达到单轮上限，可点击「立即跑一轮」继续`;
        this.deps.schedule.openCircuit(ws.slug, parentId, 'burst');
        this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'circuit_open', waitReason: reason });
        this.notices.send(ws.slug, ws.title, reason, 'normal');
      }
    } else if (act.action === 'wait') {
      const resolved = resolveWaitWakeAt(act, ws, this.defaultWakeFallbackMs);
      if (!resolved.ok) {
        const reason = '定时唤醒未登记，缺少有效时间或时区，已切换人工确认。';
        this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'time', waitReason: act.reason, wakeAt: null });
        this.notices.send(ws.slug, ws.title, reason, 'urgent');
        return;
      }
      if (resolved.autoFilled) this.deps.activity?.recordRecovery(ws.slug, '未提供下次唤醒时间，已自动补登兜底定时', 'ok', parentId);
      this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: act.waitFor, waitReason: act.reason, wakeAt: resolved.wakeAt });
    } else if (act.action === 'ask_user') {
      this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'user', waitReason: act.reason });
      this.notices.send(ws.slug, `${ws.title} 需要你拍板`, act.reason, 'urgent');
    } else if (act.action === 'done') {
      this.deps.workstreams.updateWorkstream(ws.slug, { status: 'done', waitFor: '', waitReason: '' });
      this.notices.send(ws.slug, `${ws.title} 已完成`, act.summary, 'normal');
    }
  }

  private handleFailedReceipt(
    ws: WorkstreamRecord, task: TaskRecord, receipt: TaskReceipt, summary: string, burstTurn: number, retryCount: number, carryData?: CarryEventData, runIndex?: number
  ): void {
    const dec = planFailureRecovery({
      ws, task, receipt, summary, burstTurn, retryCount,
      pendingActions: pendingScopeActions(this.deps.actionRepo, ws.slug),
      retryBaseMs: this.retryBaseMs, halfOpenDelayMs: this.halfOpenDelayMs,
      isHalfOpenRun: isHalfOpenTask(task), failoverModel: this.deps.failoverModel,
    });
    if (dec.action === 'retry') {
      this.deps.activity?.recordRecovery(ws.slug, dec.logSummary, 'warn', task.id);
      this.enqueueCarry(ws.slug, `retry:${task.id}`, dec.options, Date.now() + dec.delayMs, carryData, runIndex);
      return;
    }
    this.deps.activity?.recordRecovery(ws.slug, dec.logSummary, 'error', task.id);
    this.deps.schedule.openCircuit(ws.slug, task.id, dec.cause);
    this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'circuit_open', waitReason: dec.reason });
    this.notices.send(ws.slug, `${ws.title} 执行受阻`, dec.reason, 'urgent');
    if (dec.halfOpenDelayMs) {
      this.schedule.enqueue(ws.slug, `half_open:${task.id}`, {
        source: 'half_open', autonomyLimit: ws.autonomy, halfOpenAttempt: 1,
        summary: '熔断冷却期结束，自动执行半开探活尝试恢复。',
      }, Date.now() + dec.halfOpenDelayMs);
    }
  }
  private trackHandledLogin(id: string): void {
    this.handledLoginIds.add(id);
    if (this.handledLoginIds.size <= 100) return;
    const first = this.handledLoginIds.values().next().value;
    if (first) this.handledLoginIds.delete(first);
  }
}
