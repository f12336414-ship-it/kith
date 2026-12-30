import { scheduledExecutionOp } from './scheduled-evidence.js';
import { isUnverifiedExternalAction, type ExternalActionRecord } from '../../contracts/external-action-types.js';
import type { EventInboxRecord, EventResolutionOp } from '../../contracts/monitoring-types.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import { isTrustedActionEvidence, normalizeExternalTargetKey } from '../tasks/external-action-guard.js';
import { platformName } from './platform-catalog.js';
import { executionReportForTask, stripWorkstreamReportBlock } from './workstream-result.js';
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
const POST_COUNT_KEY_RE = /^([^:]+):post:([^:]+):count:(\d+)$/i;
export function parsePostCountKey(businessKey?: string): { platform: string; postId: string; count: number } | null {
  const m = businessKey ? POST_COUNT_KEY_RE.exec(businessKey.trim()) : null;
  if (!m) return null;
  const count = Number.parseInt(m[3], 10);
  return Number.isFinite(count) ? { platform: m[1].toLowerCase(), postId: m[2], count } : null;
}

export function isReplyActionType(actionType?: string): boolean {
  const clean = (actionType ?? '').trim().toLowerCase();
  return clean === 'reply' || clean === 'comment_reply' || clean === 'reply_comment';
}

export function actionReferencesPost(action: Pick<ExternalActionRecord, 'externalUrl' | 'targetHint'>, postId: string): boolean {
  const esc = postId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[/#?=&:])${esc}(?:$|[/#?=&:.])`);
  return [action.externalUrl, action.targetHint].some((v) => typeof v === 'string' && re.test(v));
}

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

function extractPayloadField(ev: EventInboxRecord, ...keys: string[]): string | undefined {
  try {
    const p = JSON.parse(ev.payloadJson || '{}') as Record<string, unknown>;
    for (const k of keys) {
      if (typeof p[k] === 'string' && p[k].trim()) return p[k].trim().toLowerCase();
    }
  } catch {}
  return undefined;
}

function canonicalEventTarget(ev: EventInboxRecord): string | undefined {
  const intent = extractPayloadField(ev, 'publishIntentId', 'publish_intent_id');
  if (intent) return `intent:${intent}`;
  const hint = ev.businessKey ?? extractPayloadField(ev, 'targetKey', 'commentId') ?? ev.rawEventId;
  return normalizeExternalTargetKey(ev.platform ?? '', 'reply', hint);
}

function eventDistinctIds(ev: EventInboxRecord): string[] {
  const out = new Set<string>();
  const intent = extractPayloadField(ev, 'publishIntentId', 'publish_intent_id');
  if (intent) out.add(`intent:${intent}`);
  for (const field of [ev.businessKey, ev.rawEventId]) {
    if (!field) continue;
    const lower = field.trim().toLowerCase();
    if (lower && !GENERIC_SEGMENTS.has(lower)) out.add(lower);
    const tail = lower.split(/[:/#]+/).pop();
    if (tail && tail.length >= 2 && !GENERIC_SEGMENTS.has(tail)) out.add(tail);
  }
  return [...out];
}

function matchesEventAction(ev: EventInboxRecord, action: ExternalActionRecord): boolean {
  if (ev.targetSlug && action.scopeId && action.scopeId !== 'ws:' + ev.targetSlug) return false;
  if (ev.platform && action.platform && normPlat(ev.platform) !== normPlat(action.platform)) return false;
  const evAccount = extractPayloadField(ev, 'account', 'platformAccount', 'accountHandle');
  if (evAccount && action.account && evAccount !== action.account.trim().toLowerCase()) return false;
  if (ev.platform === 'email' && ev.sourceAccount.includes('@') && action.account &&
      ev.sourceAccount.trim().toLowerCase() !== action.account.trim().toLowerCase()) return false;
  const evCanon = canonicalEventTarget(ev);
  const actTargetCanon = normalizeExternalTargetKey(action.platform, action.actionType, action.targetKey, action.targetHint);
  const actIntentCanon = action.publishIntentId ? `intent:${action.publishIntentId.toLowerCase()}` : undefined;
  const actCanon = evCanon?.startsWith('intent:') ? (actIntentCanon ?? actTargetCanon) : (actTargetCanon ?? actIntentCanon);
  if (evCanon && actCanon) {
    if (evCanon === actCanon) return true;
    if ((evCanon.startsWith('comment:') || evCanon.startsWith('intent:')) &&
        (actCanon.startsWith('comment:') || actCanon.startsWith('intent:'))) return false;
  }
  const exactActFields = [action.targetKey, action.publishIntentId ? `intent:${action.publishIntentId}` : undefined, action.externalId]
    .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
    .map((v) => v.trim().toLowerCase());
  const distinct = eventDistinctIds(ev);
  if (exactActFields.some((f) => distinct.includes(f))) return true;
  const postTarget = parsePostCountKey(ev.businessKey);
  return Boolean(postTarget && isReplyActionType(action.actionType) && actionReferencesPost(action, postTarget.postId));
}

function hasReadOnlyProof(
  ev: EventInboxRecord,
  actions: readonly ExternalActionRecord[],
  receipt: TaskReceipt,
  rawOutput?: string,
): boolean {
  if (actions.some((a) => (a.evidenceSource === 'verified_readonly' || a.evidenceSource === 'adapter') && a.status === 'confirmed' && matchesEventAction(ev, a))) {
    return true;
  }
  if (receipt.artifactPath) return true;
  const text = stripWorkstreamReportBlock(rawOutput ?? '');
  return receipt.status === 'done' && text.length >= 20;
}

function planVerifiedOps(
  candidates: readonly EventInboxRecord[],
  actions: readonly ExternalActionRecord[],
  receipt: TaskReceipt,
  rawOutput?: string,
): EventResolutionOp[] {
  const ops: EventResolutionOp[] = [];
  const confirmed = actions.filter((a) => a.status === 'confirmed');
  const used = new Set<string>();

  for (const ev of candidates) {
    const reqOutcome = ev.requiredOutcome ?? 'action_confirmed';
    if (['scheduled_execution','trigger_execution'].includes(reqOutcome)) { ops.push(scheduledExecutionOp(ev,actions,receipt)); continue; }
    if (reqOutcome === 'read_only') {
      if (hasReadOnlyProof(ev, actions, receipt, rawOutput)) {
        ops.push({ eventIds: [ev.id], status: 'verified', settlementReason: 'read_only_checked' });
      } else {
        ops.push({
          eventIds: [ev.id], status: 'needs_check',
          settlementReason: 'missing_readonly_evidence',
          error: '只读核验任务缺少可验证检查证据或产物，保留待核实',
        });
      }
      continue;
    }
    const hit = confirmed.find((a) => !used.has(a.id) && matchesEventAction(ev, a));
    if (hit && isTrustedActionEvidence(hit)) {
      used.add(hit.id);
      ops.push({ eventIds: [ev.id], status: 'verified', externalActionId: hit.id, settlementReason: 'confirmed_action_match' });
    } else if (hit) {
      used.add(hit.id);
      ops.push({ eventIds: [ev.id], status: 'needs_check', externalActionId: hit.id, settlementReason: 'unverified_model_evidence', error: '仅存在模型自报回执，缺少适配器/只读核验/人工可信凭证' });
    } else {
      ops.push({
        eventIds: [ev.id], status: 'needs_check',
        settlementReason: actions.length > 0 ? 'no_matching_confirmed_action' : 'no_confirmed_action_evidence',
        error: actions.length > 0 ? '本轮任务未见匹配该业务目标的确认凭证，禁止标为已验证' : '缺少可信外发确认凭证，禁止凭自然语言标为已验证',
      });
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
  const uncertain = actions.filter((a) => a.status === 'reserved' || a.status === 'uncertain' || (a.status === 'failed_safe' && isUnverifiedExternalAction(a)));
  const ops: EventResolutionOp[] = [];
  const handledIds = new Set<string>();
  const attemptMap = new Map(dispatched.map((e) => [e.id, e.attemptVersion ?? e.attempts]));
  const attachCond = (list: EventResolutionOp[]): EventResolutionOp[] => list.map((op) => ({
    ...op,
    expectedTaskId: task.id,
    expectedAttempts: Object.fromEntries(op.eventIds.map((id) => [id, attemptMap.get(id) ?? 0])),
  }));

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
    const unverifiedSafe = actItem.status === 'failed_safe';
    ops.push({
      eventIds: ids, status: 'needs_check', externalActionId: actItem.id,
      error: unverifiedSafe ? '模型自报未生效但缺少可信核验，禁止自动重发' : '外发结果未确认，禁止自动重发',
      settlementReason: unverifiedSafe ? 'unverified_model_evidence' : 'uncertain_external_action',
    });
  }

  const confirmed = actions.filter((a) => a.status === 'confirmed');
  const usedConfirmed = new Set<string>();
  for (const ev of dispatched) {
    if (handledIds.has(ev.id) || ['read_only','scheduled_execution','trigger_execution'].includes(ev.requiredOutcome ?? 'action_confirmed')) continue;
    const hit = confirmed.find((a) => !usedConfirmed.has(a.id) && matchesEventAction(ev, a));
    if (!hit) continue;
    usedConfirmed.add(hit.id);
    handledIds.add(ev.id);
    if (isTrustedActionEvidence(hit)) {
      ops.push({ eventIds: [ev.id], status: 'verified', externalActionId: hit.id, settlementReason: 'confirmed_action_match' });
    } else {
      ops.push({ eventIds: [ev.id], status: 'needs_check', externalActionId: hit.id, settlementReason: 'unverified_model_evidence', error: '仅存在模型自报回执，缺少适配器/只读核验/人工可信凭证' });
    }
  }

  const remaining = dispatched.filter((e) => !handledIds.has(e.id));
  if (remaining.length === 0) return { slug, ops: attachCond(ops), retryEventIds: [], shouldFlush: Boolean(slug && ops.some((o) => o.status === 'verified')) };
  const act = executionReportForTask(task,receipt,rawOutput??'');
  const remIds = remaining.map((e) => e.id);

  if (receipt.status === 'done') {
    if ((act?.status === 'blocked' && act.blocker === 'user')) {
      ops.push({ eventIds: remIds, status: 'needs_check', error: `等待人工确认：${act.summary.slice(0, 180)}`, settlementReason: 'ask_user' });
      return { slug, ops: attachCond(ops), retryEventIds: [], shouldFlush: false };
    }
    if (act?.status === 'blocked' && (act.blocker.startsWith('login') || act.blocker === 'capability')) {
      ops.push({ eventIds: remIds, status: 'queued', error: `等待环境恢复：${act.summary.slice(0, 180)}`, settlementReason: 'wait_env' });
      return { slug, ops: attachCond(ops), retryEventIds: [], shouldFlush: false };
    }
    if (act?.status === 'blocked') {
      ops.push({ eventIds:remIds,status:'needs_check',error:act.summary.slice(0,180),settlementReason:'execution_blocked' });
      return {slug,ops:attachCond(ops),retryEventIds:[],shouldFlush:false};
    }
    if (act?.status === 'incomplete') {
      if (task.effectStarted) {
        ops.push({ eventIds: remIds, status: 'needs_check', error: '已有副作用，剩余事件须核对真实回执，不自动重复执行。', settlementReason: 'effect_started' });
        return { slug, ops: attachCond(ops), retryEventIds: [], shouldFlush: false };
      }
      ops.push({ eventIds: remIds, status: 'queued', error: '当前已登记片段尚未完成，等待协调层安全续查。', settlementReason: 'continue_step' });
      return { slug, ops: attachCond(ops), retryEventIds: remIds, carryData: extractCarryEventData(task.payloadJson, remIds) ?? { eventIds: remIds }, shouldFlush: false };
    }
    if (receipt.platformIssues?.length) {
      const failedPlats = new Set(receipt.platformIssues.map((p) => normPlat(p.platform)).filter(Boolean));
      const affected = remaining.filter((e) => !e.platform || failedPlats.size === 0 || failedPlats.has(normPlat(e.platform)));
      const succeeded = remaining.filter((e) => !affected.includes(e));
      if (succeeded.length > 0) ops.push(...planVerifiedOps(succeeded, actions, receipt, rawOutput));
      const loginBlocked = receipt.platformIssues.some((p) => LOGIN_REQUIRED_RE.test(p.detail));
      const retryable = affected.filter((e) => !task.effectStarted && !loginBlocked && e.attempts < 3);
      const needCheck = affected.filter((e) => !retryable.includes(e));
      const issueMsg = receipt.platformIssues.map((p) => `${p.platform}:${p.detail}`).join('；').slice(0, 200);
      if (needCheck.length > 0) ops.push({ eventIds: needCheck.map((e) => e.id), status: 'needs_check', error: issueMsg, settlementReason: 'platform_issue' });
      if (retryable.length > 0) {
        const retryIds = retryable.map((e) => e.id);
        ops.push({ eventIds: retryIds, status: 'queued', error: issueMsg, settlementReason: 'retry_platform_issue' });
        return { slug, ops: attachCond(ops), retryEventIds: retryIds, carryData: extractCarryEventData(task.payloadJson, retryIds) ?? { eventIds: retryIds }, shouldFlush: false };
      }
      return { slug, ops: attachCond(ops), retryEventIds: [], shouldFlush: false };
    }
    ops.push(...planVerifiedOps(remaining, actions, receipt, rawOutput));
    return { slug, ops: attachCond(ops), retryEventIds: [], shouldFlush: Boolean(slug) };
  }

  const errText = receipt.summary?.slice(0, 240) || '事件处理失败';
  const loginBlocked = LOGIN_REQUIRED_RE.test(errText);
  const retryable = remaining.filter((e) => !task.effectStarted && !loginBlocked && e.attempts < 3);
  const exhausted = remaining.filter((e) => !retryable.includes(e));
  let exhaustedNotice: EventSettlementPlan['exhaustedNotice'];
  if (exhausted.length > 0) {
    ops.push({ eventIds: exhausted.map((e) => e.id), status: loginBlocked ? 'needs_check' : 'failed', error: errText, settlementReason: loginBlocked ? 'login_required' : 'attempts_exhausted' });
    if (!loginBlocked && slug) {
      exhaustedNotice = { slug, title: '事件处理多次失败', body: `连续 ${exhausted[0].attempts} 次处理失败（${exhausted[0].title}）：${errText}` };
    }
  }
  if (retryable.length > 0) {
    const retryIds = retryable.map((e) => e.id);
    ops.push({ eventIds: retryIds, status: 'queued', error: errText, settlementReason: 'retry_failed_task' });
    return { slug, ops: attachCond(ops), retryEventIds: retryIds, carryData: extractCarryEventData(task.payloadJson, retryIds) ?? { eventIds: retryIds }, shouldFlush: false, exhaustedNotice };
  }
  return { slug, ops: attachCond(ops), retryEventIds: [], shouldFlush: false, exhaustedNotice };
}
