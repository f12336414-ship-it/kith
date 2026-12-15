import type { DiscoveryFeedbackRecord } from '../../contracts/discovery-types.js';

const PERSONAL_SCOPES = new Set(['user', 'kith']);

export function computeExplorationMix(total: number): {
  known: number;
  followLeads: number;
  serendipity: number;
} {
  const safeTotal = Math.max(0, Math.floor(total));
  if (safeTotal === 0) return { known: 0, followLeads: 0, serendipity: 0 };
  const known = Math.round(safeTotal * 0.5);
  const followLeads = Math.min(safeTotal - known, Math.round(safeTotal * 0.3));
  const serendipity = Math.max(0, safeTotal - known - followLeads);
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
