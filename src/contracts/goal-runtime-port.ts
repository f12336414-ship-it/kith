import type {GoalAttempt,GoalClaim,GoalDefinition,GoalOccurrence,GoalRecord,GoalRunSnapshot,GoalRuntimeEvent,GoalTaskSnapshot,GoalTaskSpec} from './goal-runtime-types.js';
import type {GoalWorkerRegistration,GoalWorkerState} from './goal-capability-types.js';
export interface GoalRuntimePort{
  createGoal(goal:GoalDefinition):void;reviseGoal(goal:GoalDefinition,revision:number):number|null;getGoal(id:string):GoalRecord|null;listGoals():readonly GoalRecord[];
  pauseGoal(id:string,paused:boolean,revision:number,now:number):boolean;
  enqueue(goalId:string,key:string,triggerId:string,at:number):GoalOccurrence|null;listOccurrences(limit:number):readonly GoalOccurrence[];
  startRun(goalId:string,key:string,plan:readonly GoalTaskSpec[],now:number):GoalRunSnapshot;
  getRun(id:string):GoalRunSnapshot|null;listRuns(limit:number):readonly GoalRunSnapshot[];listTasks(runId:string):readonly GoalTaskSnapshot[];
  registerWorker(worker:GoalWorkerRegistration,now:number,expectedRevision:string|null):boolean;
  workers():readonly {registration:GoalWorkerRegistration;state:GoalWorkerState;occupied:number}[];
  retireWorker(id:string,revision:string):boolean;reconcileWorkers(now:number):number;
  syncModelCapacity(revision:number,active:readonly {connectionId:string;connectionVersion:number;capacity:number}[]):boolean;
  waitCapability?(taskId:string,now:number):boolean;
  executionScopeValid?(taskId:string,now:number):boolean;
  claim(taskId:string,now:number,leaseMs:number):GoalClaim|null;renew(id:string,lease:string,now:number,leaseMs:number):boolean;
  observe(id:string,lease:string,text:string,now:number):boolean;interrupt(id:string,lease:string,now:number,planned?:boolean):boolean;expireLeases(now:number):number;
  suspendApproval(id:string,lease:string,approvalId:string,remaining:string,completed:readonly string[],stopEvidence:string,now:number):boolean;
  suspendScope?(id:string,lease:string,requestId:string,remaining:string,stopEvidence:string,now:number):boolean;
  reconcileApprovals(now:number):number;reconcileEffect(taskId:string,now:number):boolean;
  stageArtifact(id:string,lease:string,key:string,content:string,now:number):string|null;
  readDeclaredInput(id:string,lease:string,taskKey:string,artifactKey:string,now:number):{id:string;content:string;digest:string}|null;
  confirmStopped(id:string,evidence:string,now:number):boolean;acceptTask(taskId:string,attemptId:string,evidence:string,now:number,verificationToken?:string):boolean;
  rejectTask(taskId:string,attemptId:string,evidence:string,now:number):boolean;acceptRun(id:string,evidence:string,now:number,verificationToken?:string):boolean;
  controlRun(id:string,mode:'running'|'paused'|'cancelling',revision:number,now:number):boolean;
  attempts(taskId:string):readonly GoalAttempt[];pendingStops(limit:number):readonly GoalAttempt[];
  events(after:number,limit:number):readonly GoalRuntimeEvent[];
}
