import { persistWebhookOccurrence, type WebhookOccurrenceResult } from './durable-webhook.js';
import { createHash } from 'node:crypto';
import type { ProactiveSignalInput } from '../../contracts/runtime-types.js';
import type { UpdateWorkstreamInput, WorkstreamRecord } from '../../contracts/workstream-types.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import { createMonitoringBridge, type MonitoringBridge, type WorkstreamRuntimeDeps } from './monitoring-bridge.js';
import { WorkstreamNotices } from './workstream-notices.js';
import { extractCarryEventData, readStepRunIndex, type EventSettlementPlan } from './event-router.js';
import { readStep } from './workstream-protocol.js';
import { executionReportForTask } from './workstream-result.js';
import { isReconcileTask, matchesLoginWait, pendingScopeActions } from './workstream-recovery.js';
import { buildTriggerPayload, taskExecutionSlice } from './workstream-task-contract.js';
import { evaluateWorkstreamExecutionGate, type ReconcileAuthContext } from './workstream-execution-gate.js';
import { assessWorkstreamSafety, parseWorkstreamTaskMeta, planManualHumanCheckTrigger, readSupersedesTaskId, resolveRootHumanCheckTarget } from './workstream-human-check.js';
import { clearCircuitOnWorkstreamRecovery, recoverInterruptedWorkstreams } from './workstream-startup-recovery.js';
import { transitionWorkstreamWait } from './workstream-state-machine.js';
import { restrictAutonomy } from './workstream-context.js';
import { WorkstreamSchedule, type WorkstreamTriggerOptions } from './workstream-schedule.js';
import { canClearEffectCircuit, collectRootActions, confirmWorkstreamVerification, type ConfirmWorkstreamVerificationInput } from './workstream-verification.js';
import { commitWorkstreamStep, decideWorkstreamStepSettlement, evaluateRootVerification, type StepCommitEffect } from './workstream-step-commit.js';
export type { WorkstreamRuntimeDeps };
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export class WorkstreamRuntime {
  private readonly schedule: WorkstreamSchedule;
  private readonly handledLoginIds = new Set<string>();
  private readonly monitorBridge: MonitoringBridge;
  private readonly notices: WorkstreamNotices;
  private readonly retryBaseMs: number;
  private readonly halfOpenDelayMs: number;
  private unsubs: Array<() => void> = [];
  constructor(private readonly deps: WorkstreamRuntimeDeps) {
    this.schedule = new WorkstreamSchedule(
      deps.schedule,
      (slug, opts) => this.triggerStep(slug, opts),
      () => this.monitorBridge.router?.flushAllPending(this.deps.workstreams.automaticTargets().map((w) => w.slug)),
      () => this.isStopped(),
    );
    this.retryBaseMs = deps.retryBaseMs ?? 15_000;
    this.halfOpenDelayMs = deps.halfOpenDelayMs ?? 30 * 60_000;
    this.notices = new WorkstreamNotices(deps);
    this.monitorBridge = createMonitoringBridge({
      workspaceDir: deps.workspaceDir, monitors: deps.monitors, subscriptions: deps.subscriptions, events: deps.events,
      actionRepo: deps.actionRepo, sandbox: deps.sandbox, proactiveRepo: deps.proactiveRepo, email: deps.email,
      readToolScript: deps.readToolScript, isStopped: () => this.isStopped(),
      listPendingActions: () => deps.schedule.pendingActions(),
      listWorkstreams: () => deps.workstreams.automaticTargets(),
      enqueueWork: (s, k, o, d) => this.schedule.enqueue(s, k, o, d),
      triggerStep: (s, o) => this.triggerStep(s, o),
      onDirectNotify: (slug, title, body) => this.notices.send(slug, title, body, 'urgent'),
      onMonitorTick: (slug, info) => deps.activity?.recordMonitorTick(slug, info),
    });
  }

  isStopped(): boolean { return this.deps.schedulerControl?.getControlState().state === 'stopped'; }
  resumeScheduling(): void {
    if (this.isStopped()) return;
    this.schedule.resume(); this.deps.proactive.kickDeliveries?.();
  }
  flushEvents(slug: string): void { if (!this.isStopped()) this.monitorBridge.router?.flushWorkstream(slug); }
  settleCompletedWorkstreamRecovery(receipt: TaskReceipt): boolean {
    const recovered = clearCircuitOnWorkstreamRecovery(receipt, this.deps);
    if (recovered && receipt.scopeId?.startsWith('ws:')) this.monitorBridge.router?.flushWorkstream(receipt.scopeId.slice(3));
    return recovered;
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
        if (ev.status !== 'applied' || this.isStopped()) return;
        for (const ws of this.deps.workstreams.automaticTargets()) {
          if (ws.waitFor === 'capability') this.triggerStep(ws.slug, { source: 'capability', summary: `新能力 ${ev.summary} 已就绪，继续推进。` });
        }
      }),
      this.deps.eventBus.on('task.completed', ({ receipt }) => {
        if (this.deps.taskRepo?.getById?.(receipt.taskId)?.kind === 'workstream-step') return;
        this.settleCompletedWorkstreamRecovery(receipt);
      }),
      this.deps.eventBus.on('task.cancelled', ({ taskId }) => { this.handleTaskCancelled(taskId); }),
    ];
  }

  private handleTaskCancelled(taskId: string): void {
    const task = this.deps.taskRepo?.getById?.(taskId);
    const slug = task ? readStep(task.payloadJson).slug : '';
    this.deps.events?.resolveByTask(taskId, 'needs_check', '任务已取消，已冻结事件等待人工确认或重派', undefined, 'task_cancelled');
    if (slug) this.deps.schedule.markStepApplied(taskId);
  }

  recoverInterruptedOnStartup(): string[] {
    if (this.isStopped()) return [];
    const activeSlugs = this.deps.workstreams.automaticTargets().map((w) => w.slug);
    this.deps.events?.supersedeStaleCountEvents?.();
    this.monitorBridge.reconcileOnStartup(this.deps.taskRepo, []);
    const recovered = this.deps.taskRepo
      ? recoverInterruptedWorkstreams({
          taskRepo: this.deps.taskRepo, taskLifecycle: this.deps.taskLifecycle, workstreams: this.deps.workstreams, schedule: this.deps.schedule,
          actionRepo: this.deps.actionRepo, verifications: this.deps.verifications, schedulerControl: this.deps.schedulerControl,
          messageRepo: this.deps.messageRepo, eventBus: this.deps.eventBus,
          activity: this.deps.activity, triggerStep: (s, o) => this.triggerStep(s, o),
          onCancelledTask: (id) => this.deps.events?.resolveByTask(id, 'queued', '已清理中断任务，释放事件占用'),
        })
      : [];
    this.monitorBridge.router?.flushAllPending(activeSlugs);
    return recovered;
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.schedule.dispose();
    this.notices.retryChatWrites();
  }
  wasLoginHandled(loginRequestId: string): boolean { return this.handledLoginIds.has(loginRequestId); }
  hasLoginWaiter(site: string, scopeId?: string): boolean { return this.deps.workstreams.automaticTargets().some((ws) => matchesLoginWait(ws, site, scopeId)); }

  handleLoginResolved(site: string, scopeId?: string): boolean {
    if (this.isStopped()) return false;
    let triggered = false;
    for (const ws of this.deps.workstreams.automaticTargets()) {
      if (!matchesLoginWait(ws, site, scopeId)) continue;
      const latestTask = this.deps.workstreams.getWorkstream(ws.slug)?.recentRuns.find((r) => r.kind === 'workstream-step');
      const prevAutonomy = latestTask ? readStep(latestTask.payloadJson).autonomy : undefined;
      const runIndex = latestTask ? readStepRunIndex(latestTask.payloadJson) : undefined;
      let carry = latestTask ? extractCarryEventData(latestTask.payloadJson) : undefined;
      if (carry && this.monitorBridge.router && !this.monitorBridge.router.hasQueuedEvents(ws.slug, carry.eventIds)) {
        carry = undefined;
      }
      if (!carry && this.deps.events) {
        const queued = this.deps.events.listPendingBySlug(ws.slug).filter((e) => e.status === 'queued').slice(0, 5);
        if (queued.length > 0) {
          carry = { eventIds: queued.map((e) => e.id), events: queued.map((e) => ({ id: e.id, source: e.source, eventType: e.eventType, platform: e.platform, rawEventId: e.rawEventId, businessKey: e.businessKey, title: e.title, summary: e.summary, payload: JSON.parse(e.payloadJson) })) };
        }
      }
      const circuit = this.deps.schedule.getCircuit(ws.slug);
      const safety = this.deps.taskRepo ? assessWorkstreamSafety(ws.slug, { activeTasks: this.deps.taskRepo.listActive(), actionRepo: this.deps.actionRepo, circuit }) : null;
      const needRO = Boolean(safety?.requiresReadOnly);
      const rootTarget = safety ? resolveRootHumanCheckTarget(safety.loopHumanChecks, safety.allHumanChecks) : undefined;
      const stopGen = this.deps.schedulerControl?.getControlState().stopGeneration ?? 0;
      const res = this.triggerStep(ws.slug, {
        source: 'login', summary: needRO ? `已完成 ${site} 登录，继续执行只读核验（禁止重复写入或发布）。` : `已完成 ${site} 登录，立即继续原工作。`,
        autonomyLimit: needRO ? 'manual' : (prevAutonomy ? restrictAutonomy(prevAutonomy, ws.autonomy) : ws.autonomy),
        ...(needRO ? { recoveryMode: 'reconcile_readonly' as const, ...(rootTarget ? { supersedesTaskId: rootTarget.id } : {}), reconcileAuth: { rootTaskId: rootTarget?.id, initiatedBy: 'login' as const, initiatedControlRevision: ws.controlRevision ?? 1, initiatedWaitFor: ws.waitFor, initiatedStopGeneration: stopGen } } : {}),
        ...(runIndex ? { runIndex } : {}), ...(carry ? { data: carry } : {}),
      });
      if (res.accepted || res.reason === 'already_running') triggered = true;
    }
    return triggered;
  }
  triggerStep(slug: string, opts: WorkstreamTriggerOptions): { accepted: boolean; reason?: string; task?: TaskRecord } {
    if (this.isStopped()) return { accepted: false, reason: 'scheduler_stopped' };
    const ws = this.deps.workstreams.getWorkstream(slug);
    if (!ws) return { accepted: false, reason: 'not_found' };
    const humanInitiated = opts.source === 'user' && opts.actor === 'user';
    const circuit = this.deps.schedule.getCircuit(ws.slug);
    const manualPlan = humanInitiated && this.deps.taskRepo ? planManualHumanCheckTrigger(this.deps.taskRepo, this.deps.actionRepo, ws.slug, opts, circuit) : { hasHumanCheck: false, needsReadOnly: false, opts };
    const effectiveOpts = manualPlan.opts;
    const stopState = this.deps.schedulerControl?.getControlState();
    const gate = evaluateWorkstreamExecutionGate({ stage: 'dispatch', ws: { slug: ws.slug, status: ws.status, autonomy: ws.autonomy, currentWaitFor: ws.waitFor, controlRevision: ws.controlRevision, activeRunCount: ws.activeRunCount }, source: effectiveOpts.source, actor: effectiveOpts.actor, recoveryMode: effectiveOpts.recoveryMode, autonomyLimit: effectiveOpts.autonomyLimit, supersedesTaskId: effectiveOpts.supersedesTaskId, reconcileAuth: effectiveOpts.reconcileAuth, circuit, stopState, activeTasks: this.deps.taskRepo?.listActive(), actionRepo: this.deps.actionRepo });
    if (gate.status !== 'allow') return { accepted: false, reason: gate.reason };
    const evData = (effectiveOpts.data as { eventIds?: unknown } | undefined)?.eventIds;
    if (Array.isArray(evData) && !effectiveOpts.recoveryMode && this.monitorBridge.router && !this.monitorBridge.router.hasQueuedEvents(ws.slug, evData as string[])) return { accepted: false, reason: 'duplicate_event' };
    const reconcileAuth: ReconcileAuthContext | undefined = effectiveOpts.reconcileAuth ?? (gate.reconcileRecovery ? { rootTaskId: effectiveOpts.supersedesTaskId, initiatedBy: humanInitiated ? 'user' : effectiveOpts.source === 'login' ? 'login' : 'system', initiatedControlRevision: ws.controlRevision ?? 1, initiatedWaitFor: ws.waitFor, initiatedStopGeneration: stopState?.stopGeneration ?? 0 } : undefined);
    const dispatchOpts: WorkstreamTriggerOptions = { ...effectiveOpts, ...(gate.reconcileRecovery && !effectiveOpts.recoveryMode ? { recoveryMode: 'reconcile_readonly' as const } : {}), ...(reconcileAuth ? { reconcileAuth } : {}) };
    const parent = dispatchOpts.parentTaskId && this.deps.taskRepo?.getById?.(dispatchOpts.parentTaskId);
    const inherited = parent && parent.scopeId === 'ws:' + ws.slug ? taskExecutionSlice(parent) : undefined;
    if (inherited?.planBodyRevision && inherited.planBodyRevision !== ws.bodyRevision && !gate.readOnly) return { accepted: false, reason: 'superseded_by_user_control' };
    const summary = dispatchOpts.source === 'continue' && !dispatchOpts.recoveryMode ? '继续当前已登记的执行片段。' : dispatchOpts.summary.trim() || ws.nextStep || '核对当前片段。';
    const { task, deduplicated } = this.deps.tasks.dispatchTask({
      kind: 'workstream-step', title: `[${ws.title}] ${summary.slice(0, 48)}`, queueProfile: 'workspace', project: ws.slug,
      sideEffect: gate.readOnly ? false : gate.effectiveAutonomy !== 'manual', skillIds: ws.skills.map((s) => s.id),
      forceRerun: !dispatchOpts.idempotencyKey, idempotencyKey: dispatchOpts.idempotencyKey, payload: buildTriggerPayload(ws, dispatchOpts, gate.effectiveAutonomy, summary, inherited),
    }, dispatchOpts.modelChoice, { origin: humanInitiated ? 'user_workstream' : dispatchOpts.source === 'monitor' ? 'event_router' : dispatchOpts.recoveryMode ? 'recovery' : 'workstream_schedule' });
    if (deduplicated) return { accepted: false, reason: 'duplicate_event', task };
    this.monitorBridge.router?.onTaskDispatched(task);
    const preserveWait = gate.reconcileRecovery || manualPlan.hasHumanCheck || manualPlan.needsReadOnly;
    if (!preserveWait && (ws.waitFor || ws.waitReason)) transitionWorkstreamWait(this.deps.workstreams, ws.slug, { type: 'trigger_started', hasWakeup: Boolean(ws.nextWakeup) });
    if (dispatchOpts.source !== 'retry') this.deps.schedule.cancelActions(ws.slug, 'retry');
    if (dispatchOpts.source !== 'half_open') this.deps.schedule.cancelActions(ws.slug, 'half_open');
    if (circuit && !preserveWait) this.deps.schedule.clearCircuit(ws.slug);
    this.deps.activity?.recordTrigger(ws.slug, dispatchOpts.source, summary, task.id);
    return { accepted: true, task };
  }
  confirmVerification(slug: string, input: ConfirmWorkstreamVerificationInput) {
    const res = confirmWorkstreamVerification(this.deps, slug, input);
    if (res.ok && res.workstreamSettled && !this.isStopped()) {
      this.monitorBridge.router?.flushWorkstream(slug); this.schedule.wake();
      queueMicrotask(() => { if (!this.isStopped()) void this.deps.proactive.checkTransitionWindow?.()?.catch(() => {}); });
    }
    return res;
  }

  ingestEvent(slug: string, input: { eventId?: string; summary: string; payload?: unknown }): WebhookOccurrenceResult {
    if(this.isStopped()) return {accepted:false,reason:'scheduler_stopped'};
    const ws=this.deps.workstreams.getWorkstreamMeta(slug);
    if(!ws) return {accepted:false,reason:'not_found'};
    return persistWebhookOccurrence({...this.deps,router:this.monitorBridge.router},ws,input);
  }
  onWakeup(w: { topicKey: string; note: string; wakeAtIso: string }): boolean | 'defer' {
    if (!w.topicKey.startsWith('ws:')) return false;
    const hit = this.deps.workstreams.getWorkstreamMeta(w.topicKey.slice(3));
    if (!hit || w.topicKey !== 'ws:' + hit.slug || hit.status === 'done' || hit.status === 'archived') return true;
    if (this.isStopped() || hit.status !== 'active' || hit.autonomy === 'manual') return 'defer';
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
    if (this.isStopped()) return Promise.resolve(0);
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
    if (!this.isStopped() && next && next.status === 'active' && next.autonomy !== 'manual') {
      if (prev?.waitFor === 'user' && next.waitFor !== 'user') this.monitorBridge.router?.flushWorkstream(slug);
      if (patch.status === 'active' && prev?.status === 'paused' && !next.waitFor && !next.nextWakeup) {
        if (this.monitorBridge.router?.flushWorkstream(slug)) return next;
        if (this.deps.schedule.pendingActions().some(a => a.slug === next.slug) || this.deps.schedule.getCircuit(next.slug)) return next;
        this.triggerStep(slug, { source: 'continue', actor: 'system', summary: '工作已恢复进行，继续当前下一步。' });
      }
    }
    return next;
  }

  onTaskCompleted(task: TaskRecord, receipt: TaskReceipt, rawOutput?: string): void {
    const { slug, burstTurn, retryCount, autonomy } = readStep(task.payloadJson);
    if (!slug || !this.deps.schedule.canApplyStep(slug, task.id)) return;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = this.deps.workstreams.getWorkstream(slug);
      if (!current) return;
      const plan = this.monitorBridge.router?.planTaskCompletion(task, receipt, rawOutput);
      const carryData = plan?.carryData ?? extractCarryEventData(task.payloadJson, plan?.retryEventIds);
      const runIndex = readStepRunIndex(task.payloadJson);
      if (['done', 'archived'].includes(current.status)) { this.commitStep(task.id, slug, plan); return; }
      const meta = parseWorkstreamTaskMeta(task);
      const activeTasks = this.deps.taskRepo?.listActive() ?? current.recentRuns;
      const circuit = this.deps.schedule.getCircuit(slug);
      const rootId = meta.supersedesTaskId ?? readSupersedesTaskId(task);
      const rootTask = rootId ? (this.deps.taskRepo?.getById?.(rootId) ?? activeTasks.find((t) => t.id === rootId) ?? null) : null;
      const rootActions = collectRootActions(rootTask, this.deps.actionRepo);
      const scopePending = pendingScopeActions(this.deps.actionRepo, slug, activeTasks, task.id);
      const taskVers = rootTask && this.deps.verifications ? this.deps.verifications.listByTask(rootTask.id) : [];
      const verification = evaluateRootVerification({ rootTask, rootActions, scopePendingActions: scopePending, taskVerifications: taskVers, circuit });
      const circuitClearAllowed = canClearEffectCircuit({ circuit, settledTaskId: rootTask?.id, settledCanClose: verification.canSettleRoot, taskRepo: this.deps.taskRepo, actionRepo: this.deps.actionRepo, verifications: this.deps.verifications, scopePendingActions: scopePending });
      const otherHumanCheckCount = activeTasks.filter((t) => t.status === 'needs_human_check' && t.scopeId === `ws:${slug}` && t.id !== rootTask?.id && !parseWorkstreamTaskMeta(t).isReadOnlyReconcile).length;
      const roSettled = isReconcileTask(task) && verification.canSettleRoot && receipt.status === 'done' && current.autonomy !== 'manual';
      const ws = { ...current, autonomy: roSettled ? current.autonomy : restrictAutonomy(autonomy, current.autonomy) };
      if (ws.autonomy === 'manual' && !(isReconcileTask(task) || verification.requiresVerification || (receipt.status === 'failed' && task.effectStarted))) { this.commitStep(task.id, slug, plan); return; }
      if (current.status === 'paused' && (executionReportForTask(task,receipt,rawOutput??''))?.status !== 'incomplete') { this.commitStep(task.id, slug, plan); return; }
      const effect: StepCommitEffect = (receipt.status === 'done' || receipt.status === 'failed')
        ? { ...decideWorkstreamStepSettlement({ ws, task, rootTask, receipt, rawOutput: rawOutput ?? '', burstTurn, retryCount, verification, pendingActions: scopePending, hasRecurringMonitor: this.deps.monitors?.listPlans(slug).some(p => p.status === 'active' || p.status === 'error') || this.deps.subscriptions?.listSubscriptions(slug).some(s=>s.enabled) || (JSON.parse(task.payloadJson).trigger?.source==='webhook'), circuit, circuitClearAllowed, otherHumanCheckCount, retryBaseMs: this.retryBaseMs, halfOpenDelayMs: this.halfOpenDelayMs, carryData, runIndex, reconcileAuth: meta.reconcileAuth, failoverModel: this.deps.failoverModel }), expectedControlRevision: current.controlRevision }
        : {};
      const stalePlan = taskExecutionSlice(task)?.planBodyRevision && taskExecutionSlice(task)?.planBodyRevision !== current.bodyRevision;
      const mustCommitSafety = receipt.status === 'failed' || (verification.requiresVerification && !verification.canSettleRoot) || Boolean(effect.settleHumanCheckTasks) || Boolean(effect.clearCircuitSlug);
      if (stalePlan && !(task.effectStarted || verification.requiresVerification || effect.settleHumanCheckTasks || effect.clearCircuitSlug)) { this.commitStep(task.id, slug, plan); return; }
      const normWait = (s?: string) => (s ?? '').trim().replace(/[\r\n]+/g, ' ');
      if (current.waitFor === 'user' && !mustCommitSafety && (!effect.patch || normWait(current.waitReason) !== normWait(effect.patch.waitReason))) { this.commitStep(task.id, slug, plan); return; }
      const committed = this.commitStep(task.id, ws.slug, plan, effect);
      if (committed === 'conflict') continue;
      if (!committed) return;
      if (effect.activity) this.deps.activity?.recordRecovery(ws.slug, effect.activity.text, effect.activity.level, task.id);
      if (!this.isStopped()) {
        if (effect.enqueue) this.schedule.wake();
        if (plan?.shouldFlush && plan.slug) this.monitorBridge.router?.flushWorkstream(plan.slug);
      }
      return;
    }
  }
  private commitStep(taskId: string, slug: string, plan?: EventSettlementPlan, effect?: StepCommitEffect): boolean | 'conflict' {
    return commitWorkstreamStep(this.deps, this.notices, this.isStopped(), taskId, slug, plan, effect);
  }
  private trackHandledLogin(id: string): void {
    this.handledLoginIds.add(id);
    if (this.handledLoginIds.size > 100) this.handledLoginIds.delete(this.handledLoginIds.values().next().value!);
  }
}
