import { profileName } from './platform-catalog.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { projectSlug } from '../kernel/project-slug.js';
import { parseWorkstreamScopeSlug, workstreamScopeId } from '../contracts/context-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type {
  ArtifactStorePort,
  MessageRepo,
  ProactivePort,
  ProjectMemoryPort,
  SkillLoaderPort,
  TaskQueryPort,
  WorkstreamMetaRow,
  WorkstreamRepo,
} from '../contracts/ports.js';
import type {
  CreateWorkstreamInput,
  UpdateWorkstreamInput,
  WorkstreamActivityItem,
  WorkstreamDetailRecord,
  WorkstreamRecord,
} from '../contracts/runtime-types.js';
import { WorkstreamActivityTracker } from './workstream-activity.js';
import type { WorkstreamContext } from './workstream-context.js';
import { serializeFrontmatter } from '../domain/memory/frontmatter.js';
import {
  documentRevision, STATUS_ORDER,
  VALID_AUTONOMY,
  applyWorkstreamPatchMarkdown,
  buildWorkstreamRecord,
  extractWorkstreamMetaRow,
} from './workstream-mapper.js';

const CREATE_FRONTMATTER_ORDER = [
  'status', 'autonomy', 'platform', 'cadence',
  'artifactDir', 'monitor', 'monitorIntervalSec', 'monitorNetwork', 'maxTurnsPerBurst',
];

export interface WorkstreamServiceDeps {
  memory: ProjectMemoryPort;
  artifacts: ArtifactStorePort;
  tasks: Pick<TaskQueryPort, 'listActiveTasks'>;
  proactive: Pick<ProactivePort, 'listState'>;
  skills: SkillLoaderPort;
  workstreamRepo: WorkstreamRepo;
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
    return { ...extractWorkstreamMetaRow(entry), recentRuns };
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
        id: `hist-${r.id}`,
        slug: ws.slug,
        kind: r.receipt ? 'receipt' : 'task_status',
        taskId: r.id,
        status: historicalStatus(r),
        summary: r.receipt?.summary ? r.receipt.summary.slice(0, 180) : `[${r.status}] ${r.title}`,
        detail: r.receipt?.artifactPath,
        at: r.receipt?.finishedAt || r.updatedAt,
      }));
    const activity = [...live, ...historical].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50);
    return {
      workstream: ws,
      scopeId,
      chatMessages,
      scopeSummary: scopeCtx?.summaryText || undefined,
      scopeSummaryUpdatedAt: scopeCtx?.updatedAt,
      activity,
      lastMonitor: ws.monitor ? (this.deps.activity?.getLastMonitor(ws.slug) ?? null) : null,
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

    const meta: Record<string, string> = {
      status: 'active',
      autonomy: input.autonomy && VALID_AUTONOMY.has(input.autonomy) ? input.autonomy : 'full',
    };
    const platforms = (input.platforms ?? []).map((s) => s.trim()).filter(Boolean);
    if (platforms.length) meta.platform = platforms.join(', ');
    if (input.browserProfile) meta.browserProfile = profileName(input.browserProfile);
    if (input.cadence?.trim()) meta.cadence = input.cadence.trim();
    if (input.artifactDir?.trim()) meta.artifactDir = input.artifactDir.trim();
    if (input.monitor?.trim()) meta.monitor = input.monitor.trim();
    if (typeof input.monitorIntervalSec === 'number' && Number.isFinite(input.monitorIntervalSec)) {
      meta.monitorIntervalSec = String(Math.max(60, Math.round(input.monitorIntervalSec)));
    }
    if (typeof input.monitorNetwork === 'boolean') {
      meta.monitorNetwork = input.monitorNetwork ? 'true' : 'false';
    }
    if (typeof input.maxTurnsPerBurst === 'number' && Number.isFinite(input.maxTurnsPerBurst)) {
      meta.maxTurnsPerBurst = String(Math.min(20, Math.max(1, Math.round(input.maxTurnsPerBurst))));
    }

    const goal = input.goal?.trim() || '- 待补充长期目标与交付标准。';
    const next = input.nextStep?.trim() || '1. 在对话中推进首个阶段目标。';
    const body = `# ${title}\n\n## 目标与定位\n${goal}\n\n## 当前进展\n- 已创建长期工作档案，等待启动。\n\n## 下一步\n${next}\n`;
    this.deps.memory.writeProject(slug, `${serializeFrontmatter(meta, CREATE_FRONTMATTER_ORDER)}${body}`);
    return this.getWorkstream(slug)!;
  }

  updateWorkstream(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    const entry = this.deps.memory.getProjectEntry(clean);
    if (!entry) return null;
    if (patch.revision !== undefined && patch.revision !== documentRevision(entry)) {
      throw Object.assign(new Error('工位已有新进度，请刷新后再保存'), { code: 'STALE_WORKSTREAM' });
    }
    const nextMd = applyWorkstreamPatchMarkdown(entry.content, patch);
    this.deps.memory.writeProject(clean, nextMd);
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
    if (entry) this.deps.workstreamRepo.upsert(extractWorkstreamMetaRow(entry));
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
        status: historicalStatus(r),
        summary: r.receipt?.summary ? r.receipt.summary.replace(/\s+/g, ' ').slice(0, 140) : r.title,
        at: r.receipt?.finishedAt || r.updatedAt,
      };
    }
    return { ...ws, latestActivity: latest, chatMessageCount };
  }
}

function historicalStatus(run: WorkstreamRecord['recentRuns'][number]): WorkstreamActivityItem['status'] {
  if (run.receipt?.platformIssues?.length || run.status === 'failed') return 'error';
  if (run.status === 'done') return 'ok';
  return run.status === 'waiting_approval' || run.status === 'needs_human_check' || run.status === 'cancelled' ? 'warn' : 'running';
}
