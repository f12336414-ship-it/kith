import type { ExternalActionRecord } from '../contracts/external-action-types.js';
import type { EventInboxRecord, EventResolutionOp } from '../contracts/monitoring-types.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { normalizeExternalTargetKey } from './external-action-guard.js';
import { platformName } from './platform-catalog.js';
import { parseWorkstreamNextAction } from './workstream-protocol.js';
import { LOGIN_REQUIRED_RE } from './workstream-recovery.js';

export interface CarryEventData {
  eventIds: string[];
  events?: unknown[];
}

export interface EventSettlementPlan {
  slug: string;
  ops: EventResolutionOp[];
  retryEventIds: string[];
  carryData?: CarryEventData;
  shouldFlush: boolean;
  exhaustedNotice?: { slug: string; title: string; body: string };
}

const normPlat = (p?: string): string => (p ? platformName(p).toLowerCase() : '');
const GENERIC_SEGMENTS = new Set(['comment', 'post', 'reply', 'csdn', 'juejin', 'cnblogs', 'count', 'new', 'probe', 'email', 'event', 'comment_reply']);

export function readStepRunIndex(payloadJson: string): number | undefined {
  try {
    const p = JSON.parse(payloadJson) as { runIndex?: unknown };
    return typeof p.runIndex === 'number' && Number.isFinite(p.runIndex) && p.runIndex > 0 ? Math.floor(p.runIndex) : undefined;
  } catch { return undefined; }
}

export function extractCarryEventData(payloadJson: string, onlyEventIds?: readonly string[]): CarryEventData | undefined {
  try {
    const p = JSON.parse(payloadJson) as { trigger?: { data?: { eventIds?: unknown; events?: unknown } } };
    const rawIds = p.trigger?.data?.eventIds;
    if (!Array.isArray(rawIds)) return undefined;
    const allowed = onlyEventIds ? new Set(onlyEventIds) : null;
    const eventIds = rawIds.filter((x): x is string => typeof x === 'string' && (!allowed || allowed.has(x)));
    if (eventIds.length === 0) return undefined;
    const rawEvents = p.trigger?.data?.events;
    const events = Array.isArray(rawEvents)
      ? rawEvents.filter((ev) => Boolean(ev && typeof ev === 'object' && (!allowed || allowed.has(String((ev as { id?: unknown }).id ?? '')))))
      : undefined;
    return events?.length ? { eventIds, events } : { eventIds };
  } catch { return undefined; }
}

function canonicalEventTarget(ev: EventInboxRecord): string | undefined {
  return normalizeExternalTargetKey(ev.platform ?? '', 'reply', ev.businessKey ?? ev.rawEventId);
}

function eventDistinctIds(ev: EventInboxRecord): string[] {
  const out = new Set<string>();
  for (const field of [ev.id, ev.businessKey, ev.rawEventId]) {
    if (!field) continue;
    const lower = field.trim().toLowerCase();
    if (lower && !GENERIC_SEGMENTS.has(lower)) out.add(lower);
    const tail = lower.split(/[:/#]+/).pop();
    if (tail && tail.length >= 2 && !GENERIC_SEGMENTS.has(tail)) out.add(tail);
  }
  return [...out];
}

function matchesEventAction(ev: EventInboxRecord, action: ExternalActionRecord): boolean {
  if (ev.platform && action.platform && normPlat(ev.platform) !== normPlat(action.platform)) return false;
  const evCanon = canonicalEventTarget(ev);
  const actCanon = normalizeExternalTargetKey(action.platform, action.actionType, action.targetKey, action.targetHint);
  if (evCanon && actCanon) {
    if (evCanon === actCanon) return true;
    if (evCanon.startsWith('comment:') && actCanon.startsWith('comment:')) return false;
  }
  const exactActFields = [action.targetKey, action.externalId]
    .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
    .map((v) => v.trim().toLowerCase());
  const distinct = eventDistinctIds(ev);
  if (exactActFields.some((f) => distinct.includes(f))) return true;
  if (action.targetHint && !actCanon) {
    const hintToks = new Set(action.targetHint.toLowerCase().split(/[^a-z0-9_\u4e00-\u9fff-]+/).filter(Boolean));
    return distinct.some((d) => hintToks.has(d) || (d.length >= 4 && action.targetHint!.toLowerCase().includes(d)));
  }
  return false;
}

function textVerifiedSubset(candidates: readonly EventInboxRecord[], combinedText: string): Set<string> | null {
  if (candidates.length <= 1 || !combinedText.trim()) return null;
  const lower = combinedText.toLowerCase();
  const textToks = new Set(lower.split(/[^a-z0-9_\u4e00-\u9fff-]+/).filter(Boolean));
  const rawPer = candidates.map((ev) => ({
    id: ev.id,
    toks: [...eventDistinctIds(ev), ...(ev.title ? ev.title.toLowerCase().split(/[^a-z0-9_\u4e00-\u9fff-]+/).filter((t) => !GENERIC_SEGMENTS.has(t)) : [])],
  }));
  const freq = new Map<string, number>();
  for (const r of rawPer) for (const t of new Set(r.toks)) freq.set(t, (freq.get(t) ?? 0) + 1);
  const mentioned = new Set<string>();
  for (const r of rawPer) {
    const uniq = r.toks.filter((t) => (freq.get(t) ?? 0) < candidates.length);
    if (uniq.some((t) => textToks.has(t) || (t.length >= 4 && lower.includes(t)))) mentioned.add(r.id);
  }
  return mentioned.size > 0 && mentioned.size < candidates.length ? mentioned : null;
}

function planVerifiedOps(candidates: readonly EventInboxRecord[], actions: readonly ExternalActionRecord[], combinedText: string): EventResolutionOp[] {
  const ops: EventResolutionOp[] = [];
  const confirmed = actions.filter((a) => a.status === 'confirmed');
  const used = new Set<string>();
  const noActionsSubset = actions.length === 0 ? textVerifiedSubset(candidates, combinedText) : null;

  for (const ev of candidates) {
    let hit = confirmed.find((a) => !used.has(a.id) && matchesEventAction(ev, a));
    if (!hit && candidates.length === 1) {
      const evCanon = canonicalEventTarget(ev);
      hit = confirmed.find((a) => !used.has(a.id) && (!a.targetKey || !evCanon?.startsWith('comment:')) && (!ev.platform || normPlat(a.platform) === normPlat(ev.platform)));
    }
    if (hit) {
      used.add(hit.id);
      ops.push({ eventIds: [ev.id], status: 'verified', externalActionId: hit.id });
    } else if (actions.length > 0) {
      ops.push({ eventIds: [ev.id], status: 'needs_check', error: '本轮任务未见该事件的确认凭证，禁止标为已验证' });
    } else if (noActionsSubset && !noActionsSubset.has(ev.id)) {
      ops.push({ eventIds: [ev.id], status: 'needs_check', error: '回执仅确认部分事件，其余事件未核实' });
    } else {
      ops.push({ eventIds: [ev.id], status: 'verified' });
    }
  }
  return ops;
}

export function planEventSettlement(
  dispatched: readonly EventInboxRecord[],
  actions: readonly ExternalActionRecord[],
  task: TaskRecord,
  receipt: TaskReceipt,
  rawOutput?: string
): EventSettlementPlan {
  if (dispatched.length === 0) return { slug: '', ops: [], retryEventIds: [], shouldFlush: false };
  const slug = dispatched[0].targetSlug || (task.scopeId?.startsWith('ws:') ? task.scopeId.slice(3) : '');
  const uncertain = actions.filter((a) => a.status === 'reserved' || a.status === 'uncertain');
  const ops: EventResolutionOp[] = [];
  const handledIds = new Set<string>();

  for (const actItem of uncertain) {
    let hits = dispatched.filter((e) => !handledIds.has(e.id) && matchesEventAction(e, actItem));
    if (hits.length === 0 && actItem.platform) {
      const plat = normPlat(actItem.platform);
      hits = dispatched.filter((e) => !handledIds.has(e.id) && normPlat(e.platform) === plat && (!actItem.targetKey || !canonicalEventTarget(e)?.startsWith('comment:')));
    }
    if (hits.length === 0) {
      hits = dispatched.filter((e) => !handledIds.has(e.id) && (!actItem.targetKey || !canonicalEventTarget(e)?.startsWith('comment:')));
    }
    if (hits.length === 0) continue;
    const ids = hits.map((h) => h.id);
    for (const id of ids) handledIds.add(id);
    ops.push({ eventIds: ids, status: 'needs_check', error: '外发结果未确认，禁止自动重发', externalActionId: actItem.id });
  }

  const remaining = dispatched.filter((e) => !handledIds.has(e.id));
  if (remaining.length === 0) return { slug, ops, retryEventIds: [], shouldFlush: false };
  const act = parseWorkstreamNextAction(rawOutput ?? '');
  const remIds = remaining.map((e) => e.id);
  const combinedText = `${receipt.summary ?? ''}\n${rawOutput ?? ''}`;

  if (receipt.status === 'done') {
    if (act?.action === 'ask_user') {
      ops.push({ eventIds: remIds, status: 'needs_check', error: `等待人工确认：${act.reason.slice(0, 180)}` });
      return { slug, ops, retryEventIds: [], shouldFlush: false };
    }
    if (act?.action === 'wait' && act.waitFor === 'user') {
      ops.push({ eventIds: remIds, status: 'needs_check', error: `等待用户回复：${act.reason.slice(0, 180)}` });
      return { slug, ops, retryEventIds: [], shouldFlush: false };
    }
    if (act?.action === 'wait' && (act.waitFor.startsWith('login') || act.waitFor === 'capability')) {
      ops.push({ eventIds: remIds, status: 'queued', error: `等待环境恢复：${act.reason.slice(0, 180)}` });
      return { slug, ops, retryEventIds: [], shouldFlush: false };
    }
    if (act?.action === 'continue') {
      ops.push({ eventIds: remIds, status: 'queued', error: `等待下一步续跑：${act.nextGoal.slice(0, 180)}` });
      return { slug, ops, retryEventIds: remIds, carryData: extractCarryEventData(task.payloadJson, remIds) ?? { eventIds: remIds }, shouldFlush: false };
    }
    if (receipt.platformIssues?.length) {
      const failedPlats = new Set(receipt.platformIssues.map((p) => normPlat(p.platform)).filter(Boolean));
      const affected = remaining.filter((e) => !e.platform || failedPlats.size === 0 || failedPlats.has(normPlat(e.platform)));
      const succeeded = remaining.filter((e) => !affected.includes(e));
      if (succeeded.length > 0) ops.push(...planVerifiedOps(succeeded, actions, combinedText));
      const loginBlocked = receipt.platformIssues.some((p) => LOGIN_REQUIRED_RE.test(p.detail));
      const retryable = affected.filter((e) => !loginBlocked && e.attempts < 3);
      const needCheck = affected.filter((e) => !retryable.includes(e));
      const issueMsg = receipt.platformIssues.map((p) => `${p.platform}:${p.detail}`).join('；').slice(0, 200);
      if (needCheck.length > 0) ops.push({ eventIds: needCheck.map((e) => e.id), status: 'needs_check', error: issueMsg });
      if (retryable.length > 0) {
        const retryIds = retryable.map((e) => e.id);
        ops.push({ eventIds: retryIds, status: 'queued', error: issueMsg });
        return { slug, ops, retryEventIds: retryIds, carryData: extractCarryEventData(task.payloadJson, retryIds) ?? { eventIds: retryIds }, shouldFlush: false };
      }
      return { slug, ops, retryEventIds: [], shouldFlush: false };
    }
    ops.push(...planVerifiedOps(remaining, actions, combinedText));
    return { slug, ops, retryEventIds: [], shouldFlush: Boolean(slug) };
  }

  const errText = receipt.summary?.slice(0, 240) || '事件处理失败';
  const loginBlocked = LOGIN_REQUIRED_RE.test(errText);
  const retryable = remaining.filter((e) => !loginBlocked && e.attempts < 3);
  const exhausted = remaining.filter((e) => !retryable.includes(e));
  let exhaustedNotice: EventSettlementPlan['exhaustedNotice'];
  if (exhausted.length > 0) {
    ops.push({ eventIds: exhausted.map((e) => e.id), status: loginBlocked ? 'needs_check' : 'failed', error: errText });
    if (!loginBlocked && slug) {
      exhaustedNotice = { slug, title: '事件处理多次失败', body: `连续 ${exhausted[0].attempts} 次处理失败（${exhausted[0].title}）：${errText}` };
    }
  }
  if (retryable.length > 0) {
    const retryIds = retryable.map((e) => e.id);
    ops.push({ eventIds: retryIds, status: 'queued', error: errText });
    return { slug, ops, retryEventIds: retryIds, carryData: extractCarryEventData(task.payloadJson, retryIds) ?? { eventIds: retryIds }, shouldFlush: false, exhaustedNotice };
  }
  return { slug, ops, retryEventIds: [], shouldFlush: false, exhaustedNotice };
}
