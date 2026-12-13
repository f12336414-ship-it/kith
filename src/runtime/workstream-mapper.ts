import { profileName } from './platform-catalog.js';
import { createHash } from 'node:crypto';
import type {
  ProactiveStateRecord,
  SkillSummary,
  UpdateWorkstreamInput,
  WorkstreamAutonomy,
  WorkstreamPhase,
  WorkstreamRecord,
  WorkstreamStatus,
} from '../contracts/runtime-types.js';
import type { ArtifactStorePort as ArtifactPort, ProjectMemoryEntry, WorkstreamMetaRow, WorkstreamRuns } from '../contracts/ports.js';
import { extractProjectSections, parseFrontmatter, serializeFrontmatter } from '../domain/memory/frontmatter.js';

const VALID_STATUSES = new Set<WorkstreamStatus>(['active', 'paused', 'done', 'archived']);
export const VALID_AUTONOMY = new Set<WorkstreamAutonomy>(['full', 'draft', 'manual']);
export const STATUS_ORDER: Record<WorkstreamStatus, number> = { active: 0, paused: 1, done: 2, archived: 3 };

const STOP_WORDS = new Set([
  'ops', 'work', 'project', 'proj', 'task', 'plan', 'main', 'general',
  'default', 'test', 'dev', 'app', 'auto', 'bot', 'agent', 'ai', 'kith',
]);

function splitCsv(raw?: string): string[] {
  return raw ? [...new Set(raw.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean))] : [];
}

function extractKeywords(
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

function matchesKeywords(text: string, keywords: string[]): boolean {
  if (!text || !keywords.length) return false;
  const lower = text.toLowerCase();
  return keywords.some((kw) =>
    /^[a-z0-9._-]+$/i.test(kw)
      ? new RegExp(`(?:^|[^a-z0-9])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i').test(lower)
      : lower.includes(kw)
  );
}

function resolveWakeupForWorkstream(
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

export function documentRevision(entry: ProjectMemoryEntry): string {
  return createHash('sha256').update(entry.updatedAt).update(entry.content).digest('hex');
}

export function applyWorkstreamPatchMarkdown(rawContent: string, patch: UpdateWorkstreamInput): string {
  const parsed = parseFrontmatter(rawContent);
  const meta = { ...parsed.meta };
  if (patch.status && VALID_STATUSES.has(patch.status)) meta.status = patch.status;
  if (patch.autonomy && VALID_AUTONOMY.has(patch.autonomy)) meta.autonomy = patch.autonomy;
  if (patch.waitFor !== undefined) meta.waitFor = patch.waitFor.trim().replace(/[\r\n]+/g, ' ');
  if (patch.waitReason !== undefined) meta.waitReason = patch.waitReason.trim().replace(/[\r\n]+/g, ' ');
  if (patch.platforms !== undefined) meta.platform = patch.platforms.map((s) => s.trim()).filter(Boolean).join(', ');
  if (patch.browserProfile !== undefined) meta.browserProfile = profileName(patch.browserProfile);
  if (patch.cadence !== undefined) meta.cadence = patch.cadence.trim();
  if (patch.artifactDir !== undefined) meta.artifactDir = patch.artifactDir.trim();
  if (patch.monitor !== undefined) {
    const mon = patch.monitor.trim();
    if (mon) meta.monitor = mon;
    else {
      delete meta.monitor;
      delete meta.monitorNetwork;
    }
  }
  if (typeof patch.monitorIntervalSec === 'number' && Number.isFinite(patch.monitorIntervalSec)) {
    meta.monitorIntervalSec = String(Math.max(60, Math.round(patch.monitorIntervalSec)));
  }
  if (typeof patch.monitorNetwork === 'boolean') {
    meta.monitorNetwork = patch.monitorNetwork ? 'true' : 'false';
  }
  if (typeof patch.maxTurnsPerBurst === 'number' && Number.isFinite(patch.maxTurnsPerBurst)) {
    meta.maxTurnsPerBurst = String(Math.min(20, Math.max(1, Math.round(patch.maxTurnsPerBurst))));
  }
  // Only typed changes can update scheduling and permission fields.
  meta.status ||= 'paused';
  meta.autonomy ||= 'manual';
  let body = (patch.content === undefined ? parsed.body : parseFrontmatter(patch.content).body).replace(/^\r?\n+/, '');
  if (patch.title?.trim() && /^#\s+.+/m.test(body)) body = body.replace(/^#\s+.+/m, `# ${patch.title.trim()}`);
  return `${serializeFrontmatter(meta, parsed.order)}${body}`;
}

export function extractWorkstreamMetaRow(entry: ProjectMemoryEntry) {
  const { meta, body } = parseFrontmatter(entry.content);
  const rawStatus = (meta.status ?? 'paused').toLowerCase() as WorkstreamStatus;
  const status: WorkstreamStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'paused';
  const rawAutonomy = (meta.autonomy ?? 'manual').toLowerCase() as WorkstreamAutonomy;
  const autonomy: WorkstreamAutonomy = VALID_AUTONOMY.has(rawAutonomy) ? rawAutonomy : 'manual';
  const rawInt = Number.parseInt(meta.monitorIntervalSec ?? '', 10);
  const rawBurst = Number.parseInt(meta.maxTurnsPerBurst ?? '', 10);
  const platforms = splitCsv(meta.platform || meta.platforms);
  const skillIds = splitCsv(meta.skillIds);
  const artifactDir = meta.artifactDir?.trim() || undefined;
  const keywords = extractKeywords(entry.slug, platforms, artifactDir, splitCsv(meta.keywords));

  return {
    slug: entry.slug,
    ...extractProjectSections(body, entry.slug),
    status,
    autonomy,
    waitFor: meta.waitFor?.trim() || undefined,
    waitReason: meta.waitReason?.trim() || undefined,
    monitor: meta.monitor?.trim() || undefined,
    monitorIntervalSec: Number.isFinite(rawInt) ? Math.max(60, rawInt) : 300,
    monitorNetwork: (meta.monitorNetwork ?? '').trim().toLowerCase() === 'true',
    maxTurnsPerBurst: Number.isFinite(rawBurst) ? Math.min(20, Math.max(1, rawBurst)) : 8,
    platforms,
    browserProfile: meta.browserProfile || undefined,
    cadence: meta.cadence?.trim() ?? '',
    artifactDir,
    skillIds,
    keywords,
    updatedAt: entry.updatedAt,
  } satisfies WorkstreamMetaRow & ReturnType<typeof extractProjectSections>;
}

export function buildWorkstreamRecord(
  entry: ProjectMemoryEntry,
  runs: WorkstreamRuns,
  allSkills: SkillSummary[],
  topics: ProactiveStateRecord[],
  artifacts: ArtifactPort
): WorkstreamRecord {
  const row = extractWorkstreamMetaRow(entry);
  const { title, focus, progress, nextStep, status, autonomy } = row;

  const nextWakeup = resolveWakeupForWorkstream(row.slug, row.keywords, topics);
  const phase: WorkstreamPhase =
    status === 'done' || status === 'archived'
      ? 'done'
      : runs.running
        ? 'running'
        : row.waitFor === 'user'
          ? 'waiting_user'
          : row.waitFor === 'circuit_open'
            ? 'circuit_open'
            : row.waitFor || nextWakeup
              ? 'waiting_event'
              : 'ready';
  const latestRunAt = runs.recent[0]?.updatedAt ?? '';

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
    browserProfile: row.browserProfile,
    cadence: row.cadence,
    focus,
    progress,
    nextStep,
    artifactDir: row.artifactDir,
    skillIds: row.skillIds,
    keywords: row.keywords,
    revision: documentRevision(entry), rawContent: entry.content,
    updatedAt: latestRunAt > entry.updatedAt ? latestRunAt : entry.updatedAt,
    activeRunCount: runs.active,
    failedRunCount: runs.failed,
    totalRunCount: runs.total,
    recentRuns: runs.recent,
    artifacts: artifacts.listScopedArtifacts({
      explicitDir: row.artifactDir,
      matchTokens: [row.slug, ...row.keywords.filter((k) => k.length >= 3)],
      extraRelPaths: runs.artifactPaths,
      limit: 30,
    }),
    skills: allSkills.filter(
      (s) => row.skillIds.includes(s.id) || matchesKeywords(`${s.id} ${s.name} ${s.scope} ${s.description}`, row.keywords)
    ),
    nextWakeup,
  };
}
