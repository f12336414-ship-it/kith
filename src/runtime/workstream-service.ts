import { wakeInstant } from '../contracts/wakeup.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { projectSlug } from '../kernel/project-slug.js';
import { parseWorkstreamScopeSlug, workstreamScopeId } from '../contracts/context-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type {
  ArtifactStorePort, EventInboxRepo, EventSubscriptionRepo, ExternalActionRepo, MessageRepo,
  MonitorPlanRepo, ProactivePort, ProjectMemoryPort, SkillLoaderPort, TaskQueryPort, WorkstreamMetaRow, WorkstreamRepo,
} from '../contracts/ports.js';
import type { CreateWorkstreamInput, UpdateWorkstreamInput, WorkstreamActivityItem, WorkstreamDetailRecord, WorkstreamRecord } from '../contracts/workstream-types.js';
import { buildBusinessHealth } from './service-health.js';
import { WorkstreamActivityTracker } from './workstream-activity.js';
import type { WorkstreamContext } from './workstream-context.js';
import { buildPlatformHealth, buildWorkstreamDiagnosis, extractRecoveryEvents } from './workstream-diagnostics.js';
import {
  documentRevision, STATUS_ORDER,
  workstreamTimer, newWorkstreamDocument,
  applyWorkstreamPatchMarkdown,
  buildWorkstreamRecord,
  extractWorkstreamMetaRow,
  historicalActivityStatus,
  syncLegacyMonitorPlan,
} from './workstream-mapper.js';

export interface WorkstreamServiceDeps {
  memory: ProjectMemoryPort;
  artifacts: ArtifactStorePort;
  tasks: Pick<TaskQueryPort, 'listActiveTasks'>;
  proactive: Pick<ProactivePort, 'listState' | 'scheduleWakeup' | 'cancelWakeup'>;
  skills: SkillLoaderPort;
  workstreamRepo: WorkstreamRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
  monitorRepo?: MonitorPlanRepo;
  subscriptionRepo?: EventSubscriptionRepo;
  eventRepo?: EventInboxRepo;
  activity?: WorkstreamActivityTracker;
  messageRepo?: MessageRepo;
  eventBus: EventBusPort;
}

export class WorkstreamService {
  private cachedSummary: string | null = null;
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: WorkstreamServiceDeps) {
    this.unsubscribe = deps.eventBus.on('memory.updated', (ev) => {
      if (ev.target === 'project') this.syncSingleFromMemory(ev.slug);
      else if (ev.target === 'restore') this.syncAllFromMemory();
    });
    this.syncAllFromMemory();
  }

  dispose(): void {
    this.unsubscribe();
  }

  private invalidateSummaryCache(): void {
    this.cachedSummary = null;
  }

  syncAllFromMemory(): void {
    this.invalidateSummaryCache();
    const entries = this.deps.memory.listProjectEntries();
    const present = new Set<string>();
    for (const entry of entries) {
      const row = extractWorkstreamMetaRow(entry);
      present.add(row.slug.toLowerCase());
      this.deps.workstreamRepo.upsert(row);
      if (this.deps.monitorRepo) syncLegacyMonitorPlan(row, this.deps.monitorRepo);
    }
    for (const existing of this.deps.workstreamRepo.list()) {
      if (!present.has(existing.slug.toLowerCase())) {
        this.deps.workstreamRepo.delete(existing.slug);
        this.deps.monitorRepo?.deletePlan(`legacy_${existing.slug}`, existing.slug);
      }
    }
  }

  getWorkstreamMeta(slug: string): WorkstreamMetaRow | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    return this.deps.workstreamRepo.getBySlug(clean);
  }

  getWorkContext(slug: string): WorkstreamContext | null {
    const entry = this.deps.memory.getProjectEntry(projectSlug(slug));
    if (!entry) return null;
    const recentRuns = this.deps.workstreamRepo.recentRuns(entry.slug, 3);
    return { ...extractWorkstreamMetaRow(entry), recentRuns };
  }

  nextRunIndex(slug: string): number {
    return this.deps.workstreamRepo.nextRunIndex?.(projectSlug(slug)) ?? 1;
  }

  getRunSeq(slug: string): number {
    return this.deps.workstreamRepo.getRunSeq?.(projectSlug(slug)) ?? 0;
  }

  listScopeHeaders() {
    return this.deps.memory.listProjectEntries().map(entry => {
      const { slug, title, updatedAt, status, nextStep } = extractWorkstreamMetaRow(entry);
      return { slug, title, updatedAt, status, nextStep };
    });
  }

  automaticTargets(): WorkstreamMetaRow[] {
    return this.deps.workstreamRepo.list().filter(w => w.status === 'active' && w.autonomy !== 'manual');
  }

  listMonitorTargets(): Array<WorkstreamMetaRow & { isRunning: boolean }> {
    const rows = this.automaticTargets();
    if (rows.length === 0) return [];
    const activeSlugs = new Set<string>();
    for (const task of this.deps.tasks.listActiveTasks()) {
      const slug = parseWorkstreamScopeSlug(task.scopeId);
      if (slug) activeSlugs.add(slug);
    }
    return rows
      .filter((r) => Boolean(r.monitor))
      .map((r) => ({ ...r, isRunning: activeSlugs.has(r.slug.toLowerCase()) }));
  }

  listWorkstreams(): WorkstreamRecord[] {
    const entries = this.deps.memory.listProjectEntries();
    const allSkills = this.deps.skills.listSkills();
    const topics = this.deps.proactive.listState().topics;
    const scopeStats = new Map((this.deps.messageRepo?.listScopeStats?.() ?? []).map((s) => [s.scopeId, s.messageCount]));

    return entries
      .map((entry) => {
        const runs = this.deps.workstreamRepo.runSummary(entry.slug);
        const ws = buildWorkstreamRecord(entry, runs, allSkills, topics, this.deps.artifacts);
        return this.enrichWorkstream(ws, scopeStats.get(workstreamScopeId(ws.slug)) ?? 0);
      })
      .sort(
        (a, b) =>
          STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
          (a.activeRunCount > 0 ? 0 : 1) - (b.activeRunCount > 0 ? 0 : 1) ||
          b.updatedAt.localeCompare(a.updatedAt)
      );
  }

  getWorkstream(slug: string): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    const entry = this.deps.memory.getProjectEntry(clean);
    if (!entry) return null;

    const runs = this.deps.workstreamRepo.runSummary(entry.slug);
    const allSkills = this.deps.skills.listSkills();
    const topics = this.deps.proactive.listState().topics;
    const ws = buildWorkstreamRecord(entry, runs, allSkills, topics, this.deps.artifacts);
    const stat = this.deps.messageRepo?.listScopeStats?.().find((s) => s.scopeId === workstreamScopeId(ws.slug));
    return this.enrichWorkstream(ws, stat?.messageCount ?? 0);
  }

  getWorkstreamDetail(slug: string): WorkstreamDetailRecord | null {
    const ws = this.getWorkstream(slug);
    if (!ws) return null;
    const scopeId = workstreamScopeId(ws.slug);
    const chatMessages = (this.deps.messageRepo?.listRecent(60, scopeId) ?? []).map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      artifactPath: m.artifactPath,
      createdAt: m.createdAt,
    }));
    const scopeCtx = this.deps.messageRepo?.getScopeContext?.(scopeId);
    const live = this.deps.activity?.listForSlug(ws.slug, 40) ?? [];
    const seenTasks = new Set(live.filter((a) => a.taskId && a.kind === 'receipt').map((a) => a.taskId));
    const historical: WorkstreamActivityItem[] = ws.recentRuns
      .filter((r) => !seenTasks.has(r.id))
      .map((r) => ({
        id: `hist-${r.id}`, slug: ws.slug, kind: r.receipt ? 'receipt' : 'task_status', taskId: r.id,
        status: historicalActivityStatus(r),
        summary: r.receipt?.summary ? r.receipt.summary.slice(0, 180) : `[${r.status}] ${r.title}`,
        detail: r.receipt?.artifactPath, at: r.receipt?.finishedAt || r.updatedAt,
      }));
    const readTrace = this.deps.activity ? (r: WorkstreamRecord['recentRuns'][number]) => this.deps.activity!.readTaskTrace(r) : undefined;
    const recovery = extractRecoveryEvents(ws.slug, ws.recentRuns, readTrace);
    const seenIds = new Set<string>();
    const activity = [...live, ...recovery, ...historical]
      .filter((item) => !seenIds.has(item.id) && Boolean(seenIds.add(item.id) || true))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 60);
    const pending = this.pendingActionsForScope(scopeId);
    const diagnosis = buildWorkstreamDiagnosis(ws, ws.platformHealth ?? [], pending, recovery);
    const monitorPlans = this.deps.monitorRepo?.listPlans(ws.slug);
    const subscriptions = this.deps.subscriptionRepo?.listSubscriptions(ws.slug);
    const pendingEvents = this.deps.eventRepo?.listBySlug(ws.slug, { limit: 30 });
    return {
      workstream: { ...ws, diagnosis }, scopeId, chatMessages,
      scopeSummary: scopeCtx?.summaryText || undefined, scopeSummaryUpdatedAt: scopeCtx?.updatedAt,
      activity, lastMonitor: ws.monitor ? (this.deps.activity?.getLastMonitor(ws.slug) ?? null) : null,
      monitorPlans, subscriptions, pendingEvents,
    };
  }

  createWorkstream(input: CreateWorkstreamInput): WorkstreamRecord {
    const title = input.title?.trim();
    if (!title) throw new Error('工作标题不能为空');

    let slug = projectSlug(input.slug?.trim() || title);
    if (this.deps.memory.projectExists(slug)) {
      if (input.slug?.trim()) throw new Error(`工作标识已存在 ${slug}`);
      do {
        slug = `${slug.slice(0, 51)}-${randomUUID().slice(0, 8)}`;
      } while (this.deps.memory.projectExists(slug));
    }

    const wakeAt = input.wakeAt == null ? null : wakeInstant(input.wakeAt);
    this.deps.memory.writeProject(slug, newWorkstreamDocument(input, title));
    if (wakeAt) this.deps.proactive.scheduleWakeup({ topicKey: 'ws:' + slug, wakeAtIso: wakeAt, note: input.nextStep?.trim() || title });
    return this.getWorkstream(slug)!;
  }

  updateWorkstream(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    const entry = this.deps.memory.getProjectEntry(clean);
    if (!entry) return null;
    const timer = workstreamTimer(clean, this.deps.proactive.listState().topics);
    if (patch.revision !== undefined && patch.revision !== documentRevision(entry, timer)) {
      throw Object.assign(new Error('工位已有新进度，请刷新后再保存'), { code: 'STALE_WORKSTREAM' });
    }
    const wakeAt = patch.status === 'done' || patch.status === 'archived' ? null :
      patch.wakeAt == null ? patch.wakeAt : wakeInstant(patch.wakeAt);
    const row = extractWorkstreamMetaRow(entry);
    const clearWait = wakeAt === null && row.waitFor === 'time' && patch.waitFor === undefined;
    const nextMd = applyWorkstreamPatchMarkdown(entry.content, clearWait ? { ...patch, waitFor: '', waitReason: '' } : patch);
    this.deps.memory.writeProject(clean, nextMd);
    const topicKey = 'ws:' + clean;
    if (wakeAt === null && timer) this.deps.proactive.cancelWakeup(topicKey);
    if (wakeAt) this.deps.proactive.scheduleWakeup({ topicKey, wakeAtIso: wakeAt,
      note: patch.waitReason?.trim() || timer?.note || row.nextStep || '定时跟进' });
    if (patch.monitor !== undefined && !patch.monitor.trim()) this.deps.activity?.clearLastMonitor(clean);
    return this.getWorkstream(clean);
  }

  formatActiveSummary(): string {
    if (this.cachedSummary !== null) return this.cachedSummary;
    const active = this.deps.workstreamRepo.list().filter((w) => w.status === 'active');
    const summary = active.length
      ? active
          .slice(0, 8)
          .map((w) => {
            const detail = w.waitReason ? `, wait: ${w.waitReason.slice(0, 50)}` : w.cadence ? `, ${w.cadence}` : '';
            return `${w.slug}: ${w.title} [${w.status}${detail}]`;
          })
          .join('; ')
      : 'none';
    this.cachedSummary = summary;
    return summary;
  }

  private syncSingleFromMemory(slug: string): void {
    this.invalidateSummaryCache();
    const entry = this.deps.memory.getProjectEntry(slug);
    if (!entry) return;
    const row = extractWorkstreamMetaRow(entry);
    this.deps.workstreamRepo.upsert(row);
    if (this.deps.monitorRepo) syncLegacyMonitorPlan(row, this.deps.monitorRepo);
  }

  private pendingActionsForScope(scopeId: string) {
    return (this.deps.actionRepo?.listRecent({ scopeId, statuses: ['reserved', 'uncertain'], limit: 100 }) ?? [])
      .filter((a) => a.scopeId === scopeId && (a.status === 'reserved' || a.status === 'uncertain'));
  }

  private enrichWorkstream(ws: WorkstreamRecord, chatMessageCount: number): WorkstreamRecord {
    let latest = this.deps.activity?.getLatest(ws.slug);
    if (!latest && ws.recentRuns.length > 0) {
      const r = ws.recentRuns[0];
      latest = {
        id: `hist-${r.id}`,
        slug: ws.slug,
        kind: r.receipt ? 'receipt' : 'task_status',
        taskId: r.id,
        status: historicalActivityStatus(r),
        summary: r.receipt?.summary ? r.receipt.summary.replace(/\s+/g, ' ').slice(0, 140) : r.title,
        at: r.receipt?.finishedAt || r.updatedAt,
      };
    }
    const pending = this.pendingActionsForScope(workstreamScopeId(ws.slug));
    const readTrace = this.deps.activity ? (r: WorkstreamRecord['recentRuns'][number]) => this.deps.activity!.readTaskTrace(r) : undefined;
    const platformHealth = buildPlatformHealth(ws, pending, readTrace);
    const businessHealth = this.deps.monitorRepo && this.deps.subscriptionRepo && this.deps.eventRepo
      ? buildBusinessHealth(
          ws, this.deps.monitorRepo.listPlans(ws.slug), this.deps.subscriptionRepo.listSubscriptions(ws.slug),
          this.deps.eventRepo.listPendingBySlug(ws.slug), pending,
        )
      : undefined;
    const diagnosis = buildWorkstreamDiagnosis(ws, platformHealth, pending, []);
    return { ...ws, latestActivity: latest, chatMessageCount, platformHealth, businessHealth, diagnosis };
  }
}
