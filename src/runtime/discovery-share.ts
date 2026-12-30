import { createHash } from 'node:crypto';
import type { DiscoveryRepo } from '../contracts/discovery-repo.js';
import type {
  DiscoveryDetail,
  DiscoveryFeedbackKind,
  DiscoveryFeedbackRecord,
  DiscoveryFeedbackScope,
  DiscoveryRecord,
  DiscoverySettings,
  ShareTargetInfo,
} from '../contracts/discovery-types.js';
import type { EventBusPort } from '../contracts/events.js';
import type { MessageRepo, NotifierPort } from '../contracts/ports.js';
import type { DispatchTaskInput, DispatchTaskResult } from '../contracts/types.js';
import { scoreDiscoveryCandidate } from '../domain/discovery/scoring.js';
import { buildDiscoveryResearchTaskInput } from './discovery-research.js';
import {
  extractDiscoveryIdFromText,
  formatDiscoveryShareCard,
  isDiscoveryFollowupCue,
  isQuietHours,
  isShareCandidateReady,
  localDayStartIso,
  parseNaturalDiscoveryFeedback,
} from '../domain/discovery/sharing.js';

export interface ShareDeps {
  repo: DiscoveryRepo;
  getSettings: () => DiscoverySettings;
  messageRepo?: Pick<MessageRepo, 'append' | 'getById' | 'listRecent'>;
  eventBus?: Pick<EventBusPort, 'emit'>;
  notifier?: Pick<NotifierPort, 'namedTargets'>;
  enqueuePrivateNotice?: (opts: {
    topicKey: string; title: string; body: string; channelId: string; fingerprint: string; dedupeKey: string;
  }) => Promise<{ id: string; status: string; channelStatus?: string }>;
  invalidateChatScope?: (scopeId: string) => void;
  dispatchResearchTask?: (input: DispatchTaskInput) => DispatchTaskResult;
  onMakeVideo?: (discoveryId: string, note?: string) => { taskId?: string; deduplicated?: boolean } | undefined;
}

export interface ShareBatchResult {
  skippedReason?: 'disabled' | 'quiet_hours' | 'daily_cap' | 'no_candidates';
  shared: Array<{ discoveryId: string; messageId: string; privateDelivered?: string; privateError?: string }>;
}

const labelForDestination = (id: string): string => {
  if (id.startsWith('qq:')) return `QQ 私聊 (${id.split(':')[1] || id})`;
  if (id.startsWith('wx:')) return `微信私聊 (${id.split(':')[1] || id})`;
  if (id.startsWith('tg:')) return `Telegram (${id.slice(3)})`;
  if (id.startsWith('feishu:')) return '飞书群/私聊 Webhook';
  return id;
};

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Restrict discovery private_share audience strictly to paired/verified personal IM destinations. */
function isPersonalImTarget(id: string): boolean {
  return id.startsWith('qq:') || id.startsWith('wx:') || id.startsWith('tg:');
}

function isTargetVerifiedPersonal(id: string, target: Pick<NotifierPort, 'isVerifiedPersonalTarget'> | undefined): boolean {
  if (!target || !isPersonalImTarget(id)) return false;
  if (target.isVerifiedPersonalTarget) return target.isVerifiedPersonalTarget();
  return id.startsWith('qq:') || id.startsWith('wx:');
}

export function listVerifiedPrivateShareTargets(notifier?: Pick<NotifierPort, 'namedTargets'>): ShareTargetInfo[] {
  const map = notifier?.namedTargets?.();
  if (!map) return [];
  const out: ShareTargetInfo[] = [];
  for (const [id, target] of map.entries()) {
    if (!isTargetVerifiedPersonal(id, target)) continue;
    out.push({ id, label: labelForDestination(id) });
  }
  return out;
}

function extractItemSourceKey(repo: DiscoveryRepo, item: DiscoveryDetail['items'][number] | undefined): string | undefined {
  if (!item) return undefined;
  try {
    const raw = JSON.parse(item.rawJson) as { _sourceKey?: unknown };
    if (typeof raw._sourceKey === 'string' && raw._sourceKey.trim()) return raw._sourceKey.trim();
  } catch {}
  return repo.listCursors().find((c) => c.source === item.source && c.accountScope === item.accountScope)?.sourceKey ?? `${item.source}:${item.accountScope}`;
}

function recomputeDiscoveryScores(repo: DiscoveryRepo, discoveryIds?: readonly string[], nowMs = Date.now()): void {
  const blockedKeys = repo.listBlockedSourceKeys?.() ?? [];
  const synthBlocked = blockedKeys.map((sourceKey, idx) => ({
    id: `blk_${idx}`, scope: 'user' as const, kind: 'block_source' as const, value: 1, sourceKey, createdAt: new Date(nowMs).toISOString(),
  }));
  const feedback = [...repo.listFeedback({ scope: 'user', limit: 200 }), ...repo.listFeedback({ scope: 'kith', limit: 100 }), ...synthBlocked];
  const blocked = new Set([...blockedKeys, ...feedback.filter((f) => f.kind === 'block_source' && f.sourceKey).map((f) => f.sourceKey!)]);
  const targets = discoveryIds?.length ? discoveryIds : repo.listDiscoveries({ limit: 80 }).map((d) => d.id);
  for (const id of targets) {
    const detail = repo.getDiscovery(id);
    if (!detail) continue;
    const keys = detail.items.map((it) => extractItemSourceKey(repo, it)).filter((k): k is string => Boolean(k));
    const matchedCursor = keys.find((k) => !blocked.has(k)) ?? keys[0];
    const score = scoreDiscoveryCandidate({
      discoveryId: id, sourceKey: matchedCursor, sourceCount: detail.discovery.sourceCount,
      publishedAt: detail.items[0]?.publishedAt, topics: detail.discovery.topics, feedback, nowMs,
    });
    repo.upsertResearch({ discoveryId: id, score });
  }
}

export async function deliverDiscoveryShares(deps: ShareDeps, nowMs = Date.now()): Promise<ShareBatchResult> {
  const settings = deps.getSettings();
  if (!settings.enabled || settings.pauseShare) return { skippedReason: 'disabled', shared: [] };
  const now = new Date(nowMs);
  if (isQuietHours(now, settings.quietHoursStart, settings.quietHoursEnd, settings.timezone)) {
    return { skippedReason: 'quiet_hours', shared: [] };
  }
  const dayStart = localDayStartIso(now, settings.timezone);
  const used = deps.repo.countSharesSince(dayStart);
  const remaining = Math.max(0, settings.maxSharesPerDay - used);
  if (remaining === 0) return { skippedReason: 'daily_cap', shared: [] };

  const candidateIds = deps.repo.listShareCandidateIds
    ? deps.repo.listShareCandidateIds({ minScore: 35, limit: Math.max(remaining * 4, 20) })
    : deps.repo.listDiscoveries({ limit: 50 })
        .filter((d) => ['candidate', 'researching', 'ready', 'shared'].includes(d.status))
        .map((d) => d.id);
  const ready: DiscoveryDetail[] = [];
  for (const id of candidateIds) {
    const detail = deps.repo.getDiscovery(id);
    if (detail && isShareCandidateReady(detail, detail.discovery.score)) ready.push(detail);
  }
  if (ready.length === 0) return { skippedReason: 'no_candidates', shared: [] };

  const privateTarget = settings.privateShareTarget?.trim();
  const rawPrivateNotifier = privateTarget ? deps.notifier?.namedTargets?.().get(privateTarget) : undefined;
  const targetNotifier = privateTarget && isTargetVerifiedPersonal(privateTarget, rawPrivateNotifier) ? rawPrivateNotifier : undefined;
  const shared: ShareBatchResult['shared'] = [];

  for (const detail of ready.slice(0, remaining)) {
    const { discovery: d } = detail;
    const messageId = `discovery-share-${d.id}-r${d.revision}`;
    const mainRes = deps.repo.reserveDelivery({
      discoveryId: d.id, revision: d.revision, destinationKind: 'main_chat', destinationTarget: 'main', messageId,
    });
    if (mainRes.deduplicated) continue;

    const card = formatDiscoveryShareCard(detail);
    if (deps.messageRepo && !deps.messageRepo.getById?.(messageId)) {
      const createdAt = new Date(nowMs).toISOString();
      try {
        deps.messageRepo.append({ id: messageId, sessionId: 'discovery-share', scopeId: 'main', role: 'assistant', content: card.mainChatMarkdown, createdAt }, card.mainChatMarkdown);
      } catch (err) {
        deps.repo.deleteDelivery(mainRes.record.id);
        throw err;
      }
      deps.eventBus?.emit('chat.done', { sessionId: 'discovery-share', scopeId: 'main', messageId, content: card.mainChatMarkdown, stopReason: 'end_turn' });
      deps.invalidateChatScope?.('main');
    }
    deps.repo.updateDelivery(mainRes.record.id, { status: 'accepted', messageId });
    deps.repo.upsertResearch({ discoveryId: d.id, status: 'shared' });

    const entry: ShareBatchResult['shared'][number] = { discoveryId: d.id, messageId };
    if (privateTarget && targetNotifier) {
      const imRes = deps.repo.reserveDelivery({
        discoveryId: d.id, revision: d.revision, destinationKind: 'private_im', destinationTarget: privateTarget,
      });
      if (!imRes.deduplicated) {
        if (!deps.enqueuePrivateNotice) {
          deps.repo.updateDelivery(imRes.record.id, { status: 'failed', error: 'private notice delivery not configured' });
          entry.privateError = 'private notice delivery not configured';
        } else {
          try {
            const fp = targetNotifier.recipientFingerprint?.() ?? sha256(privateTarget);
            const res = await deps.enqueuePrivateNotice({
              topicKey: `discovery:${d.id}`, title: card.title, body: card.privateImBody,
              channelId: privateTarget, fingerprint: fp, dedupeKey: `discovery_priv:${d.id}:r${d.revision}:${privateTarget}`,
            });
            if (res.status === 'delivered') {
              deps.repo.updateDelivery(imRes.record.id, { status: 'accepted', messageId: res.id });
              entry.privateDelivered = privateTarget;
            } else if (res.status === 'uncertain') {
              deps.repo.updateDelivery(imRes.record.id, { status: 'pending', messageId: res.id, error: '私享投递结果未知，等待核实' });
              entry.privateError = 'uncertain';
            } else if (res.status === 'queued') {
              deps.repo.updateDelivery(imRes.record.id, { status: 'pending', messageId: res.id });
            } else {
              const reason = res.channelStatus || res.status || 'failed';
              deps.repo.updateDelivery(imRes.record.id, { status: 'failed', error: reason });
              entry.privateError = reason;
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            deps.repo.updateDelivery(imRes.record.id, { status: 'failed', error: msg.slice(0, 160) });
            entry.privateError = msg;
          }
        }
      }
    }
    shared.push(entry);
  }
  return { shared };
}

export function applyDiscoveryFeedback(
  deps: ShareDeps,
  input: { discoveryId?: string; scope?: DiscoveryFeedbackScope; kind: DiscoveryFeedbackKind; note?: string; sourceKey?: string },
): { feedback: DiscoveryFeedbackRecord; discovery: DiscoveryRecord | null; taskId?: string } {
  const scope = input.scope ?? 'user';
  if (scope !== 'user' && input.kind === 'block_source') {
    throw new Error('模型无权修改用户屏蔽来源配置');
  }
  const detail = input.discoveryId ? deps.repo.getDiscovery(input.discoveryId) : null;
  let sourceKey = input.sourceKey;
  if (!sourceKey && input.kind === 'block_source' && detail?.items[0]) {
    sourceKey = extractItemSourceKey(deps.repo, detail.items[0]);
  }
  const topicNote = input.note || (detail?.discovery.topics[0] && (input.kind === 'more' || input.kind === 'less') ? detail.discovery.topics[0] : undefined);
  const feedback = deps.repo.recordFeedback({
    discoveryId: input.discoveryId, scope, kind: input.kind, value: 1, note: topicNote, sourceKey,
  });
  if (input.kind === 'dismiss' && input.discoveryId && scope === 'user') {
    deps.repo.upsertResearch({ discoveryId: input.discoveryId, status: 'dismissed', score: -50 });
  } else if (scope === 'user' || scope === 'kith') {
    recomputeDiscoveryScores(deps.repo, input.kind === 'block_source' ? undefined : input.discoveryId ? [input.discoveryId] : undefined);
  }
  let taskId: string | undefined;
  if (input.kind === 'dig_deeper' && detail && deps.dispatchResearchTask) {
    const d = detail.discovery;
    const res = deps.dispatchResearchTask(buildDiscoveryResearchTaskInput(detail, `disc-dig:${d.id}:r${d.revision}`));
    taskId = res.task.id;
    deps.repo.upsertResearch({ discoveryId: d.id, status: 'researching' });
  } else if (scope === 'user' && input.kind === 'make_video' && input.discoveryId && deps.onMakeVideo) {
    const created = deps.onMakeVideo(input.discoveryId, input.note);
    taskId = created?.taskId;
  }
  return { feedback, discovery: input.discoveryId ? (deps.repo.getDiscovery(input.discoveryId)?.discovery ?? null) : null, taskId };
}

export function resolveChatDiscoveryContext(deps: ShareDeps, userText: string): string | undefined {
  const explicitId = extractDiscoveryIdFromText(userText);
  let detail: DiscoveryDetail | null = null;
  if (explicitId) {
    detail = deps.repo.getDiscovery(explicitId);
    if (!detail) {
      const recentIds: string[] = [];
      for (const msg of deps.messageRepo?.listRecent(10, 'main').reverse() ?? []) {
        const hit = msg.id.startsWith('discovery-share-')
          ? deps.repo.findDiscoveryByMessageId(msg.id)?.discovery.id
          : extractDiscoveryIdFromText(msg.content);
        if (hit && !recentIds.includes(hit)) recentIds.push(hit);
      }
      return `[发现上下文提示] 未找到编号 ${explicitId}，禁止代操作或回退到其他发现${recentIds.length ? `（近期对话编号：${recentIds.slice(0, 3).join(', ')}）` : ''}。`;
    }
  } else if (deps.messageRepo) {
    for (const msg of deps.messageRepo.listRecent(10, 'main').reverse()) {
      if (msg.id.startsWith('discovery-share-')) {
        detail = deps.repo.findDiscoveryByMessageId(msg.id);
        if (detail) break;
      }
      const inContent = extractDiscoveryIdFromText(msg.content);
      if (inContent) {
        detail = deps.repo.getDiscovery(inContent);
        if (detail) break;
      }
    }
  }
  if (!detail) return undefined;
  const d = detail.discovery;
  const fb = parseNaturalDiscoveryFeedback(userText);
  const urls = detail.items.map((i) => `${i.source}: ${i.canonicalUrl ?? i.title}`).slice(0, 4).join(' | ');
  const facts = d.facts.length ? d.facts.join('；') : d.summary;
  const open = d.openQuestions.length ? ` | 待核实: ${d.openQuestions.join('；')}` : '';
  if (fb) {
    return `[发现只读意图提示 ${d.id}] 识别到可能操作 kind=${fb.kind}（标题: ${d.title}），上下文装配阶段未写入数据库也未派单；若用户确认执行，请通过界面按钮或明确指令提交。 | 核实依据: ${facts} | 原始出处: ${urls}`;
  }
  if (!explicitId && !isDiscoveryFollowupCue(userText)) return undefined;
  return `[发现原证上下文 ${d.id}] 标题: ${d.title} | 核实依据: ${facts}${open} | 原始出处: ${urls}（请直接结合上述证据用中文回答追问，无需让用户重新发链接）`;
}
