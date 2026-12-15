import type { DiscoveryFeedbackRecord, DiscoveryRecord } from '../../contracts/discovery-types.js';

const PERSONAL_SCOPES = new Set(['user', 'kith']);
const POSITIVE_KINDS = new Set(['bookmark', 'more', 'dig_deeper', 'make_video', 'followup']);
export type ExplorationBucket = 'known' | 'followLeads' | 'serendipity';

export function computeExplorationMix(total: number): {
  known: number;
  followLeads: number;
  serendipity: number;
} {
  const safeTotal = Math.max(0, Math.floor(total));
  if (safeTotal === 0) return { known: 0, followLeads: 0, serendipity: 0 };
  const serendipity = safeTotal >= 3 ? Math.max(1, Math.round(safeTotal * 0.2)) : 0;
  const remaining = safeTotal - serendipity;
  const known = Math.min(remaining - (safeTotal >= 2 ? 1 : 0), Math.max(1, Math.round(safeTotal * 0.5)));
  const followLeads = Math.max(0, remaining - known);
  return { known, followLeads, serendipity };
}

export function scoreDiscoveryCandidate(input: {
  discoveryId?: string;
  sourceKey?: string;
  sourceCount: number;
  publishedAt?: string;
  topics?: readonly string[];
  feedback: readonly DiscoveryFeedbackRecord[];
  nowMs?: number;
}): number {
  const personal = input.feedback.filter((f) => PERSONAL_SCOPES.has(f.scope));
  if (input.sourceKey && personal.some((f) => f.kind === 'block_source' && f.sourceKey === input.sourceKey)) {
    return -100;
  }
  if (input.discoveryId && personal.some((f) => f.kind === 'dismiss' && f.discoveryId === input.discoveryId)) {
    return -50;
  }

  let score = 20 + Math.min(35, Math.max(0, input.sourceCount - 1) * 14);
  const pubMs = input.publishedAt ? Date.parse(input.publishedAt) : NaN;
  if (Number.isFinite(pubMs)) {
    const ageHours = Math.max(0, ((input.nowMs ?? Date.now()) - pubMs) / 3_600_000);
    score += Math.max(0, 25 - Math.floor(ageHours / 6));
  } else {
    score += 10;
  }

  const topics = new Set((input.topics ?? []).map((t) => t.toLowerCase()));
  let prefDelta = 0;
  for (const fb of personal) {
    const matchesItem = Boolean(input.discoveryId && fb.discoveryId === input.discoveryId);
    const matchesTopic = Boolean(fb.note && topics.has(fb.note.trim().toLowerCase()));
    if (!matchesItem && !matchesTopic) continue;
    if (fb.kind === 'bookmark' || fb.kind === 'dig_deeper' || fb.kind === 'make_video' || fb.kind === 'followup') {
      prefDelta += 18;
    } else if (fb.kind === 'more') {
      prefDelta += 12 * Math.min(3, Math.max(1, fb.value));
    } else if (fb.kind === 'less') {
      prefDelta -= 18 * Math.min(2, Math.max(1, fb.value));
    }
  }
  score += Math.max(-36, Math.min(36, prefDelta));
  return Math.max(-100, Math.min(100, Math.round(score)));
}

export function selectCandidatesForResearchRound(input: {
  candidates: readonly DiscoveryRecord[];
  feedback: readonly DiscoveryFeedbackRecord[];
  maxCount: number;
  excludeIds?: ReadonlySet<string>;
  minScore?: number;
}): Array<{ record: DiscoveryRecord; bucket: ExplorationBucket }> {
  const maxCount = Math.max(0, Math.floor(input.maxCount));
  if (maxCount === 0) return [];
  const minScore = input.minScore ?? 25;
  const eligible = input.candidates.filter(
    (r) => r.status === 'candidate' && !input.excludeIds?.has(r.id) && r.score >= minScore && r.facts.length === 0 && !r.kithTake?.trim(),
  );
  if (eligible.length === 0) return [];

  const personal = input.feedback.filter((f) => PERSONAL_SCOPES.has(f.scope));
  const positiveIds = new Set(personal.filter((f) => POSITIVE_KINDS.has(f.kind) && f.discoveryId).map((f) => f.discoveryId!));
  const knownTopics = new Set(personal.filter((f) => POSITIVE_KINDS.has(f.kind) && f.note).map((f) => f.note!.trim().toLowerCase()));
  const avoidTopics = new Set(personal.filter((f) => f.kind === 'less' && f.note).map((f) => f.note!.trim().toLowerCase()));

  const isKnown = (r: DiscoveryRecord) => positiveIds.has(r.id) || r.topics.some((t) => knownTopics.has(t.toLowerCase()));
  const isLead = (r: DiscoveryRecord) => !isKnown(r) && (r.sourceCount >= 2 || r.openQuestions.length > 0 || r.score >= 40);
  const noAvoid = (r: DiscoveryRecord) => !r.topics.some((t) => avoidTopics.has(t.toLowerCase()));

  const known = eligible.filter(isKnown).sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
  const followLeads = eligible.filter(isLead).sort((a, b) => b.sourceCount - a.sourceCount || b.score - a.score);
  const serendipity = eligible
    .filter((r) => !isKnown(r) && noAvoid(r))
    .sort((a, b) => Number(isLead(a)) - Number(isLead(b)) || b.createdAt.localeCompare(a.createdAt) || b.score - a.score);

  const mix = computeExplorationMix(Math.min(maxCount, eligible.length));
  const chosen = new Set<string>();
  const out: Array<{ record: DiscoveryRecord; bucket: ExplorationBucket }> = [];
  const take = (pool: DiscoveryRecord[], limit: number, bucket: ExplorationBucket) => {
    for (const rec of pool) {
      if (out.length >= maxCount || limit <= 0) break;
      if (chosen.has(rec.id)) continue;
      chosen.add(rec.id);
      out.push({ record: rec, bucket });
      limit--;
    }
  };
  take(known, mix.known, 'known');
  take(followLeads, mix.followLeads, 'followLeads');
  take(serendipity, mix.serendipity, 'serendipity');
  take([...eligible].sort((a, b) => b.score - a.score || b.createdAt.localeCompare(a.createdAt)), maxCount - out.length, 'known');
  return out;
}
