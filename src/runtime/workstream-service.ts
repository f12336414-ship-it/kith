import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { EventBusPort } from '../contracts/events.js';
import type {
  ArtifactStorePort,
  ProactiveQueryPort,
  ProjectMemoryPort,
  SkillLoaderPort,
  TaskQueryPort,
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
} from './workstream-mapper.js';

const CREATE_FRONTMATTER_ORDER = [
  'status', 'autonomy', 'platform', 'cadence',
  'artifactDir', 'monitor', 'monitorIntervalSec', 'maxTurnsPerBurst',
];

export class WorkstreamService {
  private cachedSummary: string | null = null;
  private readonly unsubMemory?: () => void;

  constructor(
    private readonly memory: ProjectMemoryPort,
    private readonly artifacts: ArtifactStorePort,
    private readonly tasks: TaskQueryPort,
    private readonly proactive: ProactiveQueryPort,
    private readonly skills: SkillLoaderPort,
    eventBus?: EventBusPort
  ) {
    this.unsubMemory = eventBus?.on('memory.updated', () => this.invalidateSummaryCache());
  }

  dispose(): void {
    this.unsubMemory?.();
  }

  invalidateSummaryCache(): void {
    this.cachedSummary = null;
  }

  listWorkstreams(): WorkstreamRecord[] {
    const allTasks = this.tasks.listTasks(100);
    const allSkills = this.skills.listSkills();
    const topics = this.proactive.listState().topics;
    return this.memory
      .listProjectEntries()
      .map((entry) => buildWorkstreamRecord(entry, allTasks, allSkills, topics, this.artifacts))
      .sort(
        (a, b) =>
          STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
          (a.activeRunCount > 0 ? 0 : 1) - (b.activeRunCount > 0 ? 0 : 1) ||
          b.updatedAt.localeCompare(a.updatedAt)
      );
  }

  getWorkstream(slug: string): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    return this.listWorkstreams().find((w) => w.slug === clean) ?? null;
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
    if (!input.slug && this.memory.projectExists(slug)) {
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
    if (typeof input.maxTurnsPerBurst === 'number' && Number.isFinite(input.maxTurnsPerBurst)) {
      meta.maxTurnsPerBurst = String(Math.min(20, Math.max(1, Math.round(input.maxTurnsPerBurst))));
    }

    const goal = input.goal?.trim() || '- 待补充长期目标与交付标准。';
    const next = input.nextStep?.trim() || '1. 在对话中推进首个阶段目标。';
    const body = `# ${title}\n\n## 目标与定位\n${goal}\n\n## 当前进展\n- 已创建长期工作档案，等待启动。\n\n## 下一步\n${next}\n`;
    this.memory.writeProject(slug, `${serializeFrontmatter(meta, CREATE_FRONTMATTER_ORDER)}${body}`);
    this.invalidateSummaryCache();
    return this.getWorkstream(slug)!;
  }

  updateWorkstream(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    if (!this.memory.projectExists(clean)) return null;
    if (typeof patch.content === 'string') {
      this.memory.writeProject(clean, patch.content);
      this.invalidateSummaryCache();
      return this.getWorkstream(clean);
    }
    const nextMd = applyWorkstreamPatchMarkdown(this.memory.readProject(clean), patch);
    this.memory.writeProject(clean, nextMd);
    this.invalidateSummaryCache();
    return this.getWorkstream(clean);
  }

  formatActiveSummary(): string {
    if (this.cachedSummary !== null) return this.cachedSummary;
    const active = this.listWorkstreams().filter((w) => w.status === 'active');
    const summary = active.length
      ? active
          .slice(0, 8)
          .map((w) => `${w.slug}: ${w.title} [${w.status}${w.nextStep ? `, next: ${w.nextStep.slice(0, 60)}` : ''}]`)
          .join('; ')
      : 'none';
    this.cachedSummary = summary;
    return summary;
  }
}
