export interface GoalSourceEvent{sourceId:string;eventType:string;eventId:string;at:number;data:Record<string,unknown>}
export interface GoalEventSubscription{goalId:string;goalRevision:number;triggerId:string}
export interface GoalEventDelivery{goalId:string;goalRevision:number;triggerId:string;key:string;event:GoalSourceEvent}
