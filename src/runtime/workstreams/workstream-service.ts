import { wakeInstant } from '../../contracts/wakeup.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { projectSlug } from '../../kernel/project-slug.js';
import { parseWorkstreamScopeSlug, workstreamScopeId } from '../../contracts/context-types.js';
import type { EventBusPort } from '../../contracts/events.js';
import type {
  ArtifactStorePort, EventInboxRepo, EventSubscriptionRepo, ExternalActionRepo, MessageRepo,
  MonitorPlanRepo, ProactivePort, ProjectMemoryPort, SkillLoaderPort, TaskQueryPort, WorkstreamMetaRow, WorkstreamRepo, WorkstreamScheduleRepo,
} from '../../contracts/ports.js';
import type { CreateWorkstreamInput, UpdateWorkstreamInput, WorkstreamDetailRecord, WorkstreamRecord } from '../../contracts/workstream-types.js';
import { WorkstreamActivityTracker } from './workstream-activity.js';
import type { WorkstreamContext } from './workstream-context.js';
import { parsePlatformList } from './platform-catalog.js';
import {
  documentRevision, STATUS_ORDER,
  workstreamTimer, newWorkstreamDocument,
  applyWorkstreamPatchMarkdown,
  buildWorkstreamRecord,
  extractWorkstreamMetaRow,
  workstreamBodyHash,
} from './workstream-mapper.js';
import { resolveUpdateWaitPatch } from './workstream-state-machine.js';
import { buildWorkstreamDetailView, enrichWorkstreamView } from './workstream-view.js';

export interface WorkstreamServiceDeps {
  memory: ProjectMemoryPort;
  artifacts: ArtifactStorePort;
  tasks: Pick<TaskQueryPort, 'listActiveTasks'>;
  proactive: Pick<ProactivePort, 'listState' | 'scheduleWakeup' | 'cancelWakeup'>;
  skills: SkillLoaderPort;
  workstreamRepo: WorkstreamRepo;
  scheduleRepo?: Pick<WorkstreamScheduleRepo, 'getCircuit' | 'clearCircuit'>;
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

  dispose(): void { this.unsubscribe(); }
  private invalidateSummaryCache(): void { this.cachedSummary = null; }

  syncAllFromMemory(): void {
    this.invalidateSummaryCache();
    const entries = this.deps.memory.listProjectEntries();
    const present = new Set<string>();
    for (const entry of entries) {
      const row = extractWorkstreamMetaRow(entry);
      present.add(row.slug.toLowerCase());
      this.deps.workstreamRepo.upsert(row);
    }
    for (const existing of this.deps.workstreamRepo.list()) {
      if (!present.has(existing.slug.toLowerCase())) {
        this.deps.workstreamRepo.delete(existing.slug);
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
    const fileRow = extractWorkstreamMetaRow(entry);
    const sqlRow = this.deps.workstreamRepo.getBySlug(entry.slug);
    return sqlRow ? {
      ...fileRow, status: sqlRow.status as typeof fileRow.status, autonomy: sqlRow.autonomy as typeof fileRow.autonomy,
      waitFor: sqlRow.waitFor, waitReason: sqlRow.waitReason, browserProfile: sqlRow.browserProfile,
      platforms: parsePlatformList((sqlRow.platforms.length ? sqlRow.platforms : fileRow.platforms).join(', ')),
      controlRevision: sqlRow.controlRevision, recentRuns,
    } : { ...fileRow, recentRuns };
  }

  nextRunIndex(slug: string): number { return this.deps.workstreamRepo.nextRunIndex?.(projectSlug(slug)) ?? 1; }
  getRunSeq(slug: string): number { return this.deps.workstreamRepo.getRunSeq?.(projectSlug(slug)) ?? 0; }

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
        const sqlRow = this.deps.workstreamRepo.getBySlug(entry.slug);
        const circuit = this.deps.scheduleRepo?.getCircuit(entry.slug) ?? this.deps.workstreamRepo.getCircuit?.(entry.slug) ?? null;
        const ws = buildWorkstreamRecord(entry, runs, allSkills, topics, this.deps.artifacts, sqlRow, circuit);
        return enrichWorkstreamView(this.deps, ws, scopeStats.get(workstreamScopeId(ws.slug)) ?? 0);
      })
      .sort(
        (a, b) =>
          STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
          (a.activeRunCount > 0 ? 0 : 1) - (b.activeRunCount > 0 ? 0 : 1) ||
          b.updatedAt.localeCompare(a.updatedAt)
      );
  }

  private loadBaseWorkstream(slug: string): { ws: WorkstreamRecord; chatMessageCount: number } | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    const entry = this.deps.memory.getProjectEntry(clean);
    if (!entry) return null;

    const runs = this.deps.workstreamRepo.runSummary(entry.slug);
    const sqlRow = this.deps.workstreamRepo.getBySlug(entry.slug);
    const circuit = this.deps.scheduleRepo?.getCircuit(entry.slug) ?? this.deps.workstreamRepo.getCircuit?.(entry.slug) ?? null;
    const allSkills = this.deps.skills.listSkills();
    const topics = this.deps.proactive.listState().topics;
    const ws = buildWorkstreamRecord(entry, runs, allSkills, topics, this.deps.artifacts, sqlRow, circuit);
    const stat = this.deps.messageRepo?.listScopeStats?.().find((s) => s.scopeId === workstreamScopeId(ws.slug));
    return { ws, chatMessageCount: stat?.messageCount ?? 0 };
  }

  getWorkstream(slug: string): WorkstreamRecord | null {
    const base = this.loadBaseWorkstream(slug);
    return base ? enrichWorkstreamView(this.deps, base.ws, base.chatMessageCount) : null;
  }

  getWorkstreamDetail(slug: string): WorkstreamDetailRecord | null {
    const base = this.loadBaseWorkstream(slug);
    return base ? buildWorkstreamDetailView(this.deps, base.ws, base.chatMessageCount) : null;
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
    const normInput = input.platforms ? { ...input, platforms: parsePlatformList(input.platforms.join(', ')) } : input;
    this.deps.memory.writeProject(slug, newWorkstreamDocument(normInput, title));
    if (wakeAt) this.deps.proactive.scheduleWakeup({ topicKey: 'ws:' + slug, wakeAtIso: wakeAt, note: input.nextStep?.trim() || title });
    const created = this.getWorkstream(slug)!;
    const workId = this.deps.workstreamRepo.getBySlug(created.slug)?.workId;
    this.deps.eventBus.emit('workstream.lifecycle', { action: 'created', slug: created.slug, workId, title: created.title, status: created.status });
    return created;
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
    const sqlRow = this.deps.workstreamRepo.getBySlug(clean);
    const fileRow = extractWorkstreamMetaRow(entry);
    const prevStatus = sqlRow?.status ?? fileRow.status;
    const prevAutonomy = sqlRow?.autonomy ?? fileRow.autonomy;
    const currentWaitFor = sqlRow?.waitFor ?? fileRow.waitFor;
    const hasWakeAfter = wakeAt === undefined ? Boolean(timer) : Boolean(wakeAt);
    const waitPatch = resolveUpdateWaitPatch({ autonomy: prevAutonomy, waitFor: currentWaitFor }, patch, {
      hasWakeAfter,
      wakeNote: timer?.note,
    });
    const normPlatforms = patch.platforms !== undefined ? parsePlatformList(patch.platforms.join(', ')) : undefined;
    const effPatch = { ...patch, ...waitPatch, ...(normPlatforms !== undefined ? { platforms: normPlatforms } : {}) };

    const currentBodyHash = workstreamBodyHash(entry.content);
    const nextBodyHash = patch.content !== undefined ? workstreamBodyHash(patch.content) : currentBodyHash;
    this.deps.workstreamRepo.updateControl?.(clean, {
      ...(effPatch.status ? { status: effPatch.status } : {}),
      ...(effPatch.autonomy ? { autonomy: effPatch.autonomy } : {}),
      ...(effPatch.waitFor !== undefined ? { waitFor: effPatch.waitFor.trim().replace(/[\r\n]+/g, ' ') } : {}),
      ...(effPatch.waitReason !== undefined ? { waitReason: effPatch.waitReason.trim().replace(/[\r\n]+/g, ' ') } : {}),
      ...(effPatch.browserProfile !== undefined ? { browserProfile: effPatch.browserProfile } : {}),
      ...(effPatch.platforms !== undefined ? { platforms: effPatch.platforms } : {}),
      bodyRevision: nextBodyHash,
    });

    // Only project control changes to Markdown when the file body has not diverged concurrently.
    const bodyDiverged = Boolean(patch.content === undefined && sqlRow?.bodyRevision && sqlRow.bodyRevision !== currentBodyHash);
    if (!bodyDiverged) {
      const mergedFilePatch = sqlRow ? {
        status: sqlRow.status as UpdateWorkstreamInput['status'],
        autonomy: sqlRow.autonomy as UpdateWorkstreamInput['autonomy'],
        browserProfile: sqlRow.browserProfile, platforms: sqlRow.platforms,
        ...effPatch,
      } : effPatch;
      const nextMd = applyWorkstreamPatchMarkdown(entry.content, mergedFilePatch);
      try { this.deps.memory.writeProject(clean, nextMd); }
      catch (err) { console.warn('[kith] Workstream Markdown projection skipped:', err instanceof Error ? err.message : String(err)); }
    }

    const topicKey = 'ws:' + clean;
    if (wakeAt === null && timer) this.deps.proactive.cancelWakeup(topicKey);
    if (wakeAt) this.deps.proactive.scheduleWakeup({ topicKey, wakeAtIso: wakeAt,
      note: patch.waitReason?.trim() || timer?.note || fileRow.nextStep || '定时跟进' });
    this.invalidateSummaryCache();
    const updated = this.getWorkstream(clean);
    if (updated && updated.status !== prevStatus) {
      const workId = this.deps.workstreamRepo.getBySlug(clean)?.workId ?? sqlRow?.workId;
      this.deps.eventBus.emit('workstream.lifecycle', { action: 'updated', slug: updated.slug, workId, title: updated.title, status: updated.status });
    }
    return updated;
  }

  projectControlMarkdown(slug: string): void {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    const entry = this.deps.memory.getProjectEntry(clean);
    const sqlRow = this.deps.workstreamRepo.getBySlug(clean);
    if (!entry || !sqlRow) return;
    const currentBodyHash = workstreamBodyHash(entry.content);
    if (sqlRow.bodyRevision && sqlRow.bodyRevision !== currentBodyHash) return;
    const nextMd = applyWorkstreamPatchMarkdown(entry.content, {
      status: sqlRow.status as UpdateWorkstreamInput['status'],
      autonomy: sqlRow.autonomy as UpdateWorkstreamInput['autonomy'],
      waitFor: sqlRow.waitFor ?? '', waitReason: sqlRow.waitReason ?? '',
      browserProfile: sqlRow.browserProfile ?? '', platforms: sqlRow.platforms,
    });
    try { this.deps.memory.writeProject(clean, nextMd); }
    catch (err) { console.warn('[kith] Markdown projection deferred:', err instanceof Error ? err.message : String(err)); }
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
  }
}
