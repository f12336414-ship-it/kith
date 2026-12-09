import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { EventBusPort } from '../contracts/events.js';
import type {
  ArtifactStorePort,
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
  WorkstreamRecord,
} from '../contracts/runtime-types.js';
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
          if (ev.detail.startsWith('project:')) this.syncAllFromMemory();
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
      if (task.status !== 'queued' && task.status !== 'running') continue;
      try {
        const p = JSON.parse(task.payloadJson) as Record<string, unknown>;
        const raw = typeof p.project === 'string' ? p.project : typeof p.workstream === 'string' ? p.workstream : '';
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
    const legacyTasks = this.deps.tasks.listTasks(100);
    const allSkills = this.deps.skills.listSkills();
    const topics = this.deps.proactive.listState().topics;

    return entries
      .map((entry) => {
        const explicitTasks = (linkedBySlug.get(entry.slug.toLowerCase()) ?? [])
          .map((id) => linkedMap.get(id))
          .filter((t): t is NonNullable<typeof t> => Boolean(t));
        return buildWorkstreamRecord(entry, explicitTasks, legacyTasks, allSkills, topics, this.deps.artifacts);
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
    const legacyTasks = this.deps.tasks.listTasks(100);
    const allSkills = this.deps.skills.listSkills();
    const topics = this.deps.proactive.listState().topics;
    return buildWorkstreamRecord(entry, linkedTasks, legacyTasks, allSkills, topics, this.deps.artifacts);
  }

  createWorkstream(input: CreateWorkstreamInput): WorkstreamRecord {
    const title = input.title?.trim();
    if (!title) throw new Error('工作标题不能为空');

    const ascii = (input.slug || title)
      .toLowerCase()
      .replace(/\.md$/i, '')
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    let slug = ascii.length >= 2 ? ascii : `work-${randomUUID().slice(0, 6)}`;
    if (!input.slug && this.deps.memory.projectExists(slug)) {
      slug = `${slug}-${randomUUID().slice(0, 4)}`;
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
}
