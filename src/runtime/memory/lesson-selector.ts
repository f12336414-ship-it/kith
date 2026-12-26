import type { LessonRecord } from '../../contracts/types.js';
import { lessonUtilityScore } from '../../domain/memory/lesson-governance.js';

const STALE_MS = 30 * 86_400_000;
const TRANSIENT_FAILURE_RE =
  /login|登录|验证码|captcha|qr|proxy|代理|econnrefused|etimedout|enotfound|socket|timeout|timed out|rate limit|429|network/i;

export interface SelectedLessonsResult {
  selected: LessonRecord[];
  cleanBaseline: boolean;
  underexploredNiche?: string;
}

export interface SelectLessonsOptions {
  maxItems?: number;
  runIndex?: number;
  nowMs?: number;
}

function normalize(l: LessonRecord): LessonRecord {
  return {
    ...l,
    kind: l.kind ?? 'playbook',
    status: l.status ?? 'verified',
    niche: (l.niche ?? 'default').trim().toLowerCase() || 'default',
    trials: l.trials ?? 0,
    wins: l.wins ?? 0,
    fails: l.fails ?? 0,
    pinned: Boolean(l.pinned),
    hitCount: l.hitCount ?? 1,
  };
}

function isStaleZeroWin(l: LessonRecord, nowMs: number): boolean {
  if (l.kind !== 'playbook' || l.pinned || l.trials < 2 || l.wins > 0) return false;
  const ts = Date.parse(l.lastOutcomeAt ?? l.updatedAt);
  return Number.isFinite(ts) && nowMs - ts > STALE_MS;
}

function compareByUtility(nowMs: number): (a: LessonRecord, b: LessonRecord) => number {
  return (a, b) =>
    Number(b.pinned) - Number(a.pinned) ||
    lessonUtilityScore(b, nowMs) - lessonUtilityScore(a, nowMs) ||
    b.updatedAt.localeCompare(a.updatedAt);
}

function findUnderexploredNiche(playbooks: readonly LessonRecord[]): string | undefined {
  const stats = new Map<string, { trials: number; latest: string }>();
  for (const l of playbooks) {
    const cur = stats.get(l.niche) ?? { trials: 0, latest: '' };
    const ts = l.lastOutcomeAt ?? l.updatedAt;
    stats.set(l.niche, { trials: cur.trials + l.trials, latest: ts > cur.latest ? ts : cur.latest });
  }
  if (stats.size < 2) return undefined;
  return [...stats.entries()]
    .sort((a, b) => a[1].trials - b[1].trials || a[1].latest.localeCompare(b[1].latest))[0]?.[0];
}

export function selectScopedLessons(
  slug: string,
  lessons: readonly LessonRecord[],
  options: SelectLessonsOptions = {}
): SelectedLessonsResult {
  const maxItems = Math.max(0, options.maxItems ?? 6);
  const nowMs = options.nowMs ?? Date.now();
  const cleanBaseline = Boolean(options.runIndex && options.runIndex > 0 && options.runIndex % 10 === 0);
  const wsScope = `ws:${slug}`;
  const active = lessons
    .map(normalize)
    .filter((l) => !l.supersededBy && l.status !== 'retired' && (l.scope === wsScope || l.scope === slug || l.scope.startsWith(`${wsScope}:`)))
    .filter((l) => !isStaleZeroWin(l, nowMs));

  const byUtility = compareByUtility(nowMs);
  const invariants = active.filter((l) => l.kind === 'invariant').sort(byUtility);
  const antipatterns = active.filter((l) => l.kind === 'antipattern')
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  if (cleanBaseline) {
    return {
      selected: [...invariants.slice(0, 2), ...antipatterns.slice(0, 1)].slice(0, maxItems),
      cleanBaseline: true,
    };
  }

  const verifiedPlaybooks = active.filter((l) => l.kind === 'playbook' && l.status === 'verified').sort(byUtility);
  const trialPlaybooks = active.filter((l) => l.kind === 'playbook' && l.status === 'trial')
    .sort((a, b) => a.trials - b.trials || b.updatedAt.localeCompare(a.updatedAt));

  const picked: LessonRecord[] = [];
  const usedIds = new Set<string>();
  const add = (l: LessonRecord | undefined) => {
    if (!l || usedIds.has(l.id) || picked.length >= maxItems) return false;
    usedIds.add(l.id);
    picked.push(l);
    return true;
  };

  for (const l of invariants.slice(0, 2)) add(l);

  const usedNiches = new Set<string>();
  let pbCount = 0;
  for (const l of verifiedPlaybooks) {
    if (pbCount >= 2) break;
    if (!usedNiches.has(l.niche) && add(l)) {
      usedNiches.add(l.niche);
      pbCount++;
    }
  }
  for (const l of verifiedPlaybooks) {
    if (pbCount >= 2) break;
    if (add(l)) pbCount++;
  }

  add(trialPlaybooks[0]);
  add(antipatterns[0]);

  const backfill = [...verifiedPlaybooks, ...invariants].filter((l) => !usedIds.has(l.id));
  for (const l of backfill) {
    if (picked.length >= maxItems) break;
    if (!usedNiches.has(l.niche) && add(l)) usedNiches.add(l.niche);
  }
  for (const l of backfill) {
    if (picked.length >= maxItems) break;
    add(l);
  }

  const underexploredNiche = findUnderexploredNiche(active.filter((l) => l.kind === 'playbook'));
  return { selected: picked, cleanBaseline: false, underexploredNiche };
}

export function formatLessonSelection(selection: SelectedLessonsResult): string | null {
  if (selection.selected.length === 0 && !selection.cleanBaseline) return null;
  const lines: string[] = [];
  if (selection.cleanBaseline) {
    lines.push('- [Clean Baseline Run] 本轮为洁净基线对照轮：暂不注入既有策略套路，请直接基于目标与外部最新信息独立规划。');
  } else if (selection.underexploredNiche) {
    lines.push(`- [Diversity Nudge] 近期较少尝试生态位「${selection.underexploredNiche}」，若主题合适优先轮换探索并先对标外部高赞异质案例。`);
  }
  for (const l of selection.selected) {
    const clean = l.detail.replace(/\s+/g, ' ').trim().slice(0, 200);
    const avoid = l.avoidWhen ? ` (Avoid when: ${l.avoidWhen})` : '';
    lines.push(`- [${l.id} | ${l.kind}/${l.status} | niche:${l.niche} | ${l.wins}/${l.trials}w] ${l.summary}: ${clean}${avoid}`);
  }
  return `## Accumulated Workstream Lessons (Apply & Evolve)\n${lines.join('\n')}`;
}

export function formatScopedLessonsSection(
  slug: string,
  lessons: readonly LessonRecord[],
  maxItems = 6,
  options: Omit<SelectLessonsOptions, 'maxItems'> = {}
): string | null {
  return formatLessonSelection(selectScopedLessons(slug, lessons, { ...options, maxItems }));
}

export function isTransientFailureSummary(summary: string): boolean {
  return TRANSIENT_FAILURE_RE.test(summary);
}
