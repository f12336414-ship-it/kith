import type {VerifiedGoalOperation,GoalEffectProof} from './goal-authority-types.js';
export interface GoalUnknownAction{id:string;taskId:string;attemptId:string;workerId:string;workerRevision:string;operation:VerifiedGoalOperation}
export interface GoalActionReconciliationPort{
  dueUnknown(now:number,limit:number):readonly GoalUnknownAction[];
  reconcileResult(action:GoalUnknownAction,proof:GoalEffectProof,now:number):boolean;
}
