import type { EventInboxRecord, EventInboxRepo, MonitorPlanRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';

type State='active'|'defer'|'cancel';
export type ScheduledTaskDeps={events:Pick<EventInboxRepo,'listByTask'>;monitors:Pick<MonitorPlanRepo,'getPlan'>};

export function scheduledOccurrenceState(event:EventInboxRecord,monitors:Pick<MonitorPlanRepo,'getPlan'>):State {
  if(event.source!=='scheduled_task') return 'active';
  if(!event.planId) return 'cancel';
  const plan=monitors.getPlan(event.planId);
  if(!plan || plan.kind!=='scheduled_task' || plan.slug!==event.targetSlug || plan.status==='disabled') return 'cancel';
  try {
    const p=JSON.parse(event.payloadJson);
    if(!plan.scheduleGeneration || p.scheduleGeneration!==plan.scheduleGeneration || p.objective!==plan.target) return 'cancel';
  } catch { return 'cancel'; }
  return plan.status==='paused'?'defer':'active';
}

/** Bound to durable inbox rows, never model-authored objective metadata. Read-only safety reconciliation
 * is still allowed for a revoked plan; a new effect is not. */
export function scheduledTaskState(task:TaskRecord,deps:ScheduledTaskDeps):State {
  let p;
  try { p=JSON.parse(task.payloadJson); } catch { return 'cancel'; }
  if(p.recoveryMode==='reconcile_readonly' && task.capabilityCeiling?.readOnly===true) return 'active';
  const events=deps.events.listByTask(task.id).filter(e=>e.source==='scheduled_task');
  const declaresSchedule=(Array.isArray(p.trigger?.data?.events) && p.trigger.data.events.some((e:{source?:string})=>e?.source==='scheduled_task'))
    || (p.trigger?.source==='wakeup' && typeof p.trigger.summary==='string' && p.trigger.summary.startsWith('[定时计划 '));
  if(!events.length) return declaresSchedule?'cancel':'active';
  if(events.some(e=>e.taskId!==task.id || e.targetSlug!==task.scopeId?.replace(/^ws:/,'') || e.status!=='dispatched')) return 'cancel';
  const states=events.map(e=>scheduledOccurrenceState(e,deps.monitors));
  return states.includes('cancel')?'cancel':states.includes('defer')?'defer':'active';
}
