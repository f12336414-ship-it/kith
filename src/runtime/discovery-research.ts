import type { DiscoveryDetail, DiscoveryRepo, DiscoverySettings } from '../contracts/discovery-types.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskReceipt } from '../contracts/types.js';
import { computeExplorationMix, selectCandidatesForResearchRound, type ExplorationBucket } from '../domain/discovery/scoring.js';
import { localDayStartIso } from '../domain/discovery/sharing.js';

export interface ResearchRoundDeps {
  repo: DiscoveryRepo;
  getSettings: () => DiscoverySettings;
  dispatchResearchTask?: (input: DispatchTaskInput) => DispatchTaskResult;
  isSystemBusy?: () => boolean;
}

export interface AutoResearchResult {
  dispatched?: { discoveryId: string; taskId: string; roundId: string; bucket: ExplorationBucket };
  skippedReason?: string;
}

export function buildDiscoveryResearchTaskInput(detail: DiscoveryDetail, idempotencyKey: string): DispatchTaskInput {
  const d = detail.discovery;
  const urls = detail.items.map((i) => i.canonicalUrl).filter(Boolean).slice(0, 4);
  return {
    kind: 'ops',
    title: `[深入研究] ${d.title.slice(0, 48)}`,
    project: 'discovery',
    queueProfile: 'workspace',
    sideEffect: false,
    idempotencyKey,
    payload: {
      maxToolSteps: 12,
      discoveryId: d.id,
      urls,
      openQuestions: d.openQuestions,
      objective: `对发现 ${d.id}（${d.title}）进行只读深挖：先调用 kith_discovery_detail，再用 kith_discovery_fetch 核实来源 ${urls.join(', ')}（严禁执行 curl/shell/browser_exec/写文件脚本；若某网页暂时无法抓取，也需基于已核实信息调用 kith_discovery_save 并在 openQuestions 记录缺口），最后务必调用 kith_discovery_save 保存 facts、claims、kithTake、openQuestions、topics，并设置 status="ready" 与 shareEligible。`,
    },
  };
}

export function dispatchAutoResearchRound(deps: ResearchRoundDeps, nowMs = Date.now()): AutoResearchResult {
  const settings = deps.getSettings();
  if (!settings.enabled || settings.pauseCollect) return { skippedReason: 'disabled' };
  if (!deps.dispatchResearchTask) return { skippedReason: 'no_dispatcher' };
  if (deps.isSystemBusy?.()) return { skippedReason: 'busy' };

  const perRound = Math.max(1, settings.maxDeepReadPerRound || 3);
  const maxRounds = Math.max(1, settings.maxRoundsPerDay || 4);
  const dayStartIso = localDayStartIso(new Date(nowMs), settings.timezone);
  const cutoffIso = new Date(nowMs - 24 * 3_600_000).toISOString();
  const feedback = deps.repo.listFeedback({ scope: 'kith', limit: 200 }).filter((f) => f.kind === 'dig_deeper');

  const recentTriedIds = new Set(feedback.filter((f) => f.createdAt >= cutoffIso && f.discoveryId).map((f) => f.discoveryId!));
  const rounds: Array<{ id: string; earliestMs: number; latestMs: number; buckets: ExplorationBucket[]; count: number }> = [];
  const byRound = new Map<string, (typeof rounds)[number]>();

  const autoSorted = [...feedback]
    .filter((f) => f.createdAt >= dayStartIso && f.note?.startsWith('auto_round:'))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  for (const fb of autoSorted) {
    const [, roundId = 'r1', rawBucket = 'known'] = fb.note!.split(':');
    const bucket = (['known', 'followLeads', 'serendipity'].includes(rawBucket) ? rawBucket : 'known') as ExplorationBucket;
    const ms = Date.parse(fb.createdAt) || nowMs;
    let entry = byRound.get(roundId);
    if (!entry) {
      entry = { id: roundId, earliestMs: ms, latestMs: ms, buckets: [], count: 0 };
      byRound.set(roundId, entry);
      rounds.push(entry);
    }
    entry.earliestMs = Math.min(entry.earliestMs, ms);
    entry.latestMs = Math.max(entry.latestMs, ms);
    entry.buckets.push(bucket);
    entry.count++;
  }

  const last = rounds.at(-1);
  const windowMs = Math.max(30 * 60_000, (settings.maxRoundMinutes || 10) * 60_000 * perRound);
  let activeRound = last && last.count < perRound && nowMs - last.earliestMs <= windowMs ? last : undefined;
  let roundId = activeRound?.id;
  if (!roundId) {
    if (rounds.length >= maxRounds) return { skippedReason: 'daily_cap' };
    const minGapMs = Math.floor((16 * 3_600_000) / maxRounds);
    if (last && nowMs - last.latestMs < minGapMs) return { skippedReason: 'cooldown' };
    roundId = `r${rounds.length + 1}`;
  }

  const allFeedback = [...deps.repo.listFeedback({ scope: 'user', limit: 200 }), ...feedback];
  const candidates = deps.repo.listDiscoveries({ status: 'candidate', limit: Math.max(40, settings.maxScreenItemsPerRound || 30) });
  const selected = selectCandidatesForResearchRound({ candidates, feedback: allFeedback, maxCount: perRound, excludeIds: recentTriedIds });
  if (selected.length === 0) return { skippedReason: 'no_candidates' };

  const mix = computeExplorationMix(perRound);
  const used = { known: 0, followLeads: 0, serendipity: 0 };
  for (const b of activeRound?.buckets ?? []) used[b]++;
  const pick = selected.find((s) => used[s.bucket] < mix[s.bucket]) ?? selected[0];
  const detail = deps.repo.getDiscovery(pick.record.id);
  if (!detail) return { skippedReason: 'no_candidates' };

  const res = deps.dispatchResearchTask(buildDiscoveryResearchTaskInput(detail, `disc-auto:${detail.discovery.id}:r${detail.discovery.revision}`));
  deps.repo.recordFeedback({
    discoveryId: detail.discovery.id, scope: 'kith', kind: 'dig_deeper', value: 1,
    note: `auto_round:${roundId}:${pick.bucket}`, createdAt: new Date(nowMs).toISOString(),
  });
  deps.repo.upsertResearch({ discoveryId: detail.discovery.id, status: 'researching' });
  return { dispatched: { discoveryId: detail.discovery.id, taskId: res.task.id, roundId, bucket: pick.bucket } };
}

export function recoverFailedResearchTask(repo: DiscoveryRepo, receipt: TaskReceipt, taskPayloadJson?: string): boolean {
  if (receipt.scopeId !== 'ws:discovery' || receipt.status !== 'failed' || !taskPayloadJson) return false;
  let discoveryId: string | undefined;
  try {
    const parsed = JSON.parse(taskPayloadJson) as { discoveryId?: unknown };
    if (typeof parsed.discoveryId === 'string' && parsed.discoveryId.trim()) discoveryId = parsed.discoveryId.trim();
  } catch { return false; }
  if (!discoveryId) return false;
  const detail = repo.getDiscovery(discoveryId);
  if (!detail) return false;
  if (detail.discovery.status === 'researching' && detail.discovery.facts.length === 0 && !detail.discovery.kithTake?.trim()) {
    repo.upsertResearch({ discoveryId, status: 'candidate' });
    return true;
  }
  return false;
}
