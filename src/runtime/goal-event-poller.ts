import type {GoalEventDelivery,GoalEventSubscription} from '../contracts/goal-event-trigger.js';
import type {EmailInboxCursor,EmailInboxPollResult} from '../contracts/email-types.js';
interface Source{sourceId:string;version:string;target:string;poll(previous?:EmailInboxCursor):Promise<EmailInboxPollResult>}
interface Store{
  cursor(sourceId:string,version:string):EmailInboxCursor|undefined;
  acceptEmail(sourceId:string,version:string,result:EmailInboxPollResult,subscriptions:readonly GoalEventSubscription[],now:number):void;
  pending():readonly GoalEventDelivery[];
  settle(goalId:string,key:string,dispatched:boolean):boolean;
}
export class GoalEventPoller{
  private timer?:ReturnType<typeof setInterval>;
  private work?:Promise<void>;
  private closed=false;
  constructor(private readonly store:Store,private readonly sources:()=>readonly Source[],private readonly subscriptions:(s:Source,now:number)=>readonly GoalEventSubscription[],private readonly deliver:(event:GoalEventDelivery)=>'dispatched'|'skip'|'wait',private readonly now=Date.now){}
  start(){if(this.timer||this.closed)return;
    this.timer=setInterval(()=>this.kick(),20000).unref();
    this.kick();}
  private kick(){if(this.closed||this.work)return;this.work=this.poll().catch(()=>{}).finally(()=>{this.work=undefined;});}
  private route(){for(const event of this.store.pending()){const result=this.deliver(event);if(result!=='wait')this.store.settle(event.goalId,event.key,result==='dispatched');}}
  async poll(){
    if(this.closed)return;
    this.route();
    for(const source of this.sources()){
      if(this.closed)break;
      const subs=this.subscriptions(source,this.now());
      if(!subs.length)continue;
      try{
        const result=await source.poll(this.store.cursor(source.sourceId,source.version));
        if(this.closed)break;
        // A revoked or revised goal never receives a delivery just because polling started earlier.
        const current=this.subscriptions(source,this.now()),valid=subs.filter(s=>current.some(c=>c.goalId===s.goalId&&c.goalRevision===s.goalRevision&&c.triggerId===s.triggerId));
        if(valid.length)this.store.acceptEmail(source.sourceId,source.version,result,valid,this.now());
      }catch{}
    }
    this.route();
  }
  async close(){this.closed=true;
    clearInterval(this.timer);await this.work;}
}
