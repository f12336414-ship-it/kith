import type {GoalAttempt} from './goal-runtime-types.js';
export interface GoalAcpResource{
  id:string;attemptId:string;daemonId:string;name:string;imageId:string;containerId:string|null;startAdmitted:boolean;cleaned:boolean;
}
export interface GoalAcpResourceJournal{
  reserve(attempt:GoalAttempt,daemonId:string,imageId:string,now:number):GoalAcpResource|null;
  bind(id:string,containerId:string):boolean;
  admitStart(id:string,attempt:GoalAttempt,now:number):boolean;
  markStopped(id:string,evidence:string,cleaned:boolean):boolean;
  get(id:string):GoalAcpResource|null;
  outstanding():readonly GoalAcpResource[];
}
