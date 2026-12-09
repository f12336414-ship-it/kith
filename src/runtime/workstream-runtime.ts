import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { EventBusPort } from '../contracts/events.js';
import type { NotifierPort, ProactiveRepo } from '../contracts/ports.js';
import type { ProactiveSignalInput, WorkstreamRecord } from '../contracts/runtime-types.js';
import type { TaskReceipt, TaskRecord, WorkstreamNextAction } from '../contracts/types.js';
import { ProactiveEngine } from './proactive.js';
import { TaskStoreService } from './task-store-service.js';
import { WorkstreamService } from './workstream-service.js';

const execFileAsync = promisify(execFile);
const NEXT_BLOCK_RE = /```kith-next\r?\n([\s\S]*?)\r?\n```/g;
const TRANSIENT_RE = /ACP connection closed|ECONNRESET|ETIMEDOUT|socket hang up|terminated/i;
const RUNNING_STATUSES = new Set(['queued', 'running', 'waiting_approval']);
const MON_RUNNERS: Record<string, string> = { '.mjs': process.execPath, '.js': process.execPath, '.py': 'python3', '.sh': 'bash' };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function parseWorkstreamNextAction(text: string): WorkstreamNextAction | undefined {
  const matches = [...text.matchAll(NEXT_BLOCK_RE)];
  const last = matches.at(-1)?.[1]?.trim();
  if (!last) return undefined;
  try {
    const v = JSON.parse(last) as Record<string, unknown>;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    if (v.action === 'continue' && typeof v.nextGoal === 'string' && v.nextGoal.trim()) return { action: 'continue', nextGoal: v.nextGoal.trim() };
    if (v.action === 'wait' && typeof v.waitFor === 'string' && v.waitFor.trim() && typeof v.reason === 'string' && v.reason.trim()) {
      return { action: 'wait', waitFor: v.waitFor.trim(), reason: v.reason.trim(), wakeAtIso: typeof v.wakeAtIso === 'string' ? v.wakeAtIso.trim() : undefined };
    }
    if (v.action === 'ask_user' && typeof v.reason === 'string' && v.reason.trim()) return { action: 'ask_user', reason: v.reason.trim() };
    if (v.action === 'done' && typeof v.summary === 'string' && v.summary.trim()) return { action: 'done', summary: v.summary.trim() };
  } catch {}
  return undefined;
}

export function stripWorkstreamNextBlock(text: string): string {
  return text.replace(/\r?\n?```kith-next\r?\n[\s\S]*?\r?\n```\s*$/g, '').trim();
}

export function buildWorkstreamWorkerPrompt(slug: string, payload: Record<string, unknown>): string {
  const autonomy = payload.autonomy === 'draft' || payload.autonomy === 'manual' ? payload.autonomy : 'full';
  const authRule = autonomy === 'full'
    ? 'Autonomy=FULL: User explicitly authorized full autonomous operation (you may publish posts, reply to comments, save drafts, update memory, and write 0-token monitor scripts under workspace/tools/ without asking for editorial sign-off). Before any external publish/post, verify existing artifacts & live site state to avoid duplicate posts; call `kith_request_login` (waitForCompletion: true) if login/CAPTCHA is required.'
    : 'Autonomy=DRAFT: Research, draft, save drafts, and prepare replies autonomously; pause with `ask_user` before public publishing.';
  return [
    `This run advances long-term workstream "${slug}".`,
    authRule,
    `Always call kith_memory_save(target: "project", projectName: "${slug}") preserving YAML frontmatter to record verified progress, artifact paths, and next steps.`,
    'End your reply with one fenced `kith-next` JSON block choosing the next state: `{"action":"continue","nextGoal":"..."}` | `{"action":"wait","waitFor":"monitor|time|login:<site>|capability","reason":"...","wakeAtIso":"optional UTC ISO"}` | `{"action":"ask_user","reason":"..."}` | `{"action":"done","summary":"..."}`. Ongoing operations should return `wait` (or `continue` for next milestone), NOT `done`.',
  ].join('\n');
}

export class WorkstreamRuntime {
  private readonly toolsDir: string;
  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastMonitorAt = new Map<string, number>();
  private unsubs: Array<() => void> = [];

  constructor(
    private readonly workspaceDir: string,
    private readonly workstreams: WorkstreamService,
    private readonly tasks: TaskStoreService,
    private readonly proactive: ProactiveEngine,
    private readonly proactiveRepo: ProactiveRepo,
    private readonly notifier: NotifierPort,
    private readonly eventBus: EventBusPort,
    private readonly retryBaseMs = 15_000
  ) { this.toolsDir = path.join(workspaceDir, 'tools'); }

  start(): void {
    if (this.unsubs.length) return;
    this.unsubs = [
      this.eventBus.on('task.completed', ({ receipt }) => void this.onTaskCompleted(receipt)),
      this.eventBus.on('login.resolved', (ev) => {
        if (ev.status !== 'completed') return;
        for (const ws of this.workstreams.listWorkstreams()) {
          if (this.matchesLoginWait(ws, ev.site)) this.triggerStep(ws.slug, { source: 'login', summary: `已完成 ${ev.site} 登录，立即继续原工作。` });
        }
      }),
      this.eventBus.on('evolution.updated', (ev) => {
        if (ev.status !== 'applied') return;
        for (const ws of this.workstreams.listWorkstreams()) {
          if (ws.status === 'active' && ws.autonomy !== 'manual' && ws.waitFor === 'capability') {
            this.triggerStep(ws.slug, { source: 'capability', summary: `新能力 ${ev.summary} 已就绪，继续推进。` });
          }
        }
      }),
      this.eventBus.on('system.emergency_stop', () => this.clearTimers()),
    ];
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.clearTimers();
  }

  hasLoginWaiter(site: string): boolean {
    return this.workstreams.listWorkstreams().some((ws) => this.matchesLoginWait(ws, site));
  }

  triggerStep(slug: string, opts: { source: 'continue' | 'wakeup' | 'monitor' | 'webhook' | 'login' | 'capability' | 'signal' | 'user' | 'retry'; summary: string; data?: unknown; burstTurn?: number; retryCount?: number; forceManual?: boolean }): { accepted: boolean; reason?: string; task?: TaskRecord } {
    const ws = this.workstreams.getWorkstream(slug);
    if (!ws) return { accepted: false, reason: 'not_found' };
    if (ws.status !== 'active') return { accepted: false, reason: 'not_active' };
    if (opts.source !== 'user' && !opts.forceManual && ws.autonomy === 'manual') return { accepted: false, reason: 'manual_mode' };
    if (ws.recentRuns.some((r) => RUNNING_STATUSES.has(r.status))) return { accepted: false, reason: 'already_running' };

    const t = this.retryTimers.get(ws.slug);
    if (t) { clearTimeout(t); this.retryTimers.delete(ws.slug); }
    if (ws.waitFor || ws.waitReason) this.workstreams.updateWorkstream(ws.slug, { waitFor: '', waitReason: '' });

    const { task } = this.tasks.dispatchTask({
      kind: 'workstream-step',
      title: `[${ws.title}] ${opts.summary.slice(0, 48)}`,
      queueProfile: 'workspace',
      project: ws.slug,
      sideEffect: ws.autonomy !== 'manual',
      skillIds: ws.skills.map((s) => s.id),
      forceRerun: true,
      payload: {
        project: ws.slug, autonomy: ws.autonomy, burstTurn: opts.burstTurn ?? 0, retryCount: opts.retryCount ?? 0,
        artifactDir: ws.artifactDir, trigger: { source: opts.source, summary: opts.summary, data: opts.data, at: new Date().toISOString() },
        objective: opts.summary,
      },
    });
    return { accepted: true, task };
  }

  ingestEvent(slug: string, input: { eventId?: string; summary: string; payload?: unknown }): { accepted: boolean; deduplicated?: boolean; reason?: string; task?: TaskRecord } {
    const ws = this.workstreams.getWorkstream(slug);
    if (!ws) return { accepted: false, reason: 'not_found' };
    const evId = input.eventId?.trim();
    if (evId && !this.proactiveRepo.recordSignalIfNew(`wsev:${ws.slug}:${evId}`, 'webhook', sha256(evId))) {
      return { accepted: false, deduplicated: true, reason: 'duplicate_event' };
    }
    return this.triggerStep(ws.slug, { source: 'webhook', summary: input.summary.trim() || '收到外部事件', data: input.payload });
  }

  onWakeup(w: { topicKey: string; note: string; wakeAtIso: string }): boolean {
    const all = this.workstreams.listWorkstreams().filter((ws) => ws.status === 'active' && ws.autonomy !== 'manual');
    const hit = all.find((ws) => w.topicKey === `ws:${ws.slug}` || w.topicKey === ws.slug)
      ?? all.find((ws) => ws.waitFor === 'time' && ws.keywords.some((k) => `${w.topicKey} ${w.note}`.toLowerCase().includes(k)));
    if (!hit) return false;
    const res = this.triggerStep(hit.slug, { source: 'wakeup', summary: w.note || '定时跟进节点触发' });
    return res.accepted || res.reason === 'already_running';
  }

  onExternalSignal(sig: ProactiveSignalInput): void {
    const text = `${sig.topicKey} ${sig.title} ${sig.detail}`.toLowerCase();
    for (const ws of this.workstreams.listWorkstreams()) {
      if (ws.status !== 'active' || ws.autonomy === 'manual') continue;
      if (sig.topicKey === ws.slug || sig.topicKey === `ws:${ws.slug}` || (ws.waitFor === 'signal' && ws.keywords.some((k) => text.includes(k)))) {
        this.triggerStep(ws.slug, { source: 'signal', summary: `${sig.title}：${sig.detail}`.slice(0, 180), data: sig });
      }
    }
  }

  async tickMonitors(nowMs = Date.now()): Promise<number> {
    let triggered = 0;
    const root = path.resolve(this.toolsDir);
    for (const ws of this.workstreams.listWorkstreams()) {
      if (ws.status !== 'active' || ws.autonomy === 'manual' || !ws.monitor) continue;
      if (ws.phase === 'running' || ws.phase === 'waiting_user' || ws.phase === 'circuit_open') continue;
      const last = this.lastMonitorAt.get(ws.slug) ?? 0;
      if (nowMs - last < (ws.monitorIntervalSec ?? 300) * 1000) continue;
      this.lastMonitorAt.set(ws.slug, nowMs);

      const rel = ws.monitor.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^tools\//, '');
      const target = path.resolve(root, rel);
      const runner = MON_RUNNERS[path.extname(target).toLowerCase()];
      if (!target.startsWith(root + path.sep) || !runner || !fs.existsSync(target) || !fs.statSync(target).isFile()) continue;

      try {
        const { stdout } = await execFileAsync(runner, [target], { cwd: this.workspaceDir, timeout: 15_000, maxBuffer: 256 * 1024 });
        const trimmed = stdout.trim();
        if (!trimmed) continue;
        let cursor = sha256(trimmed);
        let summary = trimmed.slice(0, 200);
        let data: unknown;
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            if (obj.changed !== true) continue;
            cursor = String(obj.eventKey || cursor);
            summary = String(obj.summary || 'Monitor 检测到状态变更');
            data = obj.data;
          }
        } catch {}
        if (!this.proactiveRepo.recordSignalIfNew(`wsmon:${ws.slug}`, 'monitor', cursor)) continue;
        if (this.triggerStep(ws.slug, { source: 'monitor', summary, data }).accepted) triggered += 1;
      } catch { /* Non-fatal monitor error */ }
    }
    return triggered;
  }

  private onTaskCompleted(receipt: TaskReceipt): void {
    const task = this.tasks.inspectTask(receipt.taskId);
    let slug = '';
    let burstTurn = 0;
    let retryCount = 0;
    try {
      const p = task ? (JSON.parse(task.payloadJson) as Record<string, unknown>) : {};
      slug = typeof p.project === 'string' ? p.project.trim() : '';
      if (typeof p.burstTurn === 'number') burstTurn = p.burstTurn;
      if (typeof p.retryCount === 'number') retryCount = p.retryCount;
    } catch {}
    if (!slug) return;
    const ws = this.workstreams.getWorkstream(slug);
    if (!ws || ws.status !== 'active' || ws.autonomy === 'manual') return;

    if (receipt.status === 'done') {
      const act = receipt.nextAction;
      if (!act) {
        if (ws.monitor) this.workstreams.updateWorkstream(slug, { waitFor: 'monitor', waitReason: '等待监听脚本检测到新变化' });
        else if (ws.nextWakeup) this.workstreams.updateWorkstream(slug, { waitFor: 'time', waitReason: ws.nextWakeup.note });
        return;
      }
      if (act.action === 'continue') {
        if (burstTurn + 1 < ws.maxTurnsPerBurst) {
          this.triggerStep(slug, { source: 'continue', summary: act.nextGoal, burstTurn: burstTurn + 1 });
        } else {
          const reason = `已连续自主推进 ${ws.maxTurnsPerBurst} 步，达到单轮上限，可点击「立即跑一轮」继续`;
          this.workstreams.updateWorkstream(slug, { waitFor: 'circuit_open', waitReason: reason });
          this.emitNotice(slug, ws.title, reason, 'normal');
        }
      } else if (act.action === 'wait') {
        this.workstreams.updateWorkstream(slug, { waitFor: act.waitFor, waitReason: act.reason });
        if (act.wakeAtIso && !Number.isNaN(Date.parse(act.wakeAtIso))) {
          this.proactive.scheduleWakeup({ topicKey: `ws:${slug}`, note: act.reason, wakeAtIso: act.wakeAtIso });
        }
      } else if (act.action === 'ask_user') {
        this.workstreams.updateWorkstream(slug, { waitFor: 'user', waitReason: act.reason });
        this.emitNotice(slug, `${ws.title} 需要你拍板`, act.reason, 'urgent');
      } else if (act.action === 'done') {
        this.workstreams.updateWorkstream(slug, { status: 'done', waitFor: '', waitReason: '' });
        this.emitNotice(slug, `${ws.title} 已完成`, act.summary, 'normal');
      }
      return;
    }

    if (receipt.status === 'failed') {
      if (TRANSIENT_RE.test(receipt.summary) && retryCount < 2) {
        const old = this.retryTimers.get(slug);
        if (old) clearTimeout(old);
        const timer = setTimeout(() => {
          this.retryTimers.delete(slug);
          this.triggerStep(slug, {
            source: 'retry',
            summary: '上次后台连接意外断开，先检查现有产出物与目标站点实时状态避免重复外发，再继续未完成步骤。',
            burstTurn, retryCount: retryCount + 1,
          });
        }, this.retryBaseMs * (retryCount + 1));
        timer.unref();
        this.retryTimers.set(slug, timer);
        return;
      }
      const reason = `执行失败已自动熔断：${receipt.summary.slice(0, 100)}`;
      this.workstreams.updateWorkstream(slug, { waitFor: 'circuit_open', waitReason: reason });
      this.emitNotice(slug, `${ws.title} 执行受阻`, reason, 'urgent');
    }
  }

  private matchesLoginWait(ws: WorkstreamRecord, site: string): boolean {
    if (ws.status !== 'active' || ws.autonomy === 'manual' || !ws.waitFor) return false;
    const wf = ws.waitFor.toLowerCase();
    const s = site.toLowerCase();
    if (wf === 'login') return true;
    if (!wf.startsWith('login')) return false;
    const target = wf.replace(/^login:?/, '').trim();
    return Boolean(target && (s.includes(target) || target.includes(s))) || ws.keywords.some((k) => s.includes(k)) || ws.platforms.some((p) => s.includes(p.toLowerCase()));
  }

  private emitNotice(slug: string, title: string, body: string, urgency: 'normal' | 'urgent'): void {
    this.eventBus.emit('proactive.notify', { id: `wsn_${randomUUID().slice(0, 8)}`, topicKey: `ws:${slug}`, title, body, urgency });
    void this.notifier.notify(title, body, urgency);
  }

  private clearTimers(): void {
    for (const t of this.retryTimers.values()) clearTimeout(t);
    this.retryTimers.clear();
  }
}
