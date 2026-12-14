import type {
  EventInboxRecord,
  EventInboxRepo,
  EventPriority,
  EventSubscriptionRepo,
  ExternalActionRepo,
  IngestEventInput,
} from '../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../contracts/types.js';
import { platformName } from './platform-catalog.js';
import { parseWorkstreamNextAction } from './workstream-protocol.js';
import { LOGIN_REQUIRED_RE } from './workstream-recovery.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';

export interface EventRouterDeps {
  events: EventInboxRepo;
  subscriptions: EventSubscriptionRepo;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent'>;
  enqueueWork: (slug: string, key: string, opts: WorkstreamTriggerOptions, dueAt?: number) => void;
  notifyUser: (slug: string, title: string, body: string) => void;
}

export interface CarryEventData {
  eventIds: string[];
  events?: unknown[];
}

export interface EventSettlementResult {
  retryEventIds: string[];
  carryData?: CarryEventData;
}

const MAX_BATCH_SIZE = 5;
const normPlat = (p?: string): string => (p ? platformName(p).toLowerCase() : '');

function readEventIds(payloadJson: string): string[] {
  try {
    const p = JSON.parse(payloadJson) as { trigger?: { data?: { eventIds?: unknown } } };
    const ids = p.trigger?.data?.eventIds;
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function readStepRunIndex(payloadJson: string): number | undefined {
  try {
    const p = JSON.parse(payloadJson) as { runIndex?: unknown };
    return typeof p.runIndex === 'number' && Number.isFinite(p.runIndex) && p.runIndex > 0
      ? Math.floor(p.runIndex)
      : undefined;
  } catch {
    return undefined;
  }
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
  } catch {
    return undefined;
  }
}

function buildBatchSummary(batch: readonly EventInboxRecord[]): string {
  const head = batch[0];
  if (batch.length === 1) {
    return `[事件驱动 P${head.priority}] ${head.summary}（eventId=${head.id}${head.businessKey ? `, targetKey=${head.businessKey}` : ''}）。请先只读核对目标状态，再按工位权限执行；外发前必须调用 kith_action_reserve 并填写 targetKey。`;
  }
  const lines = batch.map((e, i) => `${i + 1}. [${e.platform ?? e.source}] ${e.title} (${e.businessKey ?? e.rawEventId})`);
  return `[批量事件 P${head.priority} · ${batch.length} 条 ${head.eventType}]\n${lines.join('\n')}\n请逐条核对线上状态并处理，外发前必须调用 kith_action_reserve（带 targetKey 防重）。`;
}

export class EventRouter {
  constructor(private readonly deps: EventRouterDeps) {}

  routeEvent(input: IngestEventInput): { routed: EventInboxRecord[]; deduplicated: number } {
    const targets = input.targetSlug
      ? [{ slug: input.targetSlug, priority: input.priority ?? 1 }]
      : this.deps.subscriptions
          .findMatchingSubscriptions(input.source, input.eventType, input.platform)
          .map((s) => ({ slug: s.targetSlug, priority: Math.min(input.priority ?? 1, s.priority) as EventPriority }));

    if (targets.length === 0) {
      const res = this.deps.events.ingest(input);
      return { routed: res.deduplicated ? [] : [res.record], deduplicated: res.deduplicated ? 1 : 0 };
    }

    const routed: EventInboxRecord[] = [];
    let deduplicated = 0;
    const touchedSlugs = new Set<string>();
    for (const target of targets) {
      const res = this.deps.events.ingest({ ...input, targetSlug: target.slug, priority: target.priority });
      if (res.deduplicated) {
        deduplicated += 1;
      } else {
        routed.push(res.record);
        touchedSlugs.add(target.slug);
      }
    }
    for (const slug of touchedSlugs) this.flushWorkstream(slug);
    return { routed, deduplicated };
  }

  flushWorkstream(slug: string): boolean {
    const pending = this.deps.events.listPendingBySlug(slug);
    const queued = pending.filter((e) => e.status === 'queued');
    if (queued.length === 0) return false;

    const top = queued[0];
    const batch = queued
      .filter((e) => e.eventType === top.eventType && e.priority === top.priority)
      .slice(0, MAX_BATCH_SIZE);
    const eventIds = batch.map((e) => e.id);
    const batchKey = `evt:${slug}:${eventIds.join(',')}`;
    const priority = Math.min(...batch.map((e) => e.priority)) as EventPriority;
    this.deps.enqueueWork(slug, batchKey, {
      source: top.source === 'monitor' ? 'monitor' : 'signal',
      priority,
      summary: buildBatchSummary(batch),
      targetPlatforms: [...new Set(batch.map((e) => e.platform).filter((p): p is string => Boolean(p)))],
      data: {
        eventIds,
        events: batch.map((e) => ({
          id: e.id, source: e.source, eventType: e.eventType, platform: e.platform,
          rawEventId: e.rawEventId, businessKey: e.businessKey, title: e.title,
          summary: e.summary, payload: JSON.parse(e.payloadJson),
        })),
      },
    });
    return true;
  }

  hasQueuedEvents(slug: string, eventIds: readonly string[]): boolean {
    if (!eventIds.length) return false;
    const queued = new Set(this.deps.events.listPendingBySlug(slug).filter((e) => e.status === 'queued').map((e) => e.id));
    return eventIds.some((id) => queued.has(id));
  }

  onTaskDispatched(task: TaskRecord): void {
    const eventIds = readEventIds(task.payloadJson);
    if (eventIds.length > 0) this.deps.events.markDispatched(eventIds, task.id);
  }

  private settleVerified(events: readonly EventInboxRecord[], actions: readonly { id: string; status: string; platform: string }[]): void {
    const confirmed = actions.filter((a) => a.status === 'confirmed');
    const groups = new Map<string, string[]>();
    for (const ev of events) {
      const hit = confirmed.find((a) => !ev.platform || normPlat(a.platform) === normPlat(ev.platform));
      const key = hit?.id ?? '';
      const arr = groups.get(key) ?? [];
      arr.push(ev.id);
      groups.set(key, arr);
    }
    for (const [actionId, ids] of groups) {
      this.deps.events.resolveByIds(ids, 'verified', undefined, actionId || undefined);
    }
  }

  onTaskCompleted(task: TaskRecord, receipt: TaskReceipt, rawOutput?: string): EventSettlementResult {
    const dispatched = this.deps.events.listDispatchedByTask(task.id);
    if (dispatched.length === 0) return { retryEventIds: [] };
    const slug = dispatched[0].targetSlug || (task.scopeId?.startsWith('ws:') ? task.scopeId.slice(3) : '');
    const actions = this.deps.actionRepo?.listRecent({ taskId: task.id, limit: 20 }) ?? [];
    const uncertain = actions.filter((a) => a.status === 'reserved' || a.status === 'uncertain');
    let remaining = dispatched;

    if (uncertain.length > 0) {
      const matched = new Map<string, string[]>();
      let catchAllActionId: string | undefined;
      for (const actItem of uncertain) {
        const plat = normPlat(actItem.platform);
        const hits = plat ? remaining.filter((e) => normPlat(e.platform) === plat) : [];
        if (hits.length === 0) { catchAllActionId = actItem.id; break; }
        const list = matched.get(actItem.id) ?? [];
        for (const h of hits) list.push(h.id);
        matched.set(actItem.id, list);
      }
      if (catchAllActionId) {
        this.deps.events.resolveByIds(remaining.map((e) => e.id), 'needs_check', '外发结果未确认，禁止自动重发', catchAllActionId);
        return { retryEventIds: [] };
      }
      const handled = new Set<string>();
      for (const [actId, ids] of matched) {
        this.deps.events.resolveByIds(ids, 'needs_check', '外发结果未确认，禁止自动重发', actId);
        for (const id of ids) handled.add(id);
      }
      remaining = remaining.filter((e) => !handled.has(e.id));
      if (remaining.length === 0) return { retryEventIds: [] };
    }

    const act = parseWorkstreamNextAction(rawOutput ?? '');
    const remIds = remaining.map((e) => e.id);
    if (receipt.status === 'done') {
      if (act?.action === 'ask_user') {
        this.deps.events.resolveByIds(remIds, 'needs_check', `等待人工确认：${act.reason.slice(0, 180)}`);
        return { retryEventIds: [] };
      }
      if (act?.action === 'wait' && act.waitFor === 'user') {
        this.deps.events.resolveByIds(remIds, 'needs_check', `等待用户回复：${act.reason.slice(0, 180)}`);
        return { retryEventIds: [] };
      }
      if (act?.action === 'wait' && (act.waitFor.startsWith('login') || act.waitFor === 'capability')) {
        this.deps.events.resolveByIds(remIds, 'queued', `等待环境恢复：${act.reason.slice(0, 180)}`);
        return { retryEventIds: [] };
      }
      if (act?.action === 'continue') {
        this.deps.events.resolveByIds(remIds, 'queued', `等待下一步续跑：${act.nextGoal.slice(0, 180)}`);
        return { retryEventIds: remIds, carryData: extractCarryEventData(task.payloadJson, remIds) ?? { eventIds: remIds } };
      }
      if (receipt.platformIssues?.length) {
        const failedPlats = new Set(receipt.platformIssues.map((p) => normPlat(p.platform)).filter(Boolean));
        const affected = remaining.filter((e) => !e.platform || failedPlats.size === 0 || failedPlats.has(normPlat(e.platform)));
        const succeeded = remaining.filter((e) => !affected.includes(e));
        if (succeeded.length > 0) this.settleVerified(succeeded, actions);
        const loginBlocked = receipt.platformIssues.some((p) => LOGIN_REQUIRED_RE.test(p.detail));
        const retryable = affected.filter((e) => !loginBlocked && e.attempts < 3);
        const needCheck = affected.filter((e) => !retryable.includes(e));
        const issueMsg = receipt.platformIssues.map((p) => `${p.platform}:${p.detail}`).join('；').slice(0, 200);
        if (needCheck.length > 0) this.deps.events.resolveByIds(needCheck.map((e) => e.id), 'needs_check', issueMsg);
        if (retryable.length > 0) {
          const retryIds = retryable.map((e) => e.id);
          this.deps.events.resolveByIds(retryIds, 'queued', issueMsg);
          return { retryEventIds: retryIds, carryData: extractCarryEventData(task.payloadJson, retryIds) ?? { eventIds: retryIds } };
        }
        return { retryEventIds: [] };
      }
      this.settleVerified(remaining, actions);
      if (slug) this.flushWorkstream(slug);
      return { retryEventIds: [] };
    }

    const errText = receipt.summary?.slice(0, 240) || '事件处理失败';
    const loginBlocked = LOGIN_REQUIRED_RE.test(errText);
    const retryable = remaining.filter((e) => !loginBlocked && e.attempts < 3);
    const exhausted = remaining.filter((e) => !retryable.includes(e));
    if (exhausted.length > 0) {
      const termStatus = loginBlocked ? 'needs_check' : 'failed';
      this.deps.events.resolveByIds(exhausted.map((e) => e.id), termStatus, errText);
      if (!loginBlocked && slug) {
        this.deps.notifyUser(slug, '事件处理多次失败', `连续 ${exhausted[0].attempts} 次处理失败（${exhausted[0].title}）：${errText}`);
      }
    }
    if (retryable.length > 0) {
      const retryIds = retryable.map((e) => e.id);
      this.deps.events.resolveByIds(retryIds, 'queued', errText);
      return { retryEventIds: retryIds, carryData: extractCarryEventData(task.payloadJson, retryIds) ?? { eventIds: retryIds } };
    }
    return { retryEventIds: [] };
  }

  reconcileOnStartup(isTaskActive: (taskId: string) => boolean, slugs: readonly string[]): number {
    const count = this.deps.events.recoverOrphanedDispatched(isTaskActive);
    for (const slug of slugs) this.flushWorkstream(slug);
    return count;
  }
}
