import type {GoalTaskEvent,GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
const next=(t:GoalTaskSnapshot,state:GoalTaskSnapshot['state'],blocker:GoalTaskSnapshot['blocker']=null,extra:Partial<GoalTaskSnapshot>={}):GoalTaskSnapshot=>({...t,...extra,state,blocker});
const retry=(t:GoalTaskSnapshot,planned:boolean,cancel:boolean)=>{
  if(cancel)return next(t,'cancelled');
  const failures=t.failedAttempts+(planned?0:1);
  return next(t,failures>=t.maxAttempts||t.attemptCount>=12?'failed':'ready',null,{failedAttempts:failures});
};
/** Only events backed by authoritative storage/host evidence are admitted to this reducer. */
export function reduceGoalTask(t:GoalTaskSnapshot,e:GoalTaskEvent):GoalTaskSnapshot{
  switch(e.type){
    case 'dependencies_ready':if(t.state==='waiting'&&t.blocker==='dependencies')return next(t,'ready');break;
    case 'dependency_failed':if(t.state==='waiting'&&t.blocker==='dependencies')return next(t,'cancelled');break;
    case 'provider_blocked':if(t.state==='ready'||t.state==='waiting'&&t.blocker==='capability')return next(t,'waiting','provider');break;
    case 'provider_restored':if(t.state==='waiting'&&t.blocker==='provider')return next(t,'ready');break;
    case 'capability_blocked':if(t.state==='ready')return next(t,'waiting','capability');break;
    case 'capability_restored':if(t.state==='waiting'&&t.blocker==='capability')return next(t,'ready');break;
    case 'authorization_missing':if(t.state==='ready')return next(t,'waiting','authorization_missing');break;
    case 'budget_blocked':if(t.state==='ready')return next(t,'waiting','budget');break;
    case 'budget_extended':if(t.state==='waiting'&&t.blocker==='budget')return next(t,'ready');break;
    case 'claimed':if(t.state==='ready'&&t.failedAttempts<t.maxAttempts&&t.attemptCount<12)return next(t,'running',null,{attemptCount:t.attemptCount+1});break;
    case 'observed':if(t.state==='running')return next(t,'verifying');break;
    case 'interrupted':if(t.state==='running'||t.state==='verifying')return next(t,'waiting','execution_stopping');break;
    case 'stopped':
      if(t.state==='waiting'&&t.blocker==='execution_stopping'){
        if(e.effect==='unknown')return next(t,'waiting','effect_unverified');
        if(e.effect==='confirmed')return next(t,e.cancel?'cancelled':'verifying');
        return retry(t,e.planned,e.cancel);
      }break;
    case 'collaboration_suspended':if(t.state==='running')return next(t,'waiting','dependencies');break;
    case 'scope_suspended':if(t.state==='running')return next(t,'waiting','authorization');break;
    case 'suspended':if(t.state==='running')return next(t,'waiting','approval');break;
    case 'approval_resolved':
      if(t.state==='waiting'&&t.blocker==='approval')return e.approved?next(t,'ready'):next(t,'waiting','authorization');break;
    case 'authorization_restored':if(t.state==='waiting'&&(t.blocker==='authorization'||t.blocker==='authorization_missing'))return next(t,'ready');break;
    case 'effect_resolved':
      if(t.state==='waiting'&&t.blocker==='effect_unverified')return e.effect==='confirmed'?next(t,e.cancel?'cancelled':'verifying'):retry(t,false,e.cancel);break;
    case 'accepted':if(t.state==='verifying'&&e.evidence.trim())return next(t,'succeeded',null,{acceptedEvidence:e.evidence});break;
    case 'rejected':if(t.state==='verifying'&&e.evidence.trim())return next(t,'failed');break;
    case 'cancelled':if(t.state==='ready'||t.state==='verifying'||t.state==='waiting'&&t.blocker!=='execution_stopping'&&t.blocker!=='effect_unverified')return next(t,'cancelled');break;
  }
  throw Error('Illegal Goal task transition: '+t.state+' / '+String(e.type));
}
