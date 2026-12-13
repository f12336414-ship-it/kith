import { createHash } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { EmailPort } from '../contracts/email-types.js';
import type { MessageRepo, ProactivePort, ProactiveRepo, SandboxPort, TaskDispatchPort, WorkstreamMetaRow, WorkstreamScheduleRepo } from '../contracts/ports.js';
import type { ProactiveSignalInput, UpdateWorkstreamInput, WorkstreamRecord } from '../contracts/runtime-types.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { WorkstreamActivityTracker } from './workstream-activity.js';
import { WorkstreamMonitorRunner } from './workstream-monitor.js';
import { WorkstreamNotices } from './workstream-notices.js';
import { inferWorkstreamMcpTags, parseWorkstreamNextAction } from './workstream-protocol.js';
import type { WorkstreamService } from './workstream-service.js';
import { restrictAutonomy } from './workstream-context.js';
import { WorkstreamSchedule, type WorkstreamTriggerOptions } from './workstream-schedule.js';

export interface WorkstreamRuntimeDeps {
  workspaceDir: string;
  workstreams: WorkstreamService;
  activity?: WorkstreamActivityTracker;
  tasks: TaskDispatchPort;
  proactive: Pick<ProactivePort, 'scheduleWakeup' | 'recordDirectNotice'>;
  proactiveRepo: ProactiveRepo;
  schedule: WorkstreamScheduleRepo;
  sandbox: SandboxPort;
  email?: EmailPort;
  messageRepo: Pick<MessageRepo, 'append' | 'getById'>;
  eventBus: EventBusPort;
  retryBaseMs?: number;
}

const TRANSIENT_RE = /ACP connection closed|ECONNRESET|ETIMEDOUT|socket hang up|terminated/i;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function readStep(payloadJson: string) {
  try {
    const p = JSON.parse(payloadJson) as Record<string, unknown>;
    return {
      autonomy: p.autonomy,
      slug: typeof p.project === 'string' ? p.project.trim() : '',
      burstTurn: typeof p.burstTurn === 'number' ? p.burstTurn : 0,
      retryCount: typeof p.retryCount === 'number' ? p.retryCount : 0,
    };
  } catch {
    return { slug: '', burstTurn: 0, retryCount: 0 };
  }
}

export class WorkstreamRuntime {
  private readonly schedule: WorkstreamSchedule;
  private readonly handledLoginIds = new Set<string>();
  private readonly monitorRunner: WorkstreamMonitorRunner;
  private readonly notices: WorkstreamNotices;
  private readonly retryBaseMs: number;
  private unsubs: Array<() => void> = [];

  constructor(private readonly deps: WorkstreamRuntimeDeps) {
    this.schedule = new WorkstreamSchedule(deps.schedule, (slug, opts) => this.triggerStep(slug, opts));
    this.retryBaseMs = deps.retryBaseMs ?? 15_000;
    this.notices = new WorkstreamNotices(deps);
    this.monitorRunner = new WorkstreamMonitorRunner({
      workspaceDir: deps.workspaceDir,
      sandbox: deps.sandbox,
      proactiveRepo: deps.proactiveRepo,
      email: deps.email,
      listMonitorTargets: () => deps.workstreams.listMonitorTargets(),
      onTrigger: (slug, summary, data) => this.triggerStep(slug, { source: 'monitor', summary, data }).accepted,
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
    ];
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
    return this.deps.workstreams.automaticTargets().some((ws) => this.matchesLoginWait(ws, site, scopeId));
  }

  handleLoginResolved(site: string, scopeId?: string): boolean {
    let triggered = false;
    for (const ws of this.deps.workstreams.automaticTargets()) {
      if (!this.matchesLoginWait(ws, site, scopeId)) continue;
      const res = this.triggerStep(ws.slug, { source: 'login', summary: `已完成 ${site} 登录，立即继续原工作。` });
      if (res.accepted || res.reason === 'already_running') triggered = true;
    }
    return triggered;
  }
  triggerStep(slug: string, opts: WorkstreamTriggerOptions): { accepted: boolean; reason?: string; task?: TaskRecord } {
    const ws = this.deps.workstreams.getWorkstream(slug);
    if (!ws) return { accepted: false, reason: 'not_found' };
    if (ws.status === 'done' || ws.status === 'archived') return { accepted: false, reason: 'closed' };
    if (ws.status !== 'active') return { accepted: false, reason: 'not_active' };
    if (opts.source !== 'user' && ws.autonomy === 'manual') return { accepted: false, reason: 'manual_mode' };
    const circuit = this.deps.schedule.getCircuit(ws.slug);
    const webhookRecovery = opts.source === 'webhook' && circuit?.reason === 'transient';
    if (opts.source !== 'user' && (ws.waitFor === 'user' || ((circuit || ws.waitFor === 'circuit_open') && !webhookRecovery))) {
      return { accepted: false, reason: 'waiting_user' };
    }
    if (ws.activeRunCount) return { accepted: false, reason: 'already_running' };

    const summary = opts.summary.trim() || ws.nextStep || ws.focus || '继续当前下一步并自主推进。';
    const autonomy = restrictAutonomy(opts.autonomyLimit ?? ws.autonomy, ws.autonomy);
    const { task, deduplicated } = this.deps.tasks.dispatchTask({
      kind: 'workstream-step',
      title: `[${ws.title}] ${summary.slice(0, 48)}`,
      queueProfile: 'workspace',
      project: ws.slug,
      sideEffect: autonomy !== 'manual',
      skillIds: ws.skills.map((s) => s.id),
      forceRerun: !opts.idempotencyKey, idempotencyKey: opts.idempotencyKey,
      payload: {
        project: ws.slug, autonomy, sandboxDir: `sandbox/workstreams/${ws.slug}`,
        burstTurn: opts.burstTurn ?? 0, retryCount: opts.retryCount ?? 0, artifactDir: ws.artifactDir,
        mcpTags: inferWorkstreamMcpTags(ws),
        trigger: { source: opts.source, summary, data: opts.data, at: new Date().toISOString() },
        objective: summary,
      },
    });
    if (deduplicated) return { accepted: false, reason: 'duplicate_event', task };
    if (ws.waitFor || ws.waitReason) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: '', waitReason: '' });
    if (opts.source !== 'retry') this.deps.schedule.cancelActions(ws.slug, 'retry');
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
    const all = this.deps.workstreams.automaticTargets();
    const hit =
      all.find((ws) => w.topicKey === `ws:${ws.slug}` || w.topicKey === ws.slug) ??
      all.find((ws) => ws.waitFor === 'time' && ws.keywords.some((k) => `${w.topicKey} ${w.note}`.toLowerCase().includes(k)));
    if (!hit) return false;
    const res = this.triggerStep(hit.slug, { source: 'wakeup', idempotencyKey: `wake:${w.topicKey}:${w.wakeAtIso}`, summary: w.note || '定时跟进节点触发' });
    return res.reason === 'already_running' || res.reason === 'waiting_user' ? 'defer' : res.accepted || res.reason === 'duplicate_event';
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
    return this.monitorRunner.tick(nowMs);
  }

  updateAndResume(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const prev = this.deps.workstreams.getWorkstream(slug);
    const next = this.deps.workstreams.updateWorkstream(slug, patch);
    if (patch.status === 'active' && next && prev?.status === 'paused' && next.status === 'active' && next.autonomy !== 'manual' && !next.waitFor) {
      if (this.deps.schedule.pendingActions().some(a => a.slug === next.slug) || this.deps.schedule.getCircuit(next.slug)) return next;
      this.triggerStep(slug, { source: 'user', summary: '工作已恢复进行，继续当前下一步。' });
    }
    return next;
  }

  onTaskCompleted(task: TaskRecord, receipt: TaskReceipt, rawOutput?: string): void {
    const { slug, burstTurn, retryCount, autonomy } = readStep(task.payloadJson);
    if (!slug || !this.deps.schedule.canApplyStep(slug, task.id)) return;
    const current = this.deps.workstreams.getWorkstream(slug);
    if (!current || ['done', 'archived'].includes(current.status)) return;
    const ws = { ...current, autonomy: restrictAutonomy(autonomy, current.autonomy) };
    if (ws.autonomy === 'manual' && !(receipt.status === 'failed' && task.effectStarted)) return;

    if (current.status === 'paused' && parseWorkstreamNextAction(rawOutput ?? '')?.action !== 'continue') return;
    if (current.waitFor === 'user') return;
    if (receipt.status === 'done') this.handleDoneReceipt(ws, burstTurn, rawOutput ?? '', receipt);
    else if (receipt.status === 'failed') this.handleFailedReceipt(ws, task, receipt.summary, burstTurn, retryCount);
    this.deps.schedule.markStepApplied(task.id);
  }

  private handleDoneReceipt(ws: WorkstreamRecord, burstTurn: number, rawOutput: string, receipt: TaskReceipt): void {
    const parentId = receipt.taskId;
    const act = parseWorkstreamNextAction(rawOutput);
    if (receipt.platformIssues?.length) {
      const reason = receipt.platformIssues.map(i => '【' + i.platform + '】' + i.detail).join('，').slice(0, 320);
      if (act?.action !== 'ask_user') this.notices.send(ws.slug, ws.title + ' 部分平台受阻', reason, 'urgent');
      if (!act || act.action === 'done') {
        this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'user', waitReason: reason });
        return;
      }
      if (act.action === 'wait' || act.action === 'ask_user') act.reason = reason + '。' + act.reason;
    }
    if (!act) {
      if (ws.monitor) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'monitor', waitReason: '等待内置监听检测到新变化' });
      else if (ws.nextWakeup) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'time', waitReason: ws.nextWakeup.note });
      return;
    }
    if (act.action === 'continue') {
      if (burstTurn + 1 < ws.maxTurnsPerBurst) {
        this.schedule.enqueue(ws.slug, `continue:${parentId}`, { source: 'continue', autonomyLimit: ws.autonomy, summary: act.nextGoal, burstTurn: burstTurn + 1 });
      } else {
        const reason = `已连续自主推进 ${ws.maxTurnsPerBurst} 步，达到单轮上限，可点击「立即跑一轮」继续`;
        this.deps.schedule.openCircuit(ws.slug, parentId, 'burst');
        this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'circuit_open', waitReason: reason });
        this.notices.send(ws.slug, ws.title, reason, 'normal');
      }
    } else if (act.action === 'wait') {
      this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: act.waitFor, waitReason: act.reason });
      if (act.wakeAtIso && !Number.isNaN(Date.parse(act.wakeAtIso))) {
        this.deps.proactive.scheduleWakeup({ topicKey: `ws:${ws.slug}`, note: act.reason, wakeAtIso: act.wakeAtIso });
      }
    } else if (act.action === 'ask_user') {
      this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'user', waitReason: act.reason });
      this.notices.send(ws.slug, `${ws.title} 需要你拍板`, act.reason, 'urgent');
    } else if (act.action === 'done') {
      this.deps.workstreams.updateWorkstream(ws.slug, { status: 'done', waitFor: '', waitReason: '' });
      this.notices.send(ws.slug, `${ws.title} 已完成`, act.summary, 'normal');
    }
  }

  private handleFailedReceipt(ws: WorkstreamRecord, task: TaskRecord, summary: string, burstTurn: number, retryCount: number): void {
    const cause = task.effectStarted ? 'effect_started' : TRANSIENT_RE.test(summary) ? 'transient' : 'failed';
    if (cause === 'transient' && retryCount < 2) {
      this.schedule.enqueue(ws.slug, `retry:${task.id}`, {
        source: 'retry', autonomyLimit: ws.autonomy, summary: '上次后台连接断开，核实已有产出和外部状态后继续未完成步骤。',
        burstTurn, retryCount: retryCount + 1,
      }, Date.now() + this.retryBaseMs * (retryCount + 1));
      return;
    }
    this.deps.schedule.openCircuit(ws.slug, task.id, cause);
    const reason = `执行失败已自动熔断：${summary.slice(0, 100)}`;
    this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'circuit_open', waitReason: reason });
    this.notices.send(ws.slug, `${ws.title} 执行受阻`, reason, 'urgent');
  }
  private trackHandledLogin(id: string): void {
    this.handledLoginIds.add(id);
    if (this.handledLoginIds.size > 100) {
      const first = this.handledLoginIds.values().next().value;
      if (first) this.handledLoginIds.delete(first);
    }
  }

  private matchesLoginWait(ws: WorkstreamMetaRow, site: string, scopeId?: string): boolean {
    if (scopeId && scopeId !== `ws:${ws.slug}`) return false;
    if (!ws.waitFor) return false;
    const wf = ws.waitFor.toLowerCase();
    const s = site.toLowerCase();
    if (wf === 'login') return true;
    if (!wf.startsWith('login')) return false;
    const target = wf.replace(/^login:?/, '').trim();
    return Boolean(target && (s.includes(target) || target.includes(s))) || ws.keywords.some((k) => s.includes(k)) || ws.platforms.some((p) => s.includes(p.toLowerCase()));
  }
}
