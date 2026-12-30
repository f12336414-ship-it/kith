import type { IngestEventInput, MonitorPlanRecord, MonitorPlanRepo } from '../../contracts/ports.js';
import { nextMonitorLocalOccurrence } from '../../contracts/monitor-calendar.js';
import type { EventRouter } from './event-router.js';

interface OccurrenceDeps {
  monitors: MonitorPlanRepo;
  router: Pick<EventRouter,'flushWorkstream'>;
  isStopped?: () => boolean;
  onMonitorTick?: (slug:string,info:{script:string;ok:boolean;triggered:boolean;summary:string;durationMs:number;at:string})=>void;
}

/** Claim the stable due instant and persist its inbox occurrence in the same SQLite commit.
 * A restart only has to resume the existing event router; no dispatch occurs before commit. */
export function commitScheduledOccurrence(deps: OccurrenceDeps, plan: MonitorPlanRecord, nowMs: number, startedAt: number, manual=false) {
  const checkedAt=new Date(nowMs).toISOString();
  const dueAt=manual?checkedAt:plan.nextRunAt;
  const occurrenceId=plan.id + ':' + (manual?'manual:':'due:') + dueAt;
  const nextRunAt=manual?plan.nextRunAt:plan.scheduleLocalTime && plan.scheduleTimeZone
    ? nextMonitorLocalOccurrence({scheduleLocalTime:plan.scheduleLocalTime,scheduleTimeZone:plan.scheduleTimeZone},Math.max(nowMs,Date.parse(dueAt)))
    : new Date(Math.max(nowMs,Date.parse(dueAt))+plan.intervalSec*1000).toISOString();
  const summary=`[定时计划 ${plan.name}] 执行本次已登记目标：${plan.target}`;
  const event: IngestEventInput={
    source:'scheduled_task',sourceAccount:plan.id,eventType:plan.eventType || 'schedule.due',
    rawEventId:occurrenceId,businessKey:'schedule:'+occurrenceId,targetSlug:plan.slug,planId:plan.id,
    platform:plan.platform,priority:plan.priority,requiredOutcome:'scheduled_execution',title:plan.name,summary,
    payload:{occurrenceId,dueAt,manual,objective:plan.target,planRevision:plan.planRevision??1,scheduleGeneration:plan.scheduleGeneration},
  };
  const committed=deps.monitors.commitPoll({
    planId:plan.id,expectedRevision:plan.planRevision??1,expectedNextRunAt:plan.nextRunAt,
    ok:true,checkedAt,nextRunAt,events:[event],
  });
  if(committed.stale) return {plan:committed.plan,inserted:0,deduplicated:0,triggered:false,error:'定时计划已修改、暂停或本次到期已受理'};
  // Already committed occurrence is durable even if the process stops before the flush.
  if(!deps.isStopped?.()) deps.router.flushWorkstream(plan.slug);
  const triggered=committed.inserted.length>0;
  deps.onMonitorTick?.(plan.slug,{script:plan.name,ok:true,triggered,summary:triggered?'本次定时触发已入队':'本次定时触发已存在',
    durationMs:Math.round(performance.now()-startedAt),at:checkedAt});
  return {plan:committed.plan,inserted:committed.inserted.length,deduplicated:committed.deduplicatedCount,triggered};
}
