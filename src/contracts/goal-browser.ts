export interface GoalBrowserContext{attemptId:string;taskId:string;leaseToken:string;canReadTarget?:(target:string)=>boolean}
export interface GoalBrowserResource{id:string;attemptId:string;daemon:string;endpoint:string;marker:string;targetId:string|null;navigationAdmitted:boolean;cleaned:boolean}
export interface GoalBrowserJournal{
  reserve(context:GoalBrowserContext,daemon:string,endpoint:string,now:number):GoalBrowserResource|null;
  bind(id:string,targetId:string):boolean;
  admitNavigation(id:string,context:GoalBrowserContext,now:number):boolean;
  get(id:string):GoalBrowserResource|null;
  markStopped(id:string,evidence:string,cleaned:boolean):boolean;
  outstanding():readonly GoalBrowserResource[];
  saveScreenshot(context:GoalBrowserContext,target:string,bytes:Uint8Array,now:number):string|null;
}

export interface GoalReviewedBrowserProfile{name:string;origin:string;profile?:string;subresourceOrigins:readonly string[];connect():Promise<{endpoint:string;verifiedWs:string}>}

export type GoalCsdnWriteState='reserved'|'confirmed'|'unknown'|'failed_safe';
export interface GoalCsdnWriteRecord{
  logicalKey:string;capability:string;account:string;state:GoalCsdnWriteState;
  externalId:string|null;actionId?:string|null;meta?:string|null;at:number;
}
export interface GoalCsdnWriteLedger{
  findCsdnWrite(logicalKey:string):GoalCsdnWriteRecord|null;
  findCsdnWriteByActionId?(actionId:string):GoalCsdnWriteRecord|null;
  countCsdnWritesSince(capability:string,account:string,sinceMs:number):number;
  recordCsdnWrite(record:GoalCsdnWriteRecord):void;
}
export interface GoalCsdnWriteProfile{
  account:string;profile:string;defaultColumn?:string;
  dailyLimits?:{publish?:number;draft?:number;reply?:number};
  connect():Promise<{endpoint:string;verifiedWs:string}>;
  proxyUrl?:()=>string|undefined;
}
