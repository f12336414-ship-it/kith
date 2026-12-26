import { createHash } from 'node:crypto';
import path from 'node:path';
import type { EmailPort } from '../../contracts/email-types.js';
import type {
  EventInboxRepo,
  EventSubscriptionRepo,
  ExternalActionRepo,
  IngestEventInput,
  MonitorPlanRecord,
  MonitorPlanRepo,
  ProactiveRepo,
  SandboxPort,
  WorkstreamMetaRow,
} from '../../contracts/ports.js';
import { redactSecrets } from '../../kernel/dlp.js';
import { isBuiltinEmailMonitor, runBuiltinEmailMonitor } from './builtin-email-monitor.js';
import { actionReferencesPost, isReplyActionType, parsePostCountKey } from './event-settlement.js';
import type { EventRouter } from './event-router.js';
import { parseMonitorScriptOutput, resolveMonitorCommand } from './workstream-protocol.js';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export interface MonitorCoordinatorDeps {
  workspaceDir: string;
  monitors: MonitorPlanRepo;
  subscriptions: EventSubscriptionRepo;
  events: EventInboxRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
  router: EventRouter;
  sandbox: SandboxPort;
  proactiveRepo: ProactiveRepo;
  email?: EmailPort;
  readToolScript?: (relPath: string) => { content: string; sha256: string } | null;
  isStopped?: () => boolean;
  listWorkstreams: () => WorkstreamMetaRow[];
  onTriggerScheduled: (plan: MonitorPlanRecord) => boolean;
  onWakeMailWorker: (slug: string, summary: string, data?: unknown) => boolean;
  onDirectNotify: (slug: string, title: string, body: string, dedupeKey?: string) => void;
  onMonitorTick?: (slug: string, info: { script: string; ok: boolean; triggered: boolean; summary: string; durationMs: number; at: string }) => void;
}

export class MonitorCoordinator {
  private readonly activePlans = new Set<string>();
  private readonly nextMonoAt = new Map<string, number>();
  private readonly alertedSignatures = new Map<string, string>();

  constructor(private readonly deps: MonitorCoordinatorDeps) {}

  async tick(nowMs?: number): Promise<number> {
    if (this.deps.isStopped?.()) return 0;
    const monoNow = performance.now();
    const effNow = nowMs ?? Date.now();
    const useMono = nowMs === undefined;
    const activeSlugs = new Set(
      this.deps.listWorkstreams().filter((w) => w.status === 'active').map((w) => w.slug)
    );
    const candidates = useMono
      ? this.deps.monitors.listPlans().filter((p) => p.status === 'active' || p.status === 'error')
      : this.deps.monitors.listDuePlans(new Date(effNow).toISOString());
    const due = candidates.filter((p) => {
      if (!activeSlugs.has(p.slug) || this.activePlans.has(p.id)) return false;
      if (!useMono) { this.nextMonoAt.delete(p.id); return Date.parse(p.nextRunAt) <= effNow; }
      const monoDue = this.nextMonoAt.get(p.id);
      return monoDue !== undefined ? monoNow >= monoDue : Date.parse(p.nextRunAt) <= effNow;
    });
    if (due.length === 0) return 0;

    let triggered = 0;
    await Promise.all(due.map(async (plan) => {
      const res = await this.executePlan(plan, effNow, useMono);
      if (res.triggered) triggered += 1;
    }));
    return triggered;
  }

  async runPlanNow(planId: string): Promise<{ plan: MonitorPlanRecord; inserted: number; deduplicated: number; error?: string }> {
    if (this.deps.isStopped?.()) throw new Error('系统处于急停状态，禁止立即执行巡检');
    const plan = this.deps.monitors.getPlan(planId);
    if (!plan) throw new Error(`Monitor plan not found: ${planId}`);
    const ws = this.deps.listWorkstreams().find((w) => w.slug === plan.slug);
    if (!ws || ws.status !== 'active') throw new Error(`工位 ${plan.slug} 未处于进行中状态`);
    return this.executePlan(plan, Date.now(), false);
  }

  private async executePlan(
    plan: MonitorPlanRecord,
    nowMs: number,
    useMono: boolean,
  ): Promise<{ plan: MonitorPlanRecord; inserted: number; deduplicated: number; triggered: boolean; error?: string }> {
    if (this.activePlans.has(plan.id) || this.deps.isStopped?.()) {
      return { plan, inserted: 0, deduplicated: 0, triggered: false };
    }
    this.activePlans.add(plan.id);
    const startedAt = performance.now();
    try {
      const out = (plan.kind === 'builtin_email' || isBuiltinEmailMonitor(plan.target))
        ? await this.runEmailPlan(plan, nowMs, startedAt)
        : plan.kind === 'scheduled_task'
          ? this.runScheduledPlan(plan, nowMs, startedAt)
          : await this.runL2Plan(plan, nowMs, startedAt);
      if (useMono) {
        const nextDelay = Date.parse(out.plan.nextRunAt) - nowMs;
        this.nextMonoAt.set(plan.id, startedAt + (Number.isFinite(nextDelay) && nextDelay > 0 ? nextDelay : plan.intervalSec * 1000));
      }
      return out;
    } finally {
      this.activePlans.delete(plan.id);
    }
  }

  private nextIso(plan: MonitorPlanRecord, ok: boolean, nowMs: number): string {
    if (ok) return new Date(nowMs + plan.intervalSec * 1000).toISOString();
    const mult = Math.min(4, 2 ** Math.min(3, plan.consecutiveFailures));
    return new Date(nowMs + plan.intervalSec * mult * 1000).toISOString();
  }

  private notifyPlanState(prev: MonitorPlanRecord, next: MonitorPlanRecord, summary: string, failedSignature?: string): void {
    const prevSig = this.alertedSignatures.get(next.id) ?? (prev.consecutiveFailures >= 1 && prev.lastError?.includes(' · ') ? prev.lastError.split(' · ')[0] : undefined);
    const hadAlert = Boolean(prevSig) || prev.consecutiveFailures >= 2;
    if (next.consecutiveFailures === 0) {
      this.alertedSignatures.delete(next.id);
      if (hadAlert) {
        this.deps.onDirectNotify(next.slug, `巡检恢复 · ${next.name}`, `${next.platform} 监控已恢复正常。`, `mon-rec:${next.id}:${next.lastSuccessAt ?? ''}`);
      }
      return;
    }
    if (!failedSignature && (next.consecutiveFailures === 2 || (next.consecutiveFailures > 2 && next.consecutiveFailures % 6 === 0))) {
      this.deps.onDirectNotify(next.slug, `巡检异常 · ${next.name}`, `${next.platform} 已连续失败 ${next.consecutiveFailures} 次：${summary}`);
    } else if (failedSignature && next.consecutiveFailures >= 1) {
      const prevAccts = new Set((prevSig ?? '').split(',').filter(Boolean));
      const curAccts = failedSignature.split(',').filter(Boolean);
      if (!prevSig || curAccts.some((a) => !prevAccts.has(a))) {
        this.alertedSignatures.set(next.id, failedSignature);
        this.deps.onDirectNotify(next.slug, `巡检异常 · ${next.name}`, `${next.platform} 故障（${failedSignature}）：${summary}`);
      }
    }
  }

  private async runEmailPlan(plan: MonitorPlanRecord, nowMs: number, startedAt: number) {
    const checkedIso = new Date(nowMs).toISOString();
    const subs = this.deps.subscriptions.listSubscriptions().filter((s) => s.enabled && s.source === 'email');
    const out = await runBuiltinEmailMonitor(plan.slug, plan.target, this.deps.email, this.deps.proactiveRepo, subs);
    const expanded = this.deps.router.expandEventsForCommit(out.matchedEvents ?? []);
    const sig = out.failedAccounts?.length ? out.failedAccounts.slice().sort().join(',') : undefined;
    const deferCursor = out.triggered && out.shouldWakeWorker !== false && expanded.length === 0 && Boolean(out.cursorUpdates?.length);
    const committed = this.deps.monitors.commitPoll({
      planId: plan.id, expectedRevision: plan.planRevision ?? 1, ok: out.ok, checkedAt: checkedIso,
      nextRunAt: this.nextIso(plan, out.ok, nowMs), error: out.ok ? undefined : (sig ? `${sig} · ${out.summary}` : out.summary),
      events: expanded, ...(deferCursor ? {} : { signalCursors: out.cursorUpdates }),
    });
    if (committed.stale || this.deps.isStopped?.()) {
      return { plan: committed.plan, inserted: 0, deduplicated: 0, triggered: false, error: '计划运行期间已被修改或暂停，跳过陈旧结果' };
    }
    let finalPlan = committed.plan;
    const routedCount = committed.inserted.length;
    const dedupCount = committed.deduplicatedCount;
    for (const targetSlug of new Set(committed.inserted.map((e) => e.targetSlug).filter((s): s is string => Boolean(s)))) {
      this.deps.router.flushWorkstream(targetSlug);
    }
    if (out.triggered) {
      const wake = out.shouldWakeWorker !== false;
      const accepted = wake ? this.deps.onWakeMailWorker(plan.slug, out.summary, out.data) : true;
      let notifyAllowed = accepted;
      if (accepted && deferCursor) {
        const curCommit = this.deps.monitors.commitPoll({
          planId: plan.id, expectedRevision: plan.planRevision ?? 1, ok: out.ok, checkedAt: checkedIso,
          nextRunAt: this.nextIso(plan, out.ok, nowMs), events: [], signalCursors: out.cursorUpdates,
        });
        finalPlan = curCommit.plan;
        if (curCommit.stale || this.deps.isStopped?.()) notifyAllowed = false;
      }
      if (notifyAllowed && out.notifyTitle && out.notifyBody) {
        const uidTail = out.data?.messages.map((m) => `${m.accountId}:${m.uid}`).slice(-3).join(',') || checkedIso;
        this.deps.onDirectNotify(plan.slug, out.notifyTitle, out.notifyBody, `mail:${plan.id}:${uidTail}`);
      }
    }
    this.notifyPlanState(plan, finalPlan, out.summary, sig);
    const tickSummary = !out.ok && out.data?.errors?.length && !out.summary.includes(out.data.errors[0])
      ? `${out.summary}（异常：${out.data.errors.join('；')}）`
      : out.summary;
    this.deps.onMonitorTick?.(plan.slug, {
      script: plan.name, ok: out.ok, triggered: out.triggered || routedCount > 0,
      summary: tickSummary, durationMs: Math.round(performance.now() - startedAt), at: checkedIso,
    });
    return { plan: finalPlan, inserted: routedCount, deduplicated: dedupCount, triggered: routedCount > 0 || out.triggered, error: out.ok ? undefined : tickSummary };
  }

  private async runL2Plan(plan: MonitorPlanRecord, nowMs: number, startedAt: number) {
    const checkedIso = new Date(nowMs).toISOString();
    const resolved = resolveMonitorCommand(plan.target);
    if (!resolved) {
      const { plan: updated } = this.deps.monitors.commitPoll({
        planId: plan.id, expectedRevision: plan.planRevision ?? 1, ok: false, checkedAt: checkedIso,
        nextRunAt: this.nextIso(plan, false, nowMs), error: '巡检脚本路径无效', events: [],
      });
      this.notifyPlanState(plan, updated, '巡检脚本路径无效');
      return { plan: updated, inserted: 0, deduplicated: 0, triggered: false, error: '巡检脚本路径无效' };
    }
    const scriptData = this.deps.readToolScript?.(resolved.relPath) ?? null;
    let parsed: ReturnType<typeof parseMonitorScriptOutput>;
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
        ...(scriptData ? {
          monitorScript: {
            path: resolved.relPath,
            sha256: scriptData.sha256,
            runner: resolved.runner as 'node' | 'python3' | 'sh',
            content: scriptData.content,
          },
        } : {}),
        env: { KITH_MONITOR_CONFIG: plan.configJson || '{}', KITH_MONITOR_CURSOR: plan.cursor || '', KITH_MONITOR_PLATFORM: plan.platform },
        readOnlyMounts: [
          { hostDir: path.join(this.deps.workspaceDir, 'tools'), containerDir: '/work/tools' },
          { hostDir: path.join(this.deps.workspaceDir, 'artifacts'), containerDir: '/work/artifacts' },
        ],
      });
      if (res.timedOut || res.exitCode !== 0) {
        const msg = res.timedOut ? '巡检超时' : `退出码 ${res.exitCode}${res.stderr.trim() ? ' · ' + redactSecrets(res.stderr.trim()).slice(0, 100) : ''}`;
        parsed = { ok: false, error: msg, events: [], summary: msg };
      } else {
        parsed = parseMonitorScriptOutput(res.stdout, plan, sha256);
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 140);
      parsed = { ok: false, error: msg, events: [], summary: msg };
    }
    parsed = parsed.ok && parsed.events.length > 0 ? this.filterOwnReplyEchoes(plan, parsed, nowMs) : parsed;
    const committed = this.deps.monitors.commitPoll({
      planId: plan.id, expectedRevision: plan.planRevision ?? 1, ok: parsed.ok, checkedAt: checkedIso,
      nextRunAt: this.nextIso(plan, parsed.ok, nowMs), cursor: parsed.cursor, error: parsed.error, events: parsed.events,
    });
    if (committed.stale) {
      return { plan: committed.plan, inserted: 0, deduplicated: 0, triggered: false, error: '计划运行期间已被修改或暂停，跳过陈旧结果' };
    }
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
      planId: plan.id, expectedRevision: plan.planRevision ?? 1, ok, checkedAt: checkedIso,
      nextRunAt: this.nextIso(plan, ok, nowMs), error: ok ? undefined : '工位暂无法接收定时任务', events: [],
    });
    this.deps.onMonitorTick?.(plan.slug, {
      script: plan.name, ok, triggered: ok, summary: ok ? `已触发定时计划 ${plan.name}` : '工位忙碌或暂停，顺延',
      durationMs: Math.round(performance.now() - startedAt), at: checkedIso,
    });
    return { plan: updated, inserted: 0, deduplicated: 0, triggered: ok };
  }

  private filterOwnReplyEchoes(
    plan: MonitorPlanRecord,
    parsed: ReturnType<typeof parseMonitorScriptOutput>,
    nowMs: number,
  ): ReturnType<typeof parseMonitorScriptOutput> {
    if (!this.deps.actionRepo) return parsed;
    const actions = this.deps.actionRepo.listRecent({ scopeId: 'ws:' + plan.slug, platform: plan.platform, limit: 30 })
      .filter((a) => a.status === 'confirmed' && isReplyActionType(a.actionType));
    if (actions.length === 0) return parsed;
    const sinceMs = (plan.lastSuccessAt ? Date.parse(plan.lastSuccessAt) : nowMs - 15 * 60_000) - 120_000;
    const kept: IngestEventInput[] = [];
    let suppressed = 0;
    for (const ev of parsed.events) {
      const post = ev.eventType === 'comment.new' ? parsePostCountKey(ev.businessKey) : null;
      const p = ev.payload as { previousCount?: unknown; feedbackCount?: unknown } | undefined;
      const delta = post && typeof p?.previousCount === 'number' && typeof p?.feedbackCount === 'number'
        ? p.feedbackCount - p.previousCount : 0;
      const echoes = post && delta > 0 ? actions.filter((a) => {
        const at = Date.parse(a.updatedAt || a.createdAt);
        return Number.isFinite(at) && at >= sinceMs && at <= nowMs + 5_000 && actionReferencesPost(a, post.postId);
      }) : [];
      if (echoes.length > 0 && delta <= echoes.length) suppressed++;
      else kept.push(ev);
    }
    if (suppressed === 0) return parsed;
    return { ...parsed, events: kept, summary: kept.length > 0 ? parsed.summary : `已忽略 ${suppressed} 条自身回复回声，暂无新读者评论` };
  }
}
