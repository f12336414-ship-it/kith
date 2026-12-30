import {MAX_AUTO_RECOVERY_ROUNDS} from '../../contracts/goal-budget.js';
import type {GoalTaskEvent,GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
const next=(t:GoalTaskSnapshot,state:GoalTaskSnapshot['state'],blocker:GoalTaskSnapshot['blocker']=null,extra:Partial<GoalTaskSnapshot>={}):GoalTaskSnapshot=>({...t,...extra,state,blocker});
const clearActiveRepair={recoveryMode:null,repairFeedback:null,repairCapabilities:null,repairIssues:null} as const;
const isRepairMode=(mode:GoalTaskSnapshot['recoveryMode'])=>mode==='collect_evidence'||mode==='revise_output';
const retry=(t:GoalTaskSnapshot,planned:boolean,cancel:boolean)=>{
  if(cancel)return next(t,'cancelled',null,clearActiveRepair);
  const failures=t.failedAttempts+(planned?0:1);
  const exhausted=failures>=t.maxAttempts||t.attemptCount>=12;
  return next(t,exhausted?'failed':'ready',null,{failedAttempts:failures,...(exhausted?clearActiveRepair:{})});
};
/** Only events backed by authoritative storage/host evidence are admitted to this reducer. */
export function reduceGoalTask(t:GoalTaskSnapshot,e:GoalTaskEvent):GoalTaskSnapshot{
  switch(e.type){
    case 'dependencies_ready':if(t.state==='waiting'&&t.blocker==='dependencies')return next(t,'ready');break;
    case 'dependency_failed':if(t.state==='waiting'&&t.blocker==='dependencies')return next(t,'cancelled',null,clearActiveRepair);break;
    case 'provider_blocked':if(t.state==='ready'||t.state==='waiting'&&t.blocker==='capability')return next(t,'waiting','provider');break;
    case 'provider_restored':if(t.state==='waiting'&&t.blocker==='provider')return next(t,'ready');break;
    case 'capability_blocked':if(t.state==='ready')return next(t,'waiting','capability');break;
    case 'capability_restored':if(t.state==='waiting'&&t.blocker==='capability')return next(t,'ready');break;
    case 'authorization_missing':if(t.state==='ready')return next(t,'waiting','authorization_missing');break;
    case 'budget_blocked':if(t.state==='ready')return next(t,'waiting','budget');break;
    case 'budget_extended':if(t.state==='waiting'&&t.blocker==='budget')return next(t,'ready');break;
    case 'claimed':
      if(t.state==='ready'&&(t.failedAttempts<t.maxAttempts||isRepairMode(t.recoveryMode))&&t.attemptCount<12){
        return next(t,'running',null,{attemptCount:t.attemptCount+1});
      }
      break;
    case 'observed':if(t.state==='running')return next(t,'verifying');break;
    case 'interrupted':if(t.state==='running'||t.state==='verifying')return next(t,'waiting','execution_stopping');break;
    case 'stopped':
      if(t.state==='waiting'&&t.blocker==='execution_stopping'){
        if(e.effect==='unknown')return next(t,'waiting','effect_unverified');
        if(e.effect==='confirmed')return next(t,e.cancel?'cancelled':'verifying',null,e.cancel?clearActiveRepair:{});
        return retry(t,e.planned,e.cancel);
      }break;
    case 'collaboration_suspended':if(t.state==='running')return next(t,'waiting','dependencies');break;
    case 'scope_suspended':if(t.state==='running')return next(t,'waiting','authorization');break;
    case 'suspended':if(t.state==='running')return next(t,'waiting','approval');break;
    case 'approval_resolved':
      if(t.state==='waiting'&&t.blocker==='approval')return e.approved?next(t,'ready'):next(t,'waiting','authorization');break;
    case 'authorization_restored':if(t.state==='waiting'&&(t.blocker==='authorization'||t.blocker==='authorization_missing'))return next(t,'ready');break;
    case 'effect_resolved':
      if(t.state==='waiting'&&t.blocker==='effect_unverified')return e.effect==='confirmed'?next(t,e.cancel?'cancelled':'verifying',null,e.cancel?clearActiveRepair:{}):retry(t,false,e.cancel);break;
    case 'accepted':if(t.state==='verifying'&&e.evidence.trim())return next(t,'succeeded',null,{acceptedEvidence:e.evidence,...clearActiveRepair});break;
    case 'rejected':if(t.state==='verifying'&&e.evidence.trim())return next(t,'failed',null,clearActiveRepair);break;
    case 'recovery_requested':{
      const currentCount=t.recoveryCount??0;
      const maxRounds=t.maxRecoveryRounds??MAX_AUTO_RECOVERY_ROUNDS;
      const withinRounds=e.manual===true||e.count<=maxRounds;
      if(t.state==='verifying'&&e.requestKey.trim()&&Number.isSafeInteger(e.count)&&e.count===currentCount+1&&withinRounds&&t.attemptCount<12){
        return next(t,'ready',null,{
          recoveryCount:e.count,
          recoveryMode:e.mode,
          repairFeedback:e.feedback,
          repairCapabilities:e.capabilities,
          repairIssues:e.issues,
          progressFingerprint:e.progressFingerprint,
          lastRecoveryKey:e.requestKey,
        });
      }
      break;
    }
    case 'recovery_blocked':
      if(t.state==='verifying'||(t.state==='ready'&&isRepairMode(t.recoveryMode))){
        return next(t,'waiting','human_review',{recoveryMode:null,repairCapabilities:null,repairFeedback:e.reason});
      }
      break;
    case 'reconcile_requested':
      if(t.state==='verifying')return next(t,'waiting','effect_unverified',{recoveryMode:null,repairCapabilities:null});
      break;
    case 'human_review_required':
      if(t.state==='verifying')return next(t,'waiting','human_review',{recoveryMode:null,repairCapabilities:null});
      break;
    case 'human_review_resolved':
      if(t.state==='waiting'&&t.blocker==='human_review'){
        if(e.action==='cancel')return next(t,'cancelled',null,clearActiveRepair);
        if(e.action==='reverify')return next(t,'verifying',null,{recoveryMode:null,repairCapabilities:null});
        if(e.action==='retry_step'&&e.requestKey.trim()&&t.attemptCount<12){
          return next(t,'ready',null,{
            ...clearActiveRepair,
            failedAttempts:Math.min(t.failedAttempts,Math.max(0,t.maxAttempts-1)),
            lastRecoveryKey:e.requestKey,
          });
        }
        if(e.action!=='retry_step'&&e.requestKey.trim()&&t.attemptCount<12){
          return next(t,'ready',null,{
            recoveryCount:(t.recoveryCount??0)+1,
            recoveryMode:e.action,
            repairFeedback:e.feedback??t.repairFeedback??null,
            repairCapabilities:e.capabilities??(e.action==='revise_output'?[]:null),
            lastRecoveryKey:e.requestKey,
          });
        }
      }
      break;
    case 'cancelled':
      if(t.state==='ready'||t.state==='verifying'||(t.state==='waiting'&&t.blocker!=='execution_stopping'&&(t.blocker!=='effect_unverified'||e.allowUnverifiedEffect===true))){
        return next(t,'cancelled',null,clearActiveRepair);
      }
      break;
  }
  throw Error('Illegal Goal task transition: '+t.state+' / '+String(e.type));
}
