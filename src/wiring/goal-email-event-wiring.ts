import type {GoalEmailEntry} from '../adapters/email/goal-email-pool.js';
import type {SqliteGoalEventInbox} from '../adapters/storage/sqlite-goal-events-inbox.js';
import type {SqliteGoalKernel} from '../adapters/storage/sqlite-goal-kernel.js';
import {operationInGoalScope,scopeGoalForTrigger} from '../contracts/goal-runtime-types.js';
import {GoalEventPoller} from '../runtime/goal-event-poller.js';

/** Wire the durable mailbox source to exact current Goal/trigger authorization and dispatch. */
export function createGoalEmailEventPoller(eventInbox:SqliteGoalEventInbox,port:Pick<SqliteGoalKernel,'getGoal'|'listGoals'|'root'|'isStopped'|'enqueue'>,emailPool:()=>readonly GoalEmailEntry[],now:()=>number){
  function eventScoped(goalId:string,revision:number,target:string,triggerId:string){
    const g=port.getGoal(goalId),r=g?.definition.authorizationRef?port.root(g.definition.authorizationRef):null;
    return !!g&&g.state==='active'&&g.revision===revision&&operationInGoalScope(scopeGoalForTrigger(g.definition,triggerId),{adapterId:'email-event',capability:'email.read',target,argumentDigest:'',risk:'medium',effect:'read',verified:true,systemBoundary:'permitted'})&&!!r&&r.goalRevision===revision&&r.revokedAt===null&&r.validFrom<=now()&&r.validUntil>now()&&r.rules.some(x=>x.capability==='email.read'&&x.target===target&&['automatic','notify'].includes(x.mode)&&['medium','high','critical'].includes(x.maxRisk))&&!r.rules.some(x=>x.capability==='email.read'&&x.target===target&&x.mode==='deny');
  }
  return new GoalEventPoller(eventInbox,emailPool,(s)=>{
    if(port.isStopped())return [];
    return port.listGoals().flatMap(g=>(g.definition.triggerSpec??[]).filter(t=>t.kind==='event'&&t.eventType==='email.received'&&t.sourceId===s.sourceId&&eventScoped(g.definition.id,g.revision,s.target,t.id)).map(t=>({goalId:g.definition.id,goalRevision:g.revision,triggerId:t.id,authorizationRevision:g.definition.authorizationRef?port.root(g.definition.authorizationRef)?.revision:undefined})));
  },delivery=>{
    const g=port.getGoal(delivery.goalId),source=emailPool().find(s=>s.sourceId===delivery.event.sourceId);
    if(!g||g.revision!==delivery.goalRevision||g.state==='completed'||g.state==='archived')return 'skip';
    if(!source||port.isStopped()||!eventScoped(g.definition.id,g.revision,source.target,delivery.triggerId))return 'wait';
    return port.enqueue(delivery.goalId,delivery.key,delivery.triggerId,delivery.event.at)?'dispatched':'wait';
  },now);
}
