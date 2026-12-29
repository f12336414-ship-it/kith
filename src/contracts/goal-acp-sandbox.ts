export interface GoalExecutionOwner{id:string;taskId:string;leaseToken:string}
export interface GoalNativeAuthVolume{name:string;profile:string}
export interface GoalAcpResource{
  id:string;attemptId:string;daemonId:string;name:string;imageId:string;authVolume:GoalNativeAuthVolume|null;containerId:string|null;startAdmitted:boolean;cleaned:boolean;
}
export interface GoalAcpResourceJournal{
  reserve(attempt:GoalExecutionOwner,daemonId:string,imageId:string,now:number,authVolume?:GoalNativeAuthVolume):GoalAcpResource|null;
  bind(id:string,containerId:string):boolean;
  admitStart(id:string,attempt:GoalExecutionOwner,now:number):boolean;
  markStopped(id:string,evidence:string,cleaned:boolean):boolean;
  get(id:string):GoalAcpResource|null;
  outstanding():readonly GoalAcpResource[];
}
