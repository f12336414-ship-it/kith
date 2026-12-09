import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SkillLoaderPort } from '../contracts/ports.js';
import type {
  CreateWorkstreamInput, ProactiveStateRecord, SkillSummary, UpdateWorkstreamInput,
  WorkstreamArtifact, WorkstreamAutonomy, WorkstreamPhase, WorkstreamRecord, WorkstreamStatus,
} from '../contracts/runtime-types.js';
import type { TaskRecord } from '../contracts/types.js';
import { MemoryService } from '../domain/memory/memory-service.js';
import { ProactiveEngine } from './proactive.js';
import { TaskStoreService } from './task-store-service.js';

const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'needs_human_check']);
const VALID_STATUSES = new Set<WorkstreamStatus>(['active', 'paused', 'done', 'archived']);
const VALID_AUTONOMY = new Set<WorkstreamAutonomy>(['full', 'draft', 'manual']);
const STATUS_ORDER: Record<WorkstreamStatus, number> = { active: 0, paused: 1, done: 2, archived: 3 };
const STOP_WORDS = new Set(['ops', 'work', 'project', 'proj', 'task', 'plan', 'main', 'general', 'default', 'test', 'dev', 'app', 'auto', 'bot', 'agent', 'ai', 'kith']);
const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const DOC_EXTS = new Set(['.md', '.txt', '.json', '.log', '.csv', '.yml', '.yaml', '.html']);

function splitCsv(raw?: string): string[] {
  return raw ? [...new Set(raw.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean))] : [];
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; order: string[]; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) return { meta: {}, order: [], body: raw };
  const meta: Record<string, string> = {};
  const order: string[] = [];
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    if (!(kv[1] in meta)) order.push(kv[1]);
    meta[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return { meta, order, body: raw.slice(m[0].length) };
}

function serializeFrontmatter(meta: Record<string, string>, order: string[]): string {
  const keys = [...new Set([...order, ...Object.keys(meta)])].filter((k) => meta[k] !== undefined && meta[k] !== '');
  return keys.length ? `---\n${keys.map((k) => `${k}: ${meta[k]}`).join('\n')}\n---\n\n` : '';
}

function extractSections(body: string, fallbackTitle: string) {
  let title = fallbackTitle;
  let headingFound = false;
  let bucket: 'focus' | 'progress' | 'next' | 'other' = 'other';
  const buckets = { focus: [] as string[], progress: [] as string[], next: [] as string[] };
  const fallback: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!headingFound && /^#\s+(.+)$/.test(line)) { title = line.replace(/^#\s+/, '').trim() || fallbackTitle; headingFound = true; continue; }
    if (/^##\s+/.test(line)) {
      const h = line.replace(/^##\s+/, '').trim();
      bucket = /目标|定位|当前阶段重点|阶段重点|重点|简介|概述|背景|goal|focus|objective|overview/i.test(h) ? 'focus'
        : /当前进展|进展|已完成|近期产出|里程碑|progress|status|updates|done/i.test(h) ? 'progress'
        : /下一步|待办|计划|后续|next|todo|upcoming|action/i.test(h) ? 'next' : 'other';
      continue;
    }
    if (!line || line === '---' || line.startsWith('#')) continue;
    const cleaned = line.replace(/^[-*]\s+|\*\*|`/g, '').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    fallback.push(cleaned);
    if (bucket !== 'other') buckets[bucket].push(cleaned);
  }
  return {
    title,
    focus: (buckets.focus[0] || fallback[0] || '').slice(0, 180),
    progress: buckets.progress.slice(0, 3).map((s) => s.slice(0, 120)),
    nextStep: (buckets.next[0] || '').slice(0, 180),
  };
}

function extractKeywords(slug: string, platforms: string[], artifactDir: string | undefined, extra: string[]): string[] {
  const out: string[] = [];
  for (const raw of [...extra, ...platforms, ...(artifactDir ? artifactDir.split(/[\\/._-]+/) : []), ...slug.split(/[-_]+/)]) {
    const t = raw.trim().toLowerCase();
    if (t.length >= 2 && !STOP_WORDS.has(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

function matchesKeywords(text: string, keywords: string[]): boolean {
  if (!text || !keywords.length) return false;
  const lower = text.toLowerCase();
  return keywords.some((kw) => /^[a-z0-9._-]+$/i.test(kw)
    ? new RegExp(`(?:^|[^a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i').test(lower)
    : lower.includes(kw));
}

function parseTaskPayload(payloadJson: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payloadJson);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
}

export class WorkstreamService {
  private readonly projectsDir: string;
  private readonly artifactsDir: string;

  constructor(
    private readonly workspaceDir: string,
    private readonly memory: MemoryService,
    private readonly tasks: TaskStoreService,
    private readonly proactive: ProactiveEngine,
    private readonly skills: SkillLoaderPort
  ) {
    this.projectsDir = path.join(workspaceDir, 'memory', 'projects');
    this.artifactsDir = path.join(workspaceDir, 'artifacts');
  }

  listWorkstreams(): WorkstreamRecord[] {
    const allTasks = this.tasks.listTasks(100);
    const allSkills = this.skills.listSkills();
    const topics = this.proactive.listState().topics;
    return this.memory.listProjects()
      .map((file) => this.buildRecord(file, allTasks, allSkills, topics))
      .sort((a, b) => (STATUS_ORDER[a.status] - STATUS_ORDER[b.status])
        || ((a.activeRunCount > 0 ? 0 : 1) - (b.activeRunCount > 0 ? 0 : 1))
        || b.updatedAt.localeCompare(a.updatedAt));
  }

  getWorkstream(slug: string): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    return this.listWorkstreams().find((w) => w.slug === clean) ?? null;
  }

  createWorkstream(input: CreateWorkstreamInput): WorkstreamRecord {
    const title = input.title?.trim();
    if (!title) throw new Error('工作标题不能为空');
    const ascii = (input.slug || title).toLowerCase().replace(/\.md$/i, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    let slug = ascii.length >= 2 ? ascii : `work-${randomUUID().slice(0, 6)}`;
    if (!input.slug && fs.existsSync(path.join(this.projectsDir, `${slug}.md`))) slug = `${slug}-${randomUUID().slice(0, 4)}`;

    const meta: Record<string, string> = { status: 'active', autonomy: input.autonomy && VALID_AUTONOMY.has(input.autonomy) ? input.autonomy : 'full' };
    const platforms = (input.platforms ?? []).map((s) => s.trim()).filter(Boolean);
    if (platforms.length) meta.platform = platforms.join(', ');
    if (input.cadence?.trim()) meta.cadence = input.cadence.trim();
    if (input.artifactDir?.trim()) meta.artifactDir = input.artifactDir.trim();
    if (input.monitor?.trim()) meta.monitor = input.monitor.trim();
    if (typeof input.monitorIntervalSec === 'number' && Number.isFinite(input.monitorIntervalSec)) meta.monitorIntervalSec = String(Math.max(60, Math.round(input.monitorIntervalSec)));
    if (typeof input.maxTurnsPerBurst === 'number' && Number.isFinite(input.maxTurnsPerBurst)) meta.maxTurnsPerBurst = String(Math.min(20, Math.max(1, Math.round(input.maxTurnsPerBurst))));

    const body = `# ${title}\n\n## 目标与定位\n${input.goal?.trim() || '- 待补充长期目标与交付标准。'}\n\n## 当前进展\n- 已创建长期工作档案，等待启动。\n\n## 下一步\n${input.nextStep?.trim() || '1. 在对话中推进首个阶段目标。'}\n`;
    this.memory.writeProject(slug, `${serializeFrontmatter(meta, ['status', 'autonomy', 'platform', 'cadence', 'artifactDir', 'monitor', 'monitorIntervalSec', 'maxTurnsPerBurst'])}${body}`);
    return this.getWorkstream(slug)!;
  }

  updateWorkstream(slug: string, patch: UpdateWorkstreamInput): WorkstreamRecord | null {
    const clean = path.basename(slug.replace(/\.md$/i, ''));
    const filePath = path.join(this.projectsDir, `${clean}.md`);
    if (!fs.existsSync(filePath)) return null;
    if (typeof patch.content === 'string') { this.memory.writeProject(clean, patch.content); return this.getWorkstream(clean); }

    const parsed = parseFrontmatter(fs.readFileSync(filePath, 'utf8'));
    const meta = { ...parsed.meta };
    if (patch.status && VALID_STATUSES.has(patch.status)) meta.status = patch.status;
    if (patch.autonomy && VALID_AUTONOMY.has(patch.autonomy)) meta.autonomy = patch.autonomy;
    if (patch.waitFor !== undefined) meta.waitFor = patch.waitFor.trim();
    if (patch.waitReason !== undefined) meta.waitReason = patch.waitReason.trim();
    if (patch.platforms !== undefined) meta.platform = patch.platforms.map((s) => s.trim()).filter(Boolean).join(', ');
    if (patch.cadence !== undefined) meta.cadence = patch.cadence.trim();
    if (patch.artifactDir !== undefined) meta.artifactDir = patch.artifactDir.trim();
    if (patch.monitor !== undefined) meta.monitor = patch.monitor.trim();
    if (typeof patch.monitorIntervalSec === 'number' && Number.isFinite(patch.monitorIntervalSec)) meta.monitorIntervalSec = String(Math.max(60, Math.round(patch.monitorIntervalSec)));
    if (typeof patch.maxTurnsPerBurst === 'number' && Number.isFinite(patch.maxTurnsPerBurst)) meta.maxTurnsPerBurst = String(Math.min(20, Math.max(1, Math.round(patch.maxTurnsPerBurst))));
    let body = parsed.body.replace(/^\r?\n+/, '');
    if (patch.title?.trim() && /^#\s+.+/m.test(body)) body = body.replace(/^#\s+.+/m, `# ${patch.title.trim()}`);
    this.memory.writeProject(clean, `${serializeFrontmatter(meta, parsed.order)}${body}`);
    return this.getWorkstream(clean);
  }

  readArtifactBinary(relPath: string): { contentType: string; data: Buffer } | null {
    const candidate = path.resolve(this.workspaceDir, relPath.replace(/\\/g, '/').replace(/^\/+/, ''));
    const root = path.resolve(this.artifactsDir);
    if (!candidate.startsWith(root + path.sep) || !fs.existsSync(candidate)) return null;
    const st = fs.statSync(candidate);
    const mime = st.isFile() && st.size <= 10 * 1024 * 1024 ? IMAGE_MIME[path.extname(candidate).toLowerCase()] : undefined;
    return mime ? { contentType: mime, data: fs.readFileSync(candidate) } : null;
  }

  formatActiveSummary(): string {
    const active = this.listWorkstreams().filter((w) => w.status === 'active');
    if (!active.length) return 'none';
    return active.slice(0, 8).map((w) => `${w.slug}: ${w.title} [${w.status}${w.nextStep ? `, next: ${w.nextStep.slice(0, 60)}` : ''}]`).join('; ');
  }

  private buildRecord(file: string, allTasks: TaskRecord[], allSkills: SkillSummary[], topics: ProactiveStateRecord[]): WorkstreamRecord {
    const slug = file.replace(/\.md$/i, '');
    const fullPath = path.join(this.projectsDir, file);
    const rawContent = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
    const fileMtime = fs.existsSync(fullPath) ? fs.statSync(fullPath).mtime.toISOString() : new Date(0).toISOString();
    const { meta, body } = parseFrontmatter(rawContent);
    const rawStatus = (meta.status ?? 'active').toLowerCase() as WorkstreamStatus;
    const status: WorkstreamStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'active';
    const rawAutonomy = (meta.autonomy ?? 'full').toLowerCase() as WorkstreamAutonomy;
    const autonomy: WorkstreamAutonomy = VALID_AUTONOMY.has(rawAutonomy) ? rawAutonomy : 'full';
    const waitFor = meta.waitFor?.trim() || undefined;
    const waitReason = meta.waitReason?.trim() || undefined;
    const monitor = meta.monitor?.trim() || undefined;
    const rawInt = Number.parseInt(meta.monitorIntervalSec ?? '', 10);
    const monitorIntervalSec = Number.isFinite(rawInt) ? Math.max(60, rawInt) : 300;
    const rawBurst = Number.parseInt(meta.maxTurnsPerBurst ?? '', 10);
    const maxTurnsPerBurst = Number.isFinite(rawBurst) ? Math.min(20, Math.max(1, rawBurst)) : 8;
    const platforms = splitCsv(meta.platform || meta.platforms);
    const skillIds = splitCsv(meta.skillIds);
    const artifactDir = meta.artifactDir?.trim() || undefined;
    const keywords = extractKeywords(slug, platforms, artifactDir, splitCsv(meta.keywords));
    const { title, focus, progress, nextStep } = extractSections(body, slug);

    const matchedTasks = allTasks.filter((t) => {
      const p = parseTaskPayload(t.payloadJson);
      const explicit = typeof p.project === 'string' ? p.project : (typeof p.workstream === 'string' ? p.workstream : '');
      if (explicit.trim()) return explicit.trim().replace(/\.md$/i, '').toLowerCase() === slug.toLowerCase();
      const skillText = Array.isArray(p.skillIds) ? p.skillIds.filter((s) => typeof s === 'string').join(' ') : '';
      return matchesKeywords(`${t.title} ${t.kind} ${skillText}`, keywords);
    });
    const nextWakeup = this.resolveWakeup(slug, keywords, topics);
    const phase: WorkstreamPhase = (status === 'done' || status === 'archived') ? 'done'
      : matchedTasks.some((t) => t.status === 'queued' || t.status === 'running') ? 'running'
      : waitFor === 'user' ? 'waiting_user'
      : waitFor === 'circuit_open' ? 'circuit_open'
      : (waitFor || nextWakeup) ? 'waiting_event' : 'ready';
    const latestRunAt = matchedTasks[0]?.updatedAt ?? '';
    return {
      slug, title, status, autonomy, phase, waitFor, waitReason, monitor, monitorIntervalSec, maxTurnsPerBurst,
      platforms, cadence: meta.cadence?.trim() ?? '', focus, progress, nextStep, artifactDir, skillIds, keywords, rawContent,
      updatedAt: latestRunAt > fileMtime ? latestRunAt : fileMtime,
      activeRunCount: matchedTasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length,
      failedRunCount: matchedTasks.filter((t) => t.status === 'failed').length,
      totalRunCount: matchedTasks.length, recentRuns: matchedTasks.slice(0, 15),
      artifacts: this.resolveArtifacts(slug, keywords, matchedTasks, artifactDir),
      skills: allSkills.filter((s) => skillIds.includes(s.id) || matchesKeywords(`${s.id} ${s.name} ${s.scope} ${s.description}`, keywords)),
      nextWakeup,
    };
  }

  private resolveArtifacts(slug: string, keywords: string[], matchedTasks: TaskRecord[], explicitDir?: string): WorkstreamArtifact[] {
    const seen = new Map<string, WorkstreamArtifact & { mtimeMs: number }>();
    const root = path.resolve(this.artifactsDir);
    const addFile = (fullPath: string) => {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) return;
      const relPath = path.relative(this.workspaceDir, fullPath).split(path.sep).join('/');
      if (seen.has(relPath)) return;
      const ext = path.extname(fullPath).toLowerCase();
      seen.set(relPath, {
        name: path.basename(fullPath), relPath, sizeBytes: st.size, updatedAt: st.mtime.toISOString(), mtimeMs: st.mtimeMs,
        kind: IMAGE_MIME[ext] ? 'image' : DOC_EXTS.has(ext) ? 'doc' : 'file',
      });
    };
    const scanDir = (dir: string, depth: number) => {
      if (depth > 2 || !fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) scanDir(p, depth + 1); else if (e.isFile()) addFile(p);
      }
    };
    if (explicitDir) {
      const target = path.resolve(root, explicitDir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^artifacts\//, ''));
      if ((target === root || target.startsWith(root + path.sep)) && fs.existsSync(target) && fs.statSync(target).isDirectory()) scanDir(target, 0);
    } else if (fs.existsSync(root)) {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory() || /^\d{4}-\d{2}$/.test(e.name)) continue;
        const d = e.name.toLowerCase();
        if (d === slug.toLowerCase() || keywords.some((k) => k.length >= 3 && (d.includes(k) || k.includes(d)))) scanDir(path.join(root, e.name), 0);
      }
    }
    for (const t of matchedTasks) {
      if (!t.receipt?.artifactPath) continue;
      const full = path.resolve(this.workspaceDir, t.receipt.artifactPath);
      if (full.startsWith(root + path.sep) && fs.existsSync(full)) addFile(full);
    }
    return [...seen.values()].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 30).map(({ mtimeMs: _m, ...rest }) => rest);
  }

  private resolveWakeup(slug: string, keywords: string[], topics: ProactiveStateRecord[]): WorkstreamRecord['nextWakeup'] {
    const matches: Array<{ topicKey: string; wakeAtIso: string; note: string }> = [];
    for (const t of topics) {
      if (!t.wakeWhen) continue;
      try {
        const parsed = JSON.parse(t.wakeWhen) as { note?: string; wakeAtIso?: string };
        const topicKey = t.signalKey.replace(/^topic:/, '');
        if (parsed.wakeAtIso && (topicKey === `ws:${slug}` || topicKey === slug || matchesKeywords(`${topicKey} ${parsed.note ?? ''}`, keywords))) {
          matches.push({ topicKey, wakeAtIso: parsed.wakeAtIso, note: parsed.note ?? '' });
        }
      } catch {}
    }
    return matches.sort((a, b) => a.wakeAtIso.localeCompare(b.wakeAtIso))[0] ?? null;
  }
}
