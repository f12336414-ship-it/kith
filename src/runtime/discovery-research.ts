import type { DiscoveryRepo } from '../contracts/discovery-repo.js';
import type {
  DiscoveryDetail,
  DiscoveryRoundBucket,
  DiscoveryRoundRecord,
  DiscoverySettings,
} from '../contracts/discovery-types.js';
import type { DispatchTaskInput, DispatchTaskResult, TaskReceipt } from '../contracts/types.js';
import { computeExplorationMix, selectCandidatesForResearchRound, type ExplorationBucket } from '../domain/discovery/scoring.js';
import { localDayKey } from '../domain/discovery/sharing.js';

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

  const nowIso = new Date(nowMs).toISOString();
  deps.repo.releaseExpiredResearch?.(nowIso);

  const perRound = Math.max(1, settings.maxDeepReadPerRound || 3);
  const maxRounds = Math.max(1, settings.maxRoundsPerDay || 4);
  const timezone = settings.timezone || 'Asia/Shanghai';
  const dayKey = localDayKey(new Date(nowMs), timezone);
  const rounds = (deps.repo.listRoundsByDay?.(dayKey) ?? []).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const last = rounds.at(-1);
  const roundWindowMs = Math.max(60_000, (settings.maxRoundMinutes || 10) * 60_000);

  let activeRound: DiscoveryRoundRecord | undefined = last &&
    last.status === 'active' &&
    last.usedCount < perRound &&
    Date.parse(last.deadlineAt) > nowMs
    ? last
    : undefined;

  if (!activeRound) {
    if (rounds.length >= maxRounds) return { skippedReason: 'daily_cap' };
    const minGapMs = Math.floor((16 * 3_600_000) / maxRounds);
    if (last && nowMs - Date.parse(last.updatedAt) < minGapMs) return { skippedReason: 'cooldown' };
    const roundSeq = rounds.length + 1;
    activeRound = {
      id: `${dayKey}:r${roundSeq}`,
      dayKey,
      timezone,
      startedAt: nowIso,
      deadlineAt: new Date(nowMs + roundWindowMs).toISOString(),
      usedCount: 0,
      buckets: [],
      status: 'active',
      updatedAt: nowIso,
    };
  }

  const cutoffIso = new Date(nowMs - 24 * 3_600_000).toISOString();
  const kithFeedback = deps.repo.listFeedback({ scope: 'kith', limit: 200 });
  const recentTriedIds = new Set(
    kithFeedback.filter((f) => f.kind === 'dig_deeper' && f.createdAt >= cutoffIso && f.discoveryId).map((f) => f.discoveryId!),
  );
  const blockedSynth = (deps.repo.listBlockedSourceKeys?.() ?? []).map((sourceKey, idx) => ({
    id: `blk_${idx}`, scope: 'user' as const, kind: 'block_source' as const, value: 1, sourceKey, createdAt: nowIso,
  }));
  const allFeedback = [...deps.repo.listFeedback({ scope: 'user', limit: 200 }), ...kithFeedback, ...blockedSynth];
  const screenLimit = Math.min(100, Math.max(1, settings.maxScreenItemsPerRound || 30));
  const candidates = deps.repo.listDiscoveries({ status: 'candidate', limit: screenLimit });
  const selected = selectCandidatesForResearchRound({ candidates, feedback: allFeedback, maxCount: perRound, excludeIds: recentTriedIds });
  if (selected.length === 0) return { skippedReason: 'no_candidates' };

  const mix = computeExplorationMix(perRound);
  const used = { known: 0, followLeads: 0, serendipity: 0 };
  for (const b of activeRound.buckets) used[b]++;
  const pick = selected.find((s) => used[s.bucket] < mix[s.bucket]) ?? selected[0];
  const detail = deps.repo.getDiscovery(pick.record.id);
  if (!detail) return { skippedReason: 'no_candidates' };

  const priorAttempts = kithFeedback.filter((f) => f.kind === 'dig_deeper' && f.discoveryId === detail.discovery.id).length;
  const res = deps.dispatchResearchTask(
    buildDiscoveryResearchTaskInput(detail, `disc-auto:${detail.discovery.id}:r${detail.discovery.revision}:a${priorAttempts + 1}`),
  );
  if (res.deduplicated && !['queued', 'running', 'waiting_approval'].includes(res.task.status)) {
    return { skippedReason: 'duplicate_completed_task' };
  }
  const itemDeadline = new Date(nowMs + Math.max(5, settings.maxRoundMinutes || 10) * 60_000).toISOString();
  const nextBuckets: DiscoveryRoundBucket[] = [...activeRound.buckets, pick.bucket];
  const nextCount = activeRound.usedCount + 1;
  deps.repo.upsertRound?.({
    ...activeRound,
    usedCount: nextCount,
    buckets: nextBuckets,
    status: nextCount >= perRound ? 'completed' : 'active',
    updatedAt: nowIso,
  });
  deps.repo.recordFeedback({
    discoveryId: detail.discovery.id, scope: 'kith', kind: 'dig_deeper', value: 1,
    note: `auto_round:${activeRound.id}:${pick.bucket}`, createdAt: nowIso,
  });
  deps.repo.upsertResearch({ discoveryId: detail.discovery.id, status: 'researching', researchDeadlineAt: itemDeadline });
  const shortRoundId = activeRound.id.split(':').pop() ?? activeRound.id;
  return { dispatched: { discoveryId: detail.discovery.id, taskId: res.task.id, roundId: shortRoundId, bucket: pick.bucket } };
}

export function recoverFailedResearchTask(repo: DiscoveryRepo, receipt: TaskReceipt, taskPayloadJson?: string): boolean {
  if (receipt.scopeId !== 'ws:discovery' || !taskPayloadJson) return false;
  if (receipt.status !== 'failed' && receipt.status !== 'cancelled' && receipt.status !== 'done') return false;
  let discoveryId: string | undefined;
  try {
    const parsed = JSON.parse(taskPayloadJson) as { discoveryId?: unknown };
    if (typeof parsed.discoveryId === 'string' && parsed.discoveryId.trim()) discoveryId = parsed.discoveryId.trim();
  } catch { return false; }
  if (!discoveryId) return false;
  const detail = repo.getDiscovery(discoveryId);
  if (!detail) return false;
  if (detail.discovery.status === 'researching' && detail.discovery.facts.length === 0 && !detail.discovery.kithTake?.trim()) {
    repo.upsertResearch({ discoveryId, status: 'candidate', researchDeadlineAt: null });
    return true;
  }
  return false;
}
