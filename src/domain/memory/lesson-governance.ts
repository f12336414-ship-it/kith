import type { LessonFeedbackInput, LessonKind, LessonRecord, LessonStatus, LessonUpsertInput } from '../../contracts/types.js';

export const MAX_ACTIVE_LESSONS_PER_SCOPE = 24;
const STALE_PLAYBOOK_MS = 30 * 86_400_000;

export type ParsedScopeLesson = LessonUpsertInput & {
  hitCount: number;
  trials: number;
  wins: number;
  fails: number;
  lastOutcomeAt?: string;
};

export function normalizeNiche(raw?: string): string {
  const clean = (raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean ? clean.slice(0, 40) : 'default';
}

export function applyLessonFeedback(
  existing: LessonRecord,
  input: LessonFeedbackInput,
  nowIso: string
): { status: LessonStatus; trials: number; wins: number; fails: number; pinned: boolean; lastOutcomeAt?: string } {
  const hasOutcome = input.outcome === 'win' || input.outcome === 'fail' || input.outcome === 'neutral';
  const trials = existing.trials + (hasOutcome ? 1 : 0);
  const wins = existing.wins + (input.outcome === 'win' ? 1 : 0);
  const fails = existing.fails + (input.outcome === 'fail' ? 1 : 0);
  const lastOutcomeAt = hasOutcome ? nowIso : existing.lastOutcomeAt;
  let pinned = input.pinned !== undefined ? input.pinned : existing.pinned;
  let status: LessonStatus = existing.status;

  if (input.status) {
    status = input.status;
    if (status === 'retired' && input.pinned === undefined) pinned = false;
  } else if (pinned) {
    if (status === 'trial') status = 'verified';
  } else if (hasOutcome) {
    if (status === 'trial') {
      if ((wins >= 2 && fails === 0) || (trials >= 3 && wins / trials >= 0.67)) status = 'verified';
      else if ((fails >= 1 && wins === 0) || (trials >= 3 && fails >= 2)) status = 'retired';
    } else if (status === 'verified') {
      if (trials >= 4 && fails >= 3 && wins / trials < 0.4) status = 'retired';
    }
  }
  return { status, trials, wins, fails, pinned, lastOutcomeAt };
}

export function lessonUtilityScore(l: LessonRecord, nowMs = Date.now()): number {
  const trials = l.trials ?? 0;
  const wins = l.wins ?? 0;
  const base = (wins + 1) / (trials + 2);
  const pinBonus = l.pinned ? 2 : 0;
  const refTime = Date.parse(l.lastOutcomeAt ?? l.updatedAt);
  const stale = l.kind === 'playbook' && !l.pinned && wins === 0 && Number.isFinite(refTime) && nowMs - refTime > STALE_PLAYBOOK_MS;
  const overHitPenalty = 0.03 * Math.min(l.hitCount ?? 1, 15);
  return base + pinBonus - (stale ? 0.5 : 0) - overHitPenalty;
}

export function pickLessonToAutoRetire(
  items: readonly LessonRecord[],
  protectedId: string,
  nowMs = Date.now()
): LessonRecord[] {
  const active = items.filter((l) => !l.supersededBy && l.status !== 'retired');
  const overflow = active.length - MAX_ACTIVE_LESSONS_PER_SCOPE;
  if (overflow <= 0) return [];
  const candidates = active
    .filter((l) => l.id !== protectedId && !l.pinned && l.kind !== 'invariant')
    .sort((a, b) => lessonUtilityScore(a, nowMs) - lessonUtilityScore(b, nowMs) || a.updatedAt.localeCompare(b.updatedAt));
  return candidates.slice(0, overflow);
}

export function formatScopeLessonsMarkdown(scope: string, items: readonly LessonRecord[]): string {
  const body = items.length
    ? items.map((l) => {
      const meta = [
        `kind=${l.kind}`, `status=${l.status}`, `niche=${normalizeNiche(l.niche)}`,
        `hits=${l.hitCount}`, `trials=${l.trials}`, `wins=${l.wins}`, `fails=${l.fails}`,
        `pinned=${l.pinned ? 1 : 0}`, `src=${l.sourceTaskId ?? 'manual'}`,
      ].join(', ');
      const extra: string[] = [];
      if (l.avoidWhen) extra.push(`> avoid_when: ${l.avoidWhen}`);
      if (l.lastOutcomeAt) extra.push(`> last_outcome: ${l.lastOutcomeAt}`);
      const detail = [...extra, ...l.detail.split(/\r?\n/)].join('\n  ');
      return `- **${l.summary}** (${meta})\n  ${detail}`;
    }).join('\n')
    : '_No active lessons._';
  return `# Lessons: ${scope}\n\n${body}\n`;
}

export function parseScopeLessonsMarkdown(content: string): { scope: string; lessons: ParsedScopeLesson[] } | null {
  const scope = /^# Lessons: (.+)$/m.exec(content)?.[1]?.trim();
  if (!scope) return null;
  const pattern = /^- \*\*(.+)\*\* \((?:kind=(invariant|playbook|antipattern), status=(trial|verified|retired), niche=([^,]+), )?hits=(\d+)(?:, trials=(\d+), wins=(\d+), fails=(\d+), pinned=([01]))?, src=([^)\r\n]*)\)\r?\n  ([\s\S]*?)(?=\r?\n- \*\*|(?![\s\S]))/gm;
  const lessons: ParsedScopeLesson[] = [];
  for (const [, summary, kind, status, niche, hits, trials, wins, fails, pinned, source, rawBody] of content.matchAll(pattern)) {
    const lines = rawBody.trimEnd().replace(/\r?\n  /g, '\n').split('\n');
    let avoidWhen: string | undefined;
    let lastOutcomeAt: string | undefined;
    if (lines[0]?.startsWith('> avoid_when: ')) {
      avoidWhen = lines.shift()!.slice('> avoid_when: '.length).trim() || undefined;
    }
    if (lines[0]?.startsWith('> last_outcome: ')) {
      lastOutcomeAt = lines.shift()!.slice('> last_outcome: '.length).trim() || undefined;
    }
    lessons.push({
      scope,
      summary,
      detail: lines.join('\n'),
      hitCount: Number(hits),
      kind: (kind as LessonKind | undefined) ?? 'playbook',
      status: (status as LessonStatus | undefined) ?? 'verified',
      niche: normalizeNiche(niche),
      avoidWhen,
      trials: trials ? Number(trials) : 0,
      wins: wins ? Number(wins) : 0,
      fails: fails ? Number(fails) : 0,
      pinned: pinned === '1',
      lastOutcomeAt,
      sourceTaskId: source === 'manual' || !source ? undefined : source,
    });
  }
  return { scope, lessons };
}
