import type {
  ProactiveStateRecord,
  SkillSummary,
  UpdateWorkstreamInput,
  WorkstreamAutonomy,
  WorkstreamPhase,
  WorkstreamRecord,
  WorkstreamStatus,
} from '../contracts/runtime-types.js';
import type { TaskRecord } from '../contracts/types.js';
import type { ArtifactStorePort as ArtifactPort, ProjectMemoryEntry, WorkstreamMetaRow } from '../contracts/ports.js';
import { extractProjectSections, parseFrontmatter, serializeFrontmatter } from '../domain/memory/frontmatter.js';

const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'needs_human_check']);
export const VALID_STATUSES = new Set<WorkstreamStatus>(['active', 'paused', 'done', 'archived']);
export const VALID_AUTONOMY = new Set<WorkstreamAutonomy>(['full', 'draft', 'manual']);
export const STATUS_ORDER: Record<WorkstreamStatus, number> = { active: 0, paused: 1, done: 2, archived: 3 };

const STOP_WORDS = new Set([
  'ops', 'work', 'project', 'proj', 'task', 'plan', 'main', 'general',
  'default', 'test', 'dev', 'app', 'auto', 'bot', 'agent', 'ai', 'kith',
]);

export function splitCsv(raw?: string): string[] {
  return raw ? [...new Set(raw.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean))] : [];
}

export function extractKeywords(
  slug: string,
  platforms: string[],
  artifactDir: string | undefined,
  extra: string[]
): string[] {
  const out: string[] = [];
  const rawTokens = [...extra, ...platforms, ...(artifactDir ? artifactDir.split(/[\\/._-]+/) : []), ...slug.split(/[-_]+/)];
  for (const raw of rawTokens) {
    const token = raw.trim().toLowerCase();
    if (token.length >= 2 && !STOP_WORDS.has(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

export function matchesKeywords(text: string, keywords: string[]): boolean {
  if (!text || !keywords.length) return false;
  const lower = text.toLowerCase();
  return keywords.some((kw) =>
    /^[a-z0-9._-]+$/i.test(kw)
      ? new RegExp(`(?:^|[^a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i').test(lower)
      : lower.includes(kw)
  );
}

function parseTaskPayload(payloadJson: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payloadJson);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function matchesLegacyTaskKeywords(task: TaskRecord, payload: Record<string, unknown>, keywords: string[]): boolean {
  const skillText = Array.isArray(payload.skillIds) ? payload.skillIds.filter((s) => typeof s === 'string').join(' ') : '';
  return matchesKeywords(`${task.title} ${task.kind} ${skillText}`, keywords);
}

export function resolveWakeupForWorkstream(
  slug: string,
  keywords: string[],
  topics: ProactiveStateRecord[]
): WorkstreamRecord['nextWakeup'] {
  const matches: Array<{ topicKey: string; wakeAtIso: string; note: string }> = [];
  for (const t of topics) {
    if (!t.wakeWhen) continue;
    try {
      const parsed = JSON.parse(t.wakeWhen) as { note?: string; wakeAtIso?: string };
      const topicKey = t.signalKey.replace(/^topic:/, '');
      const hit = topicKey === `ws:${slug}` || topicKey === slug || matchesKeywords(`${topicKey} ${parsed.note ?? ''}`, keywords);
      if (parsed.wakeAtIso && hit) matches.push({ topicKey, wakeAtIso: parsed.wakeAtIso, note: parsed.note ?? '' });
    } catch {
      // Ignore malformed wakeup payload.
    }
  }
  return matches.sort((a, b) => a.wakeAtIso.localeCompare(b.wakeAtIso))[0] ?? null;
}

export function applyWorkstreamPatchMarkdown(rawContent: string, patch: UpdateWorkstreamInput): string {
  const parsed = parseFrontmatter(rawContent);
  const meta = { ...parsed.meta };
  if (patch.status && VALID_STATUSES.has(patch.status)) meta.status = patch.status;
  if (patch.autonomy && VALID_AUTONOMY.has(patch.autonomy)) meta.autonomy = patch.autonomy;
  if (patch.waitFor !== undefined) meta.waitFor = patch.waitFor.trim();
  if (patch.waitReason !== undefined) meta.waitReason = patch.waitReason.trim();
  if (patch.platforms !== undefined) meta.platform = patch.platforms.map((s) => s.trim()).filter(Boolean).join(', ');
  if (patch.cadence !== undefined) meta.cadence = patch.cadence.trim();
  if (patch.artifactDir !== undefined) meta.artifactDir = patch.artifactDir.trim();
  if (patch.monitor !== undefined) meta.monitor = patch.monitor.trim();
  if (typeof patch.monitorIntervalSec === 'number' && Number.isFinite(patch.monitorIntervalSec)) {
    meta.monitorIntervalSec = String(Math.max(60, Math.round(patch.monitorIntervalSec)));
  }
  if (typeof patch.monitorNetwork === 'boolean') {
    meta.monitorNetwork = patch.monitorNetwork ? 'true' : 'false';
  }
  if (typeof patch.maxTurnsPerBurst === 'number' && Number.isFinite(patch.maxTurnsPerBurst)) {
    meta.maxTurnsPerBurst = String(Math.min(20, Math.max(1, Math.round(patch.maxTurnsPerBurst))));
  }
  let body = parsed.body.replace(/^\r?\n+/, '');
  if (patch.title?.trim() && /^#\s+.+/m.test(body)) body = body.replace(/^#\s+.+/m, `# ${patch.title.trim()}`);
  return `${serializeFrontmatter(meta, parsed.order)}${body}`;
}

export function extractWorkstreamMetaRow(entry: ProjectMemoryEntry): WorkstreamMetaRow {
  const { meta, body } = parseFrontmatter(entry.content);
  const rawStatus = (meta.status ?? 'active').toLowerCase() as WorkstreamStatus;
  const status: WorkstreamStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'active';
  const rawAutonomy = (meta.autonomy ?? 'full').toLowerCase() as WorkstreamAutonomy;
  const autonomy: WorkstreamAutonomy = VALID_AUTONOMY.has(rawAutonomy) ? rawAutonomy : 'full';
  const rawInt = Number.parseInt(meta.monitorIntervalSec ?? '', 10);
  const rawBurst = Number.parseInt(meta.maxTurnsPerBurst ?? '', 10);
  const platforms = splitCsv(meta.platform || meta.platforms);
  const skillIds = splitCsv(meta.skillIds);
  const artifactDir = meta.artifactDir?.trim() || undefined;
  const keywords = extractKeywords(entry.slug, platforms, artifactDir, splitCsv(meta.keywords));
  const { title } = extractProjectSections(body, entry.slug);

  return {
    slug: entry.slug,
    title,
    status,
    autonomy,
    waitFor: meta.waitFor?.trim() || undefined,
    waitReason: meta.waitReason?.trim() || undefined,
    monitor: meta.monitor?.trim() || undefined,
    monitorIntervalSec: Number.isFinite(rawInt) ? Math.max(60, rawInt) : 300,
    monitorNetwork: (meta.monitorNetwork ?? '').trim().toLowerCase() === 'true',
    maxTurnsPerBurst: Number.isFinite(rawBurst) ? Math.min(20, Math.max(1, rawBurst)) : 8,
    platforms,
    cadence: meta.cadence?.trim() ?? '',
    artifactDir,
    skillIds,
    keywords,
    updatedAt: entry.updatedAt,
  };
}

export function buildWorkstreamRecord(
  entry: ProjectMemoryEntry,
  linkedTasks: TaskRecord[],
  legacyCandidates: TaskRecord[],
  allSkills: SkillSummary[],
  topics: ProactiveStateRecord[],
  artifacts: ArtifactPort
): WorkstreamRecord {
  const row = extractWorkstreamMetaRow(entry);
  const { body } = parseFrontmatter(entry.content);
  const { title, focus, progress, nextStep } = extractProjectSections(body, entry.slug);
  const status = row.status as WorkstreamStatus;
  const autonomy = row.autonomy as WorkstreamAutonomy;

  const byId = new Map<string, TaskRecord>();
  for (const t of linkedTasks) byId.set(t.id, t);
  for (const task of legacyCandidates) {
    if (byId.has(task.id)) continue;
    const payload = parseTaskPayload(task.payloadJson);
    const explicit = typeof payload.project === 'string' ? payload.project : typeof payload.workstream === 'string' ? payload.workstream : '';
    if (explicit.trim()) {
      if (explicit.trim().replace(/\.md$/i, '').toLowerCase() === row.slug.toLowerCase()) byId.set(task.id, task);
      continue;
    }
    if (matchesLegacyTaskKeywords(task, payload, row.keywords)) byId.set(task.id, task);
  }
  const matchedTasks = [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const nextWakeup = resolveWakeupForWorkstream(row.slug, row.keywords, topics);
  const phase: WorkstreamPhase =
    status === 'done' || status === 'archived'
      ? 'done'
      : matchedTasks.some((t) => t.status === 'queued' || t.status === 'running')
        ? 'running'
        : row.waitFor === 'user'
          ? 'waiting_user'
          : row.waitFor === 'circuit_open'
            ? 'circuit_open'
            : row.waitFor || nextWakeup
              ? 'waiting_event'
              : 'ready';
  const latestRunAt = matchedTasks[0]?.updatedAt ?? '';

  return {
    slug: row.slug,
    title,
    status,
    autonomy,
    phase,
    waitFor: row.waitFor,
    waitReason: row.waitReason,
    monitor: row.monitor,
    monitorIntervalSec: row.monitorIntervalSec,
    monitorNetwork: row.monitorNetwork,
    maxTurnsPerBurst: row.maxTurnsPerBurst,
    platforms: row.platforms,
    cadence: row.cadence,
    focus,
    progress,
    nextStep,
    artifactDir: row.artifactDir,
    skillIds: row.skillIds,
    keywords: row.keywords,
    rawContent: entry.content,
    updatedAt: latestRunAt > entry.updatedAt ? latestRunAt : entry.updatedAt,
    activeRunCount: matchedTasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)).length,
    failedRunCount: matchedTasks.filter((t) => t.status === 'failed').length,
    totalRunCount: matchedTasks.length,
    recentRuns: matchedTasks.slice(0, 15),
    artifacts: artifacts.listScopedArtifacts({
      explicitDir: row.artifactDir,
      matchTokens: [row.slug, ...row.keywords.filter((k) => k.length >= 3)],
      extraRelPaths: matchedTasks.map((t) => t.receipt?.artifactPath).filter((p): p is string => Boolean(p)),
      limit: 30,
    }),
    skills: allSkills.filter(
      (s) => row.skillIds.includes(s.id) || matchesKeywords(`${s.id} ${s.name} ${s.scope} ${s.description}`, row.keywords)
    ),
    nextWakeup,
  };
}
