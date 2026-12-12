import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { projectSlug } from '../kernel/project-slug.js';
import { workstreamScopeId } from '../contracts/context-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type {
  ArtifactStorePort,
  MessageRepo,
  ProactiveQueryPort,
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
import { serializeFrontmatter } from '../domain/memory/frontmatter.js';
import {
  STATUS_ORDER,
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
  tasks: TaskQueryPort;
  proactive: ProactiveQueryPort;
  skills: SkillLoaderPort;
  workstreamRepo: WorkstreamRepo;
  activity?: WorkstreamActivityTracker;
  messageRepo?: MessageRepo;
  eventBus?: EventBusPort;
}

export class WorkstreamService {
  private cachedSummary: string | null = null;
  private readonly unsubs: Array<() => void> = [];

  constructor(private readonly deps: WorkstreamServiceDeps) {
    if (deps.eventBus) {
      this.unsubs.push(
        deps.eventBus.on('memory.updated', (ev) => {
          this.invalidateSummaryCache();
          if (ev.detail.startsWith('project:') || ev.detail.startsWith('reverted ')) this.syncAllFromMemory();
        })
      );
      this.unsubs.push(deps.eventBus.on('task.updated', () => this.invalidateSummaryCache()));
    }
    this.syncAllFromMemory();
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
  }

  invalidateSummaryCache(): void {
    this.cachedSummary = null;
  }

  syncAllFromMemory(): void {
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

  listMonitorTargets(): Array<WorkstreamMetaRow & { isRunning: boolean }> {
    const rows = this.deps.workstreamRepo.list();
    if (rows.length === 0) return [];
    const activeSlugs = new Set<string>();
    for (const task of this.deps.tasks.listActiveTasks()) {
      if (task.scopeId?.startsWith('ws:')) activeSlugs.add(task.scopeId.slice(3));
      try {
        const p = JSON.parse(task.payloadJson) as Record<string, unknown>;
        const raw = typeof p.project === 'string' ? p.project : '';
        if (raw.trim()) activeSlugs.add(path.basename(raw.trim().replace(/\.md$/i, '')).toLowerCase());
      } catch {}
    }
    return rows
      .filter((r) => r.status === 'active' && r.autonomy !== 'manual' && Boolean(r.monitor))
      .map((r) => ({ ...r, isRunning: activeSlugs.has(r.slug.toLowerCase()) }));
  }

  listWorkstreams(): WorkstreamRecord[] {
    const entries = this.deps.memory.listProjectEntries();
    const linkedBySlug = this.deps.workstreamRepo.listTaskIdsBySlug();
    const allLinkedIds = [...new Set([...linkedBySlug.values()].flat())];
    const linkedMap = new Map(this.deps.tasks.listTasksByIds(allLinkedIds).map((t) => [t.id, t]));
    const allSkills = this.deps.skills.listSkills();
    const topics = this.deps.proactive.listState().topics;
    const scopeStats = new Map((this.deps.messageRepo?.listScopeStats?.() ?? []).map((s) => [s.scopeId, s.messageCount]));

    return entries
      .map((entry) => {
        const explicitTasks = (linkedBySlug.get(entry.slug.toLowerCase()) ?? [])
          .map((id) => linkedMap.get(id))
          .filter((t): t is NonNullable<typeof t> => Boolean(t));
        const ws = buildWorkstreamRecord(entry, explicitTasks, allSkills, topics, this.deps.artifacts);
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

    const linkedIds = this.deps.workstreamRepo.listTaskIds(entry.slug.toLowerCase(), 100);
    const linkedTasks = this.deps.tasks.listTasksByIds(linkedIds);
    const allSkills = this.deps.skills.listSkills();
    const topics = this.deps.proactive.listState().topics;
    const ws = buildWorkstreamRecord(entry, linkedTasks, allSkills, topics, this.deps.artifacts);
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
        status: r.status === 'done' ? 'ok' : r.status === 'failed' ? 'error' : r.status === 'waiting_approval' || r.status === 'needs_human_check' ? 'warn' : 'running',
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
    this.syncSingleFromMemory(slug);
    this.invalidateSummaryCache();
    return this.getWorkstream(slug)!;
  }

  updateWorkstream(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    if (!this.deps.memory.projectExists(clean)) return null;
    if (typeof patch.content === 'string') {
      this.deps.memory.writeProject(clean, patch.content);
      this.syncSingleFromMemory(clean);
      this.invalidateSummaryCache();
      return this.getWorkstream(clean);
    }
    const nextMd = applyWorkstreamPatchMarkdown(this.deps.memory.readProject(clean), patch);
    this.deps.memory.writeProject(clean, nextMd);
    if (patch.monitor !== undefined && !patch.monitor.trim()) this.deps.activity?.clearLastMonitor(clean);
    this.syncSingleFromMemory(clean);
    this.invalidateSummaryCache();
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
        status: r.status === 'done' ? 'ok' : r.status === 'failed' ? 'error' : r.status === 'waiting_approval' || r.status === 'needs_human_check' ? 'warn' : 'running',
        summary: r.receipt?.summary ? r.receipt.summary.replace(/\s+/g, ' ').slice(0, 140) : r.title,
        at: r.receipt?.finishedAt || r.updatedAt,
      };
    }
    return { ...ws, latestActivity: latest, chatMessageCount };
  }
}
