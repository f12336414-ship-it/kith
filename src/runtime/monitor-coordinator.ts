import { createHash } from 'node:crypto';
import path from 'node:path';
import type { EmailPort } from '../contracts/email-types.js';
import type {
  EventInboxRepo,
  EventSubscriptionRepo,
  IngestEventInput,
  MonitorPlanRecord,
  MonitorPlanRepo,
  ProactiveRepo,
  SandboxPort,
  WorkstreamMetaRow,
} from '../contracts/ports.js';
import { redactSecrets } from '../kernel/dlp.js';
import { isBuiltinEmailMonitor, runBuiltinEmailMonitor } from './builtin-email-monitor.js';
import type { EventRouter } from './event-router.js';
import { parseMonitorOutput, resolveMonitorCommand } from './workstream-protocol.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export interface MonitorCoordinatorDeps {
  workspaceDir: string;
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  router: EventRouter;
  sandbox: SandboxPort;
  proactiveRepo: ProactiveRepo;
  email?: EmailPort;
  listWorkstreams: () => WorkstreamMetaRow[];
  onTriggerScheduled: (plan: MonitorPlanRecord) => boolean;
  onWakeMailWorker: (slug: string, summary: string, data?: unknown) => boolean;
  onDirectNotify: (slug: string, title: string, body: string) => void;
  onMonitorTick?: (slug: string, info: { script: string; ok: boolean; triggered: boolean; summary: string; durationMs: number; at: string }) => void;
}

function parseJsonEvents(rawStdout: string, plan: MonitorPlanRecord, hashFn: (s: string) => string): {
  ok: boolean;
  cursor?: string;
  error?: string;
  events: IngestEventInput[];
  summary: string;
} {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { ok: true, events: [], summary: '静默巡检完成，暂无新动态' };
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      if (obj.ok === false || typeof obj.error === 'string' && obj.error.trim()) {
        const msg = String(obj.error || obj.summary || '巡检脚本返回错误').slice(0, 180);
        return { ok: false, error: msg, events: [], summary: msg };
      }
      const nextCursor = typeof obj.cursor === 'string' ? obj.cursor
        : typeof obj.eventKey === 'string' ? obj.eventKey : undefined;
      if (Array.isArray(obj.events)) {
        const events = obj.events.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')).map((ev, i) => ({
          source: 'monitor',
          sourceAccount: plan.target,
          eventType: typeof ev.eventType === 'string' ? ev.eventType : plan.eventType,
          platform: typeof ev.platform === 'string' ? ev.platform : plan.platform,
          rawEventId: typeof ev.rawEventId === 'string' ? ev.rawEventId : `${plan.id}:${nextCursor ?? hashFn(JSON.stringify(ev))}:${i}`,
          businessKey: typeof ev.businessKey === 'string' ? ev.businessKey : undefined,
          targetSlug: plan.slug,
          planId: plan.id,
          priority: plan.priority,
          title: typeof ev.title === 'string' ? ev.title : `${plan.platform} 新事件`,
          summary: typeof ev.summary === 'string' ? ev.summary : String(obj.summary || '发现新事件'),
          payload: ev.payload ?? ev,
        }));
        return { ok: true, cursor: nextCursor, events, summary: String(obj.summary || (events.length ? `发现 ${events.length} 条新事件` : '静默巡检完成')) };
      }
    }
  } catch {}
  const fallback = parseMonitorOutput(trimmed, hashFn);
  if (!fallback) return { ok: true, events: [], summary: '静默巡检完成，暂无新动态' };
  return {
    ok: true,
    cursor: fallback.cursor,
    summary: fallback.summary,
    events: [{
      source: 'monitor',
      sourceAccount: plan.target,
      eventType: plan.eventType,
      platform: plan.platform,
      rawEventId: `${plan.id}:${fallback.cursor}`,
      targetSlug: plan.slug,
      planId: plan.id,
      priority: plan.priority,
      title: `${plan.name} 新变化`,
      summary: fallback.summary,
      payload: fallback.data,
    }],
  };
}

export class MonitorCoordinator {
  private readonly activePlans = new Set<string>();
  private syncedLegacy = false;

  constructor(private readonly deps: MonitorCoordinatorDeps) {}

  syncLegacyPlans(nowMs = Date.now()): void {
    if (this.syncedLegacy) return;
    this.syncedLegacy = true;
    const nowIso = new Date(nowMs).toISOString();
    const existing = this.deps.monitors.listPlans();
    for (const ws of this.deps.listWorkstreams()) {
      if (ws.status !== 'active' || !ws.monitor?.trim()) continue;
      if (existing.some((p) => p.slug === ws.slug)) continue;
      const isEmail = isBuiltinEmailMonitor(ws.monitor);
      this.deps.monitors.upsertPlan({
        id: `legacy_${ws.slug}`,
        slug: ws.slug,
        name: isEmail ? '邮箱收件箱巡检' : `${ws.title} 巡检`,
        platform: isEmail ? 'email' : (ws.platforms[0] || 'general'),
        kind: isEmail ? 'builtin_email' : 'l2_script',
        target: ws.monitor,
        eventType: isEmail ? 'email.message' : 'monitor.signal',
        intervalSec: ws.monitorIntervalSec || 300,
        priority: 1,
        allowNetwork: Boolean(ws.monitorNetwork),
        nextRunAt: nowIso,
      });
    }
  }

  async tick(nowMs = Date.now()): Promise<number> {
    this.syncLegacyPlans(nowMs);
    const activeSlugs = new Set(
      this.deps.listWorkstreams().filter((w) => w.status === 'active').map((w) => w.slug)
    );
    const due = this.deps.monitors.listDuePlans(new Date(nowMs).toISOString())
      .filter((p) => activeSlugs.has(p.slug) && !this.activePlans.has(p.id));
    if (due.length === 0) return 0;

    let triggered = 0;
    await Promise.all(due.map(async (plan) => {
      const res = await this.executePlan(plan, nowMs);
      if (res.triggered) triggered += 1;
    }));
    return triggered;
  }

  async runPlanNow(planId: string): Promise<{ plan: MonitorPlanRecord; inserted: number; deduplicated: number; error?: string }> {
    const plan = this.deps.monitors.getPlan(planId);
    if (!plan) throw new Error(`Monitor plan not found: ${planId}`);
    return this.executePlan(plan, Date.now());
  }

  private async executePlan(
    plan: MonitorPlanRecord,
    nowMs: number,
  ): Promise<{ plan: MonitorPlanRecord; inserted: number; deduplicated: number; triggered: boolean; error?: string }> {
    if (this.activePlans.has(plan.id)) {
      return { plan, inserted: 0, deduplicated: 0, triggered: false };
    }
    this.activePlans.add(plan.id);
    const startedAt = performance.now();
    try {
      if (plan.kind === 'builtin_email') return await this.runEmailPlan(plan, nowMs, startedAt);
      if (plan.kind === 'scheduled_task') return this.runScheduledPlan(plan, nowMs, startedAt);
      return await this.runL2Plan(plan, nowMs, startedAt);
    } finally {
      this.activePlans.delete(plan.id);
    }
  }

  private nextIso(plan: MonitorPlanRecord, ok: boolean, nowMs: number): string {
    if (ok) return new Date(nowMs + plan.intervalSec * 1000).toISOString();
    const mult = Math.min(4, 2 ** Math.min(3, plan.consecutiveFailures));
    return new Date(nowMs + plan.intervalSec * mult * 1000).toISOString();
  }

  private notifyPlanState(prev: MonitorPlanRecord, next: MonitorPlanRecord, summary: string): void {
    if (next.consecutiveFailures === 0 && prev.consecutiveFailures >= 2) {
      this.deps.onDirectNotify(next.slug, `巡检恢复 · ${next.name}`, `${next.platform} 监控已恢复正常。`);
    } else if (next.consecutiveFailures === 2 || (next.consecutiveFailures > 2 && next.consecutiveFailures % 6 === 0)) {
      this.deps.onDirectNotify(next.slug, `巡检异常 · ${next.name}`, `${next.platform} 已连续失败 ${next.consecutiveFailures} 次：${summary}`);
    }
  }

  private async runEmailPlan(plan: MonitorPlanRecord, nowMs: number, startedAt: number) {
    const checkedIso = new Date(nowMs).toISOString();
    const subs = this.deps.subscriptions.listSubscriptions().filter((s) => s.enabled && s.source === 'email');
    const out = await runBuiltinEmailMonitor(plan.slug, plan.target, this.deps.email, this.deps.proactiveRepo, subs);
    const matched = out.matchedEvents ?? [];
    let routedCount = 0;
    let dedupCount = 0;
    for (const ev of matched) {
      const r = this.deps.router.routeEvent(ev);
      routedCount += r.routed.length;
      dedupCount += r.deduplicated;
    }
    if (out.triggered) {
      const wake = out.shouldWakeWorker !== false;
      const accepted = wake ? this.deps.onWakeMailWorker(plan.slug, out.summary, out.data) : true;
      if (accepted) {
        out.acknowledge?.();
        if (out.notifyTitle && out.notifyBody) this.deps.onDirectNotify(plan.slug, out.notifyTitle, out.notifyBody);
      }
    }
    const { plan: updated } = this.deps.monitors.commitPoll({
      planId: plan.id, ok: out.ok, checkedAt: checkedIso,
      nextRunAt: this.nextIso(plan, out.ok, nowMs), error: out.ok ? undefined : out.summary, events: [],
    });
    this.notifyPlanState(plan, updated, out.summary);
    this.deps.onMonitorTick?.(plan.slug, {
      script: plan.name, ok: out.ok, triggered: out.triggered || routedCount > 0,
      summary: out.summary, durationMs: Math.round(performance.now() - startedAt), at: checkedIso,
    });
    return { plan: updated, inserted: routedCount, deduplicated: dedupCount, triggered: routedCount > 0 || out.triggered, error: out.ok ? undefined : out.summary };
  }

  private async runL2Plan(plan: MonitorPlanRecord, nowMs: number, startedAt: number) {
    const checkedIso = new Date(nowMs).toISOString();
    const resolved = resolveMonitorCommand(plan.target);
    if (!resolved) {
      const { plan: updated } = this.deps.monitors.commitPoll({
        planId: plan.id, ok: false, checkedAt: checkedIso, nextRunAt: this.nextIso(plan, false, nowMs),
        error: '巡检脚本路径无效', events: [],
      });
      this.notifyPlanState(plan, updated, '巡检脚本路径无效');
      return { plan: updated, inserted: 0, deduplicated: 0, triggered: false, error: '巡检脚本路径无效' };
    }
    let parsed: ReturnType<typeof parseJsonEvents>;
    try {
      const res = await this.deps.sandbox.exec({
        workspaceRoot: this.deps.workspaceDir,
        workDir: path.join(this.deps.workspaceDir, 'sandbox', 'workstreams', plan.slug, 'monitor'),
        command: resolved.command,
        timeoutMs: 20_000,
        allowNetwork: plan.allowNetwork,
        image: resolved.image,
        scopeId: 'ws:' + plan.slug,
        monitorPlatform: plan.platform,
        env: {
          KITH_MONITOR_CONFIG: plan.configJson || '{}',
          KITH_MONITOR_CURSOR: plan.cursor || '',
          KITH_MONITOR_PLATFORM: plan.platform,
        },
        readOnlyMounts: [
          { hostDir: path.join(this.deps.workspaceDir, 'tools'), containerDir: '/work/tools' },
          { hostDir: path.join(this.deps.workspaceDir, 'artifacts'), containerDir: '/work/artifacts' },
        ],
      });
      if (res.timedOut || res.exitCode !== 0) {
        const msg = res.timedOut ? '巡检超时' : `退出码 ${res.exitCode}${res.stderr.trim() ? ' · ' + redactSecrets(res.stderr.trim()).slice(0, 100) : ''}`;
        parsed = { ok: false, error: msg, events: [], summary: msg };
      } else {
        parsed = parseJsonEvents(res.stdout, plan, sha256);
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 140);
      parsed = { ok: false, error: msg, events: [], summary: msg };
    }
    const committed = this.deps.monitors.commitPoll({
      planId: plan.id, ok: parsed.ok, checkedAt: checkedIso, nextRunAt: this.nextIso(plan, parsed.ok, nowMs),
      cursor: parsed.cursor, error: parsed.error, events: parsed.events,
    });
    if (committed.inserted.length > 0) this.deps.router.flushWorkstream(plan.slug);
    this.notifyPlanState(plan, committed.plan, parsed.summary);
    this.deps.onMonitorTick?.(plan.slug, {
      script: plan.name, ok: parsed.ok, triggered: committed.inserted.length > 0,
      summary: parsed.summary, durationMs: Math.round(performance.now() - startedAt), at: checkedIso,
    });
    return {
      plan: committed.plan, inserted: committed.inserted.length, deduplicated: committed.deduplicatedCount,
      triggered: committed.inserted.length > 0, error: parsed.error,
    };
  }

  private runScheduledPlan(plan: MonitorPlanRecord, nowMs: number, startedAt: number) {
    const checkedIso = new Date(nowMs).toISOString();
    const ok = this.deps.onTriggerScheduled(plan);
    const { plan: updated } = this.deps.monitors.commitPoll({
      planId: plan.id, ok, checkedAt: checkedIso, nextRunAt: this.nextIso(plan, ok, nowMs),
      error: ok ? undefined : '工位暂无法接收定时任务', events: [],
    });
    this.deps.onMonitorTick?.(plan.slug, {
      script: plan.name, ok, triggered: ok, summary: ok ? `已触发定时计划 ${plan.name}` : '工位忙碌或暂停，顺延',
      durationMs: Math.round(performance.now() - startedAt), at: checkedIso,
    });
    return { plan: updated, inserted: 0, deduplicated: 0, triggered: ok };
  }
}
