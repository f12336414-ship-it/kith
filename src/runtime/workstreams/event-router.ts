import type {
  EventInboxRecord,
  EventInboxRepo,
  EventPriority,
  EventSubscriptionRepo,
  ExternalActionRepo,
  IngestEventInput,
  MonitorPlanRepo,
  PendingWorkAction,
} from '../../contracts/ports.js';
import type { TaskReceipt, TaskRecord } from '../../contracts/types.js';
import {
  extractCarryEventData,
  planEventSettlement,
  readStepRunIndex,
  type CarryEventData,
  type EventSettlementPlan,
} from './event-settlement.js';
import type { WorkstreamTriggerOptions } from './workstream-schedule.js';

export { extractCarryEventData, readStepRunIndex, type CarryEventData, type EventSettlementPlan };

export interface EventRouterDeps {
  events: EventInboxRepo;
  subscriptions: EventSubscriptionRepo;
  monitors?: Pick<MonitorPlanRepo,'getPlan'>;
  actionRepo?: Pick<ExternalActionRepo, 'listRecent' | 'listByTask'>;
  listPendingActions?: () => PendingWorkAction[];
  enqueueWork: (slug: string, key: string, opts: WorkstreamTriggerOptions, dueAt?: number) => void;
  notifyUser: (slug: string, title: string, body: string) => void;
}

const MAX_BATCH_SIZE = 5;

function matchesSubscriptionPattern(pattern: string | undefined, input: IngestEventInput): boolean {
  const clean = pattern?.trim();
  if (!clean) return true;
  const hay = `${input.title}\n${input.summary}\n${JSON.stringify(input.payload ?? {})}`;
  try {
    return new RegExp(clean, 'i').test(hay);
  } catch {
    return hay.toLowerCase().includes(clean.toLowerCase());
  }
}

function readEventIds(payloadJson: string): string[] {
  try {
    const p = JSON.parse(payloadJson) as { data?: { eventIds?: unknown }; trigger?: { data?: { eventIds?: unknown } } };
    const ids = p.trigger?.data?.eventIds ?? p.data?.eventIds;
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function buildBatchSummary(batch: readonly EventInboxRecord[]): string {
  const head = batch[0];
  if (head.source==='scheduled_task'||head.source==='webhook') return head.summary;
  if (batch.length === 1) {
    return `[事件驱动 P${head.priority}] ${head.summary}（eventId=${head.id}${head.businessKey ? `, targetKey=${head.businessKey}` : ''}）。请先只读核对目标状态，再按工位权限执行；外发前必须调用 kith_action_reserve 并填写 targetKey。`;
  }
  const lines = batch.map((e, i) => `${i + 1}. [${e.platform ?? e.source}] ${e.title} (${e.businessKey ?? e.rawEventId})`);
  return `[批量事件 P${head.priority} · ${batch.length} 条 ${head.eventType}]\n${lines.join('\n')}\n请逐条核对线上状态并处理，外发前必须调用 kith_action_reserve（带 targetKey 防重）。`;
}

export class EventRouter {
  constructor(private readonly deps: EventRouterDeps) {}

  expandEventsForCommit(inputs: readonly IngestEventInput[]): IngestEventInput[] {
    const out: IngestEventInput[] = [];
    for (const input of inputs) {
      if (input.targetSlug) {
        out.push(input);
        continue;
      }
      const subs = this.deps.subscriptions
        .findMatchingSubscriptions(input.source, input.eventType, input.platform)
        .filter((s) => matchesSubscriptionPattern(s.matchPattern, input));
      for (const s of subs) {
        out.push({ ...input, targetSlug: s.targetSlug, priority: Math.min(input.priority ?? 1, s.priority) as EventPriority });
      }
    }
    return out;
  }

  routeEvent(input: IngestEventInput): { routed: EventInboxRecord[]; deduplicated: number } {
    const targets = input.targetSlug
      ? [{ slug: input.targetSlug, priority: input.priority ?? 1 }]
      : this.deps.subscriptions
          .findMatchingSubscriptions(input.source, input.eventType, input.platform)
          .filter((s) => matchesSubscriptionPattern(s.matchPattern, input))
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

  private ownedEventIdsForSlug(slug: string): Set<string> {
    const owned = new Set<string>();
    const pending = this.deps.listPendingActions?.() ?? [];
    for (const item of pending) {
      if (item.slug !== slug || item.key.startsWith('evt:')) continue;
      for (const id of readEventIds(item.payloadJson)) owned.add(id);
    }
    return owned;
  }

  private hasDelayedRetryForSlug(slug: string, eventType: string, now: number): boolean {
    const pending = this.deps.listPendingActions?.() ?? [];
    return pending.some((item) => {
      if (item.slug !== slug || !item.key.startsWith('retry:') || item.dueAt <= now) return false;
      const ids = readEventIds(item.payloadJson);
      if (ids.length === 0) return true;
      return this.deps.events.listPendingBySlug(slug).some((e) => ids.includes(e.id) && e.eventType === eventType);
    });
  }

  private canDispatch(event: EventInboxRecord): boolean {
    if(event.source!=='scheduled_task') return true;
    if(!event.planId) return false;
    const plan=this.deps.monitors?.getPlan(event.planId);
    return !!plan && plan.slug===event.targetSlug && ['active','error'].includes(plan.status);
  }

  flushWorkstream(slug: string): boolean {
    const pending = this.deps.events.listPendingBySlug(slug);
    if (pending.some((e) => e.status === 'dispatched')) return false;
    const owned = this.ownedEventIdsForSlug(slug);
    const queued = pending.filter((e) => e.status === 'queued' && !owned.has(e.id) && this.canDispatch(e));
    if (queued.length === 0) return false;

    const top = queued[0];
    if (this.hasDelayedRetryForSlug(slug, top.eventType, Date.now())) return false;
    const batch = ['scheduled_task','webhook'].includes(top.source) ? [top] : queued
      .filter((e) => !['scheduled_task','webhook'].includes(e.source) && e.eventType === top.eventType && e.priority === top.priority)
      .slice(0, MAX_BATCH_SIZE);
    const eventIds = batch.map((e) => e.id);
    const batchKey = `evt:${slug}:${eventIds.join(',')}`;
    const priority = Math.min(...batch.map((e) => e.priority)) as EventPriority;
    const dueAt = Math.min(Date.now(), Date.parse(batch[0].discoveredAt) || Date.now());
    this.deps.enqueueWork(slug, batchKey, {
      source: top.source==='scheduled_task' ? 'wakeup' : top.source === 'webhook' ? 'webhook' : top.source === 'monitor' ? 'monitor' : 'signal',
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
    }, dueAt);
    return true;
  }

  hasQueuedEvents(slug: string, eventIds: readonly string[]): boolean {
    if (!eventIds.length) return false;
    const queued = new Set(this.deps.events.listPendingBySlug(slug).filter((e) => e.status === 'queued' && this.canDispatch(e)).map((e) => e.id));
    return eventIds.some((id) => queued.has(id));
  }

  onTaskDispatched(task: TaskRecord): void {
    const eventIds = readEventIds(task.payloadJson);
    if (eventIds.length > 0) this.deps.events.markDispatched(eventIds, task.id);
  }

  onTaskCancelled(taskId: string): number {
    return this.deps.events.resolveByTask(taskId, 'needs_check', '任务已取消，已冻结事件等待人工确认或重派', undefined, 'task_cancelled');
  }

  planTaskCompletion(task: TaskRecord, receipt: TaskReceipt, rawOutput?: string): EventSettlementPlan {
    const dispatched = this.deps.events.listDispatchedByTask(task.id);
    if (dispatched.length === 0) return { slug: '', ops: [], retryEventIds: [], shouldFlush: false };
    const actions = this.deps.actionRepo?.listByTask?.(task.id) ?? this.deps.actionRepo?.listRecent({ taskId: task.id, limit: 500 }) ?? [];
    return planEventSettlement(dispatched, actions, task, receipt, rawOutput);
  }

  onTaskCompleted(task: TaskRecord, receipt: TaskReceipt, rawOutput?: string): EventSettlementPlan {
    const plan = this.planTaskCompletion(task, receipt, rawOutput);
    for (const op of plan.ops) {
      this.deps.events.resolveByIds(op.eventIds, op.status, op.error, op.externalActionId, {
        taskId: op.expectedTaskId,
        attempts: op.expectedAttempts,
        settlementReason: op.settlementReason,
      });
    }
    if (plan.exhaustedNotice) {
      this.deps.notifyUser(plan.exhaustedNotice.slug, plan.exhaustedNotice.title, plan.exhaustedNotice.body);
    }
    if (plan.shouldFlush && plan.slug) this.flushWorkstream(plan.slug);
    return plan;
  }

  flushAllPending(slugs: readonly string[]): number {
    let flushed = 0;
    for (const slug of slugs) if (this.flushWorkstream(slug)) flushed += 1;
    return flushed;
  }

  reconcileOnStartup(isTaskActive: (taskId: string) => boolean, slugs: readonly string[]): number {
    const count = this.deps.events.recoverOrphanedDispatched(isTaskActive);
    for (const slug of slugs) this.flushWorkstream(slug);
    return count;
  }
}
