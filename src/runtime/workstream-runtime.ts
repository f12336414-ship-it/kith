import { createHash, randomUUID } from 'node:crypto';
import type { EventBusPort } from '../contracts/events.js';
import type { EmailPort } from '../contracts/email-types.js';
import type { ArtifactStorePort, MessageRepo, NotifierPort, ProactiveQueryPort, ProactiveRepo, SandboxPort, TaskQueryPort } from '../contracts/ports.js';
import type { ProactiveSignalInput, UpdateWorkstreamInput, WorkstreamRecord } from '../contracts/runtime-types.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { WorkstreamActivityTracker } from './workstream-activity.js';
import { WorkstreamMonitorRunner } from './workstream-monitor.js';
import { inferWorkstreamMcpTags, parseWorkstreamNextAction } from './workstream-protocol.js';
import { WorkstreamService } from './workstream-service.js';

export type WorkstreamTriggerSource = 'continue' | 'wakeup' | 'monitor' | 'webhook' | 'login' | 'capability' | 'signal' | 'user' | 'retry';

export interface WorkstreamTriggerOptions {
  source: WorkstreamTriggerSource;
  summary: string;
  data?: unknown;
  burstTurn?: number;
  retryCount?: number;
  forceManual?: boolean;
  idempotencyKey?: string;
}

export interface WorkstreamRuntimeDeps {
  workspaceDir: string;
  workstreams: WorkstreamService;
  activity?: WorkstreamActivityTracker;
  tasks: TaskQueryPort;
  proactive: ProactiveQueryPort;
  proactiveRepo: ProactiveRepo;
  sandbox: SandboxPort;
  email?: EmailPort;
  messageRepo?: MessageRepo;
  artifacts?: ArtifactStorePort;
  notifier: NotifierPort;
  eventBus: EventBusPort;
  retryBaseMs?: number;
}

const TRANSIENT_RE = /ACP connection closed|ECONNRESET|ETIMEDOUT|socket hang up|terminated/i;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function readPayloadNumbers(payloadJson?: string): { slug: string; burstTurn: number; retryCount: number } {
  try {
    const p = payloadJson ? (JSON.parse(payloadJson) as Record<string, unknown>) : {};
    return {
      slug: typeof p.project === 'string' ? p.project.trim() : '',
      burstTurn: typeof p.burstTurn === 'number' ? p.burstTurn : 0,
      retryCount: typeof p.retryCount === 'number' ? p.retryCount : 0,
    };
  } catch {
    return { slug: '', burstTurn: 0, retryCount: 0 };
  }
}

export class WorkstreamRuntime {
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly handledLoginIds = new Set<string>();
  private readonly monitorRunner: WorkstreamMonitorRunner;
  private readonly retryBaseMs: number;
  private unsubs: Array<() => void> = [];

  constructor(private readonly deps: WorkstreamRuntimeDeps) {
    this.retryBaseMs = deps.retryBaseMs ?? 15_000;
    this.monitorRunner = new WorkstreamMonitorRunner({
      workspaceDir: deps.workspaceDir,
      sandbox: deps.sandbox,
      proactiveRepo: deps.proactiveRepo,
      email: deps.email,
      listMonitorTargets: () => deps.workstreams.listMonitorTargets(),
      onTrigger: (slug, summary, data) => this.triggerStep(slug, { source: 'monitor', summary, data }).accepted,
      onDirectNotify: (slug, title, body) => this.emitNotice(slug, title, body, 'urgent'),
      onMonitorTick: (slug, info) => deps.activity?.recordMonitorTick(slug, info),
    });
  }

  start(ownsDelivery = true): void {
    if (this.unsubs.length) return;
    this.unsubs = [
      ...(ownsDelivery ? [this.deps.eventBus.on('task.completed', ({ receipt, rawOutput }) => this.onTaskCompleted(receipt, rawOutput))] : []),
      this.deps.eventBus.on('login.resolved', (ev) => {
        if (ev.status !== 'completed') return;
        if (this.handleLoginResolved(ev.site, ev.scopeId) && ev.id) this.trackHandledLogin(ev.id);
      }),
      this.deps.eventBus.on('evolution.updated', (ev) => {
        if (ev.status !== 'applied') return;
        for (const ws of this.deps.workstreams.listWorkstreams()) {
          if (ws.status === 'active' && ws.autonomy !== 'manual' && ws.waitFor === 'capability') {
            this.triggerStep(ws.slug, { source: 'capability', summary: `新能力 ${ev.summary} 已就绪，继续推进。` });
          }
        }
      }),
      this.deps.eventBus.on('system.emergency_stop', () => this.clearTimers()),
    ];
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.clearTimers();
  }
  wasLoginHandled(loginRequestId: string): boolean {
    return this.handledLoginIds.has(loginRequestId);
  }
  hasLoginWaiter(site: string, scopeId?: string): boolean {
    return this.deps.workstreams.listWorkstreams().some((ws) => this.matchesLoginWait(ws, site, scopeId));
  }

  handleLoginResolved(site: string, scopeId?: string): boolean {
    let triggered = false;
    for (const ws of this.deps.workstreams.listWorkstreams()) {
      if (!this.matchesLoginWait(ws, site, scopeId)) continue;
      const res = this.triggerStep(ws.slug, { source: 'login', summary: `已完成 ${site} 登录，立即继续原工作。` });
      if (res.accepted || res.reason === 'already_running') triggered = true;
    }
    return triggered;
  }
  triggerStep(slug: string, opts: WorkstreamTriggerOptions): { accepted: boolean; reason?: string; task?: TaskRecord } {
    const ws = this.deps.workstreams.getWorkstream(slug);
    if (!ws) return { accepted: false, reason: 'not_found' };
    if (ws.status !== 'active') return { accepted: false, reason: 'not_active' };
    if (opts.source !== 'user' && !opts.forceManual && ws.autonomy === 'manual') return { accepted: false, reason: 'manual_mode' };
    const webhookRecovery = opts.source === 'webhook' && !ws.recentRuns[0]?.effectStarted;
    if (opts.source !== 'user' && (ws.waitFor === 'user' || (ws.waitFor === 'circuit_open' && !webhookRecovery))) {
      return { accepted: false, reason: 'waiting_user' };
    }
    if (ws.activeRunCount || this.deps.tasks.listActiveTasks().some((r) => r.scopeId === `ws:${ws.slug}`)) return { accepted: false, reason: 'already_running' };

    const oldTimer = this.retryTimers.get(ws.slug);
    if (oldTimer) {
      clearTimeout(oldTimer);
      this.retryTimers.delete(ws.slug);
    }

    const { task, deduplicated } = this.deps.tasks.dispatchTask({
      kind: 'workstream-step',
      title: `[${ws.title}] ${opts.summary.slice(0, 48)}`,
      queueProfile: 'workspace',
      project: ws.slug,
      sideEffect: ws.autonomy !== 'manual',
      skillIds: ws.skills.map((s) => s.id),
      forceRerun: !opts.idempotencyKey, idempotencyKey: opts.idempotencyKey,
      payload: {
        project: ws.slug, autonomy: ws.autonomy, sandboxDir: `sandbox/workstreams/${ws.slug}`,
        burstTurn: opts.burstTurn ?? 0, retryCount: opts.retryCount ?? 0, artifactDir: ws.artifactDir,
        mcpTags: inferWorkstreamMcpTags(ws),
        trigger: { source: opts.source, summary: opts.summary, data: opts.data, at: new Date().toISOString() },
        objective: opts.summary,
      },
    });
    if (deduplicated) return { accepted: false, reason: 'duplicate_event', task };
    if (ws.waitFor || ws.waitReason) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: '', waitReason: '' });
    this.deps.activity?.recordTrigger(ws.slug, opts.source, opts.summary, task.id);
    return { accepted: true, task };
  }

  ingestEvent(slug: string, input: { eventId?: string; summary: string; payload?: unknown }): { accepted: boolean; deduplicated?: boolean; reason?: string; task?: TaskRecord } {
    const ws = this.deps.workstreams.getWorkstream(slug);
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
    const all = this.deps.workstreams.listWorkstreams().filter((ws) => ws.status === 'active' && ws.autonomy !== 'manual');
    const hit =
      all.find((ws) => w.topicKey === `ws:${ws.slug}` || w.topicKey === ws.slug) ??
      all.find((ws) => ws.waitFor === 'time' && ws.keywords.some((k) => `${w.topicKey} ${w.note}`.toLowerCase().includes(k)));
    if (!hit) return false;
    const res = this.triggerStep(hit.slug, { source: 'wakeup', idempotencyKey: `wake:${w.topicKey}:${w.wakeAtIso}`, summary: w.note || '定时跟进节点触发' });
    return res.reason === 'already_running' || res.reason === 'waiting_user' ? 'defer' : res.accepted || res.reason === 'duplicate_event';
  }

  onExternalSignal(sig: ProactiveSignalInput): void {
    const text = `${sig.topicKey} ${sig.title} ${sig.detail}`.toLowerCase();
    for (const ws of this.deps.workstreams.listWorkstreams()) {
      if (ws.status !== 'active' || ws.autonomy === 'manual') continue;
      const matchesTopic = sig.topicKey === ws.slug || sig.topicKey === `ws:${ws.slug}`;
      const matchesWait = ws.waitFor === 'signal' && ws.keywords.some((k) => text.includes(k));
      if (matchesTopic || matchesWait) {
        this.triggerStep(ws.slug, { source: 'signal', summary: `${sig.title}：${sig.detail}`.slice(0, 180), data: sig });
      }
    }
  }
  tickMonitors(nowMs = Date.now()): Promise<number> {
    return this.monitorRunner.tick(nowMs);
  }

  updateAndResume(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const prev = this.deps.workstreams.getWorkstream(slug);
    const next = this.deps.workstreams.updateWorkstream(slug, patch);
    if (next && prev?.status === 'paused' && next.status === 'active' && next.autonomy !== 'manual' && !next.waitFor) {
      this.triggerStep(slug, { source: 'user', summary: '工作已恢复进行，继续当前下一步。', forceManual: true });
    }
    return next;
  }

  onTaskCompleted(receipt: TaskReceipt, rawOutput?: string): void {
    const task = this.deps.tasks.inspectTask(receipt.taskId);
    if (task?.kind !== 'workstream-step') return;
    const { slug, burstTurn, retryCount } = readPayloadNumbers(task?.payloadJson);
    if (!slug) return;
    const ws = this.deps.workstreams.getWorkstream(slug);
    if (!ws || ws.status !== 'active' || ws.autonomy === 'manual') return;

    const fullText = rawOutput ?? (receipt.artifactPath ? (this.deps.artifacts?.readArtifact(receipt.artifactPath) ?? '') : '');
    if (receipt.status === 'done') this.handleDoneReceipt(ws, burstTurn, fullText, receipt.taskId);
    else if (receipt.status === 'failed') this.handleFailedReceipt(ws, receipt.summary, burstTurn, task.effectStarted ? 2 : retryCount);
  }

  private handleDoneReceipt(ws: WorkstreamRecord, burstTurn: number, rawOutput: string, parentId: string): void {
    const act = parseWorkstreamNextAction(rawOutput);
    if (!act) {
      if (ws.monitor) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'monitor', waitReason: '等待内置监听检测到新变化' });
      else if (ws.nextWakeup) this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'time', waitReason: ws.nextWakeup.note });
      return;
    }
    if (act.action === 'continue') {
      if (burstTurn + 1 < ws.maxTurnsPerBurst) {
        this.triggerStep(ws.slug, { source: 'continue', idempotencyKey: `continue:${parentId}`, summary: act.nextGoal, burstTurn: burstTurn + 1 });
      } else {
        const reason = `已连续自主推进 ${ws.maxTurnsPerBurst} 步，达到单轮上限，可点击「立即跑一轮」继续`;
        this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'circuit_open', waitReason: reason });
        this.emitNotice(ws.slug, ws.title, reason, 'normal');
      }
    } else if (act.action === 'wait') {
      this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: act.waitFor, waitReason: act.reason });
      if (act.wakeAtIso && !Number.isNaN(Date.parse(act.wakeAtIso))) {
        this.deps.proactive.scheduleWakeup({ topicKey: `ws:${ws.slug}`, note: act.reason, wakeAtIso: act.wakeAtIso });
      }
    } else if (act.action === 'ask_user') {
      this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'user', waitReason: act.reason });
      this.emitNotice(ws.slug, `${ws.title} 需要你拍板`, act.reason, 'urgent');
    } else if (act.action === 'done') {
      this.deps.workstreams.updateWorkstream(ws.slug, { status: 'done', waitFor: '', waitReason: '' });
      this.emitNotice(ws.slug, `${ws.title} 已完成`, act.summary, 'normal');
    }
  }

  private handleFailedReceipt(ws: WorkstreamRecord, summary: string, burstTurn: number, retryCount: number): void {
    if (TRANSIENT_RE.test(summary) && retryCount < 2) {
      const old = this.retryTimers.get(ws.slug);
      if (old) clearTimeout(old);
      const timer = setTimeout(() => {
        this.retryTimers.delete(ws.slug);
        this.triggerStep(ws.slug, {
          source: 'retry',
          summary: '上次后台连接意外断开，先检查现有产出物与目标站点实时状态避免重复外发，再继续未完成步骤。',
          burstTurn,
          retryCount: retryCount + 1,
        });
      }, this.retryBaseMs * (retryCount + 1));
      timer.unref();
      this.retryTimers.set(ws.slug, timer);
      return;
    }
    const reason = `执行失败已自动熔断：${summary.slice(0, 100)}`;
    this.deps.workstreams.updateWorkstream(ws.slug, { waitFor: 'circuit_open', waitReason: reason });
    this.emitNotice(ws.slug, `${ws.title} 执行受阻`, reason, 'urgent');
  }
  private trackHandledLogin(id: string): void {
    this.handledLoginIds.add(id);
    if (this.handledLoginIds.size > 100) {
      const first = this.handledLoginIds.values().next().value;
      if (first) this.handledLoginIds.delete(first);
    }
  }

  private matchesLoginWait(ws: WorkstreamRecord, site: string, scopeId?: string): boolean {
    if (scopeId && scopeId !== `ws:${ws.slug}`) return false;
    if (ws.status !== 'active' || ws.autonomy === 'manual' || !ws.waitFor) return false;
    const wf = ws.waitFor.toLowerCase();
    const s = site.toLowerCase();
    if (wf === 'login') return true;
    if (!wf.startsWith('login')) return false;
    const target = wf.replace(/^login:?/, '').trim();
    return Boolean(target && (s.includes(target) || target.includes(s))) || ws.keywords.some((k) => s.includes(k)) || ws.platforms.some((p) => s.includes(p.toLowerCase()));
  }

  private emitNotice(slug: string, title: string, body: string, urgency: 'normal' | 'urgent'): void {
    const item = this.deps.proactive.recordDirectNotice?.(`ws:${slug}`, title, body, urgency);
    this.deps.eventBus.emit('proactive.notify', { id: item?.id ?? `wsn_${randomUUID().slice(0, 8)}`, topicKey: `ws:${slug}`, title, body, urgency });
    if (urgency === 'urgent') {
      this.deps.messageRepo?.append({
        id: randomUUID(), sessionId: `ws:${slug}`, scopeId: 'main', role: 'system', content: `[${title}]\n${body}`, createdAt: new Date().toISOString(),
      });
    }
    void this.deps.notifier.notify(title, body, urgency).catch(() => console.warn('[kith] Workstream notification failed'));
  }
  private clearTimers(): void {
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
  }
}
