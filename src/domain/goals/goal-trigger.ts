import type {GoalTriggerSpec} from '../../contracts/goal-runtime-types.js';
import {nextMonitorLocalOccurrence} from '../../contracts/monitor-calendar.js';
export function nextGoalDue(trigger:GoalTriggerSpec,after:number):number|null{
  if(trigger.kind==='manual'||trigger.kind==='event')return null;
  if(trigger.kind==='interval'){
    if(after<trigger.startAt)return trigger.startAt;
    const next=trigger.startAt+(Math.floor((after-trigger.startAt)/trigger.intervalMs)+1)*trigger.intervalMs;
    return Number.isSafeInteger(next)?next:null;
  }
  return Date.parse(nextMonitorLocalOccurrence({scheduleLocalTime:trigger.scheduleLocalTime,scheduleTimeZone:trigger.scheduleTimeZone},Math.max(after,trigger.startAt-1)));
}
