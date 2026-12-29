import type {VerifiedGoalOperation,GoalEffectProof} from './goal-authority-types.js';
export interface GoalUnknownAction{id:string;taskId:string;attemptId:string;workerId:string;workerRevision:string;operation:VerifiedGoalOperation}
export interface GoalActionReconciliationPort{
  dueUnknown(now:number,limit:number):readonly GoalUnknownAction[];
  /** Exact pending action, current authorization/control revisions and emergency-stop epoch. */
  currentFence(action:GoalUnknownAction):string|null;
  reconcileResult(action:GoalUnknownAction,proof:GoalEffectProof,now:number):boolean;
}
