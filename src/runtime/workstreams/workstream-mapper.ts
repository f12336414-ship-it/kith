import { wakeInstant } from '../../contracts/wakeup.js';
import { profileName } from '../../contracts/browser-profiles.js';
import { createHash } from 'node:crypto';
import type { ProactiveStateRecord, SkillSummary } from '../../contracts/runtime-types.js';
import type { UpdateWorkstreamInput, CreateWorkstreamInput, WorkstreamAutonomy, WorkstreamPhase, WorkstreamRecord, WorkstreamStatus } from '../../contracts/workstream-types.js';
import type { ArtifactStorePort as ArtifactPort, ProjectMemoryEntry, WorkstreamCircuitRecord, WorkstreamMetaRow, WorkstreamRuns } from '../../contracts/ports.js';
import { extractProjectSections, parseFrontmatter, serializeFrontmatter } from '../../domain/memory/frontmatter.js';
import { parsePlatformList } from './platform-catalog.js';
import { deriveWorkstreamRuntimeState, normalizePersistedWaitFor } from './workstream-state-projection.js';

const VALID_STATUSES = new Set<WorkstreamStatus>(['active', 'paused', 'done', 'archived']);
const VALID_AUTONOMY = new Set<WorkstreamAutonomy>(['full', 'draft', 'manual']);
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

export function workstreamTimer(slug: string, topics: ProactiveStateRecord[]): WorkstreamRecord['nextWakeup'] {
  const topicKey = 'ws:' + slug;
  const raw = topics.find(t => t.signalKey === 'topic:' + topicKey)?.wakeWhen;
  if (!raw) return null;
  try {
    const wake = JSON.parse(raw);
    if (typeof wake.note !== 'string') return null;
    return { topicKey, wakeAtIso: wakeInstant(wake.wakeAtIso), note: wake.note };
  } catch { return null; }
}

export function documentRevision(entry: ProjectMemoryEntry, timer: WorkstreamRecord['nextWakeup']): string {
  return createHash('sha256').update(entry.updatedAt).update(entry.content).update(JSON.stringify(timer ?? null)).digest('hex');
}

export function applyWorkstreamPatchMarkdown(rawContent: string, patch: UpdateWorkstreamInput): string {
  const parsed = parseFrontmatter(rawContent);
  const meta = { ...parsed.meta };
  if (patch.wakeAt !== undefined || patch.status === 'archived' || patch.status === 'done') delete meta.wakeAt;
  if (patch.status && VALID_STATUSES.has(patch.status)) meta.status = patch.status;
  if (patch.autonomy && VALID_AUTONOMY.has(patch.autonomy)) meta.autonomy = patch.autonomy;
  if (patch.waitFor !== undefined) {
    const cleanWait = normalizePersistedWaitFor(patch.waitFor);
    if (cleanWait) meta.waitFor = cleanWait;
    else delete meta.waitFor;
  }
  if (meta.waitFor === 'circuit_open') delete meta.waitFor;
  if (patch.waitReason !== undefined) {
    const cleanReason = patch.waitReason.trim().replace(/[\r\n]+/g, ' ');
    if (cleanReason && patch.waitFor?.trim() !== 'circuit_open') meta.waitReason = cleanReason;
    else delete meta.waitReason;
  }
  if (patch.platforms !== undefined) meta.platform = patch.platforms.map((s) => s.trim()).filter(Boolean).join(', ');
  if (patch.browserProfile !== undefined) meta.browserProfile = profileName(patch.browserProfile);
  if (patch.cadence !== undefined) meta.cadence = patch.cadence.trim();
  if (patch.artifactDir !== undefined) meta.artifactDir = patch.artifactDir.trim();
  delete meta.monitor;
  delete meta.monitorIntervalSec;
  delete meta.monitorNetwork;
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

export function workstreamBodyHash(content: string): string {
  const normalized = parseFrontmatter(content).body.replace(/^\r?\n+/, '');
  return createHash('sha256').update(normalized).digest('hex');
}

export function extractWorkstreamMetaRow(entry: ProjectMemoryEntry) {
  const { meta, body } = parseFrontmatter(entry.content);
  const rawStatus = (meta.status ?? 'paused').toLowerCase() as WorkstreamStatus;
  const status: WorkstreamStatus = VALID_STATUSES.has(rawStatus) ? rawStatus : 'paused';
  const rawAutonomy = (meta.autonomy ?? 'manual').toLowerCase() as WorkstreamAutonomy;
  const autonomy: WorkstreamAutonomy = VALID_AUTONOMY.has(rawAutonomy) ? rawAutonomy : 'manual';
  const rawInt = Number.parseInt(meta.monitorIntervalSec ?? '', 10);
  const rawBurst = Number.parseInt(meta.maxTurnsPerBurst ?? '', 10);
  const platforms = parsePlatformList(meta.platform || meta.platforms);
  const skillIds = splitCsv(meta.skillIds);
  const artifactDir = meta.artifactDir?.trim() || undefined;
  const keywords = extractKeywords(entry.slug, platforms, artifactDir, splitCsv(meta.keywords));
  const bodyRevision = workstreamBodyHash(entry.content);

  return {
    slug: entry.slug,
    ...extractProjectSections(body, entry.slug),
    status,
    autonomy,
    controlRevision: 1,
    bodyRevision,
    waitFor: normalizePersistedWaitFor(meta.waitFor),
    waitReason: meta.waitFor?.trim() === 'circuit_open' ? undefined : (meta.waitReason?.trim() || undefined),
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

function computeFrontmatterDiff(fileRow: WorkstreamMetaRow, sqlRow?: WorkstreamMetaRow | null) {
  if (!sqlRow) return undefined;
  const diff: Record<string, { sql: string; file: string }> = {};
  const pairs: Array<[string, string, string]> = [
    ['status', sqlRow.status, fileRow.status],
    ['autonomy', sqlRow.autonomy, fileRow.autonomy],
    ['waitFor', sqlRow.waitFor ?? '', fileRow.waitFor ?? ''],
    ['browserProfile', sqlRow.browserProfile ?? '', fileRow.browserProfile ?? ''],
  ];
  for (const [k, sVal, fVal] of pairs) {
    if (sVal !== fVal) diff[k] = { sql: sVal, file: fVal };
  }
  return Object.keys(diff).length ? diff : undefined;
}

export function buildWorkstreamRecord(
  entry: ProjectMemoryEntry,
  runs: WorkstreamRuns,
  allSkills: SkillSummary[],
  topics: ProactiveStateRecord[],
  artifacts: ArtifactPort,
  sqlRow?: WorkstreamMetaRow | null,
  circuit?: WorkstreamCircuitRecord | null,
): WorkstreamRecord {
  const fileRow = extractWorkstreamMetaRow(entry);
  const status = (sqlRow?.status as WorkstreamStatus) ?? fileRow.status;
  const autonomy = (sqlRow?.autonomy as WorkstreamAutonomy) ?? fileRow.autonomy;
  const waitFor = normalizePersistedWaitFor(sqlRow ? sqlRow.waitFor : fileRow.waitFor);
  const waitReason = sqlRow ? sqlRow.waitReason : fileRow.waitReason;
  const browserProfile = sqlRow ? sqlRow.browserProfile : fileRow.browserProfile;
  const rawPlatforms = sqlRow?.platforms?.length ? sqlRow.platforms : fileRow.platforms;
  const platforms = parsePlatformList(rawPlatforms.join(', '));
  const row = { ...fileRow, status, autonomy, waitFor, waitReason, browserProfile, platforms };
  const frontmatterDiff = computeFrontmatterDiff(fileRow, sqlRow);
  const projectionPending = Boolean(frontmatterDiff);
  const { title, focus, progress, nextStep } = row;

  const nextWakeup = workstreamTimer(row.slug, topics);
  const hasWakeFrontmatter = Boolean(parseFrontmatter(entry.content).meta.wakeAt?.trim());
  const legacyWakeAtWarning = Boolean(!nextWakeup && hasWakeFrontmatter && row.waitFor !== 'time');
  const runtimeState = deriveWorkstreamRuntimeState({
    status,
    autonomy,
    rawWaitFor: row.waitFor,
    waitReason: row.waitReason,
    circuit: circuit ?? null,
    recentRuns: runs.recent,
    activeRunCount: runs.active,
    hasRunningTask: runs.running,
    hasScheduledWakeup: Boolean(nextWakeup),
    hasRecurringMonitor: Boolean(row.monitor),
  });
  const missingTimer = runtimeState.blocker?.kind === 'time_unregistered';
  const phase: WorkstreamPhase = runtimeState.phase;
  const effectiveWaitReason =
    missingTimer
      ? runtimeState.blocker?.reason
      : legacyWakeAtWarning && !row.waitReason && !circuit?.detail
        ? '定时未登记，等待 Kith 自动排期。'
        : phase === 'circuit_open'
          ? (circuit?.detail || row.waitReason)
          : row.waitReason;
  const latestRunAt = runs.recent[0]?.updatedAt ?? '';

  return {
    slug: row.slug,
    title,
    status,
    autonomy,
    phase,
    waitFor: missingTimer ? 'user' : row.waitFor,
    waitReason: effectiveWaitReason,
    blocker: runtimeState.blocker,
    circuit: circuit ?? null,
    runtimeState,
    ...(legacyWakeAtWarning ? { legacyWakeAtWarning: true } : {}),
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
    controlRevision: sqlRow?.controlRevision ?? 1,
    bodyRevision: fileRow.bodyRevision,
    ...(frontmatterDiff ? { frontmatterDiff } : {}),
    ...(projectionPending ? { projectionPending: true } : {}),
    revision: documentRevision(entry, nextWakeup), rawContent: entry.content,
    updatedAt: latestRunAt > entry.updatedAt ? latestRunAt : entry.updatedAt,
    activeRunCount: runs.active,
    failedRunCount: runs.failed,
    totalRunCount: runs.total, goalRunCount: runs.goalTotal, goalReceiptCount: runs.goalCompleted,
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

const CREATE_FRONTMATTER_ORDER = [
  'status', 'autonomy', 'platform', 'cadence', 'artifactDir', 'maxTurnsPerBurst',
];

export function newWorkstreamDocument(input: CreateWorkstreamInput, title: string) {
  const meta: Record<string, string> = {
    status: 'active',
    autonomy: input.autonomy && VALID_AUTONOMY.has(input.autonomy) ? input.autonomy : 'full',
  };
  const platforms = (input.platforms ?? []).map((s) => s.trim()).filter(Boolean);
  if (platforms.length) meta.platform = platforms.join(', ');
  if (input.browserProfile) meta.browserProfile = profileName(input.browserProfile);
  if (input.cadence?.trim()) meta.cadence = input.cadence.trim();
  if (input.artifactDir?.trim()) meta.artifactDir = input.artifactDir.trim();
  if (typeof input.maxTurnsPerBurst === 'number' && Number.isFinite(input.maxTurnsPerBurst)) {
    meta.maxTurnsPerBurst = String(Math.min(20, Math.max(1, Math.round(input.maxTurnsPerBurst))));
  }

  const goal = input.goal?.trim() || '- 待补充长期目标与交付标准。';
  const next = input.nextStep?.trim() || '1. 在对话中推进首个阶段目标。';
  const body = `# ${title}\n\n## 目标与定位\n${goal}\n\n## 当前进展\n- 已创建长期工作档案，等待启动。\n\n## 下一步\n${next}\n`;
  return serializeFrontmatter(meta, CREATE_FRONTMATTER_ORDER) + body;
}

export function historicalActivityStatus(run: WorkstreamRecord['recentRuns'][number]): 'error' | 'ok' | 'warn' | 'running' {
  if (run.receipt?.platformIssues?.length || run.status === 'failed') return 'error';
  if (run.status === 'done') return 'ok';
  return run.status === 'waiting_approval' || run.status === 'needs_human_check' || run.status === 'cancelled' ? 'warn' : 'running';
}
