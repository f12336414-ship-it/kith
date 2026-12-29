import type {GoalEventDelivery,GoalEventSubscription} from '../contracts/goal-event-trigger.js';
import type {EmailInboxCursor,EmailInboxPollResult,EmailReadGuard} from '../contracts/email-types.js';
interface Source{sourceId:string;version:string;target:string;poll(previous?:EmailInboxCursor,guard?:EmailReadGuard):Promise<EmailInboxPollResult>}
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
  private readonly shutdown=new AbortController();
  constructor(private readonly store:Store,private readonly sources:()=>readonly Source[],private readonly subscriptions:(s:Source,now:number)=>readonly GoalEventSubscription[],private readonly deliver:(event:GoalEventDelivery)=>'dispatched'|'skip'|'wait',private readonly now=Date.now){}
  start(){if(this.timer||this.closed)return;
    this.timer=setInterval(()=>this.kick(),20000).unref();
    this.kick();}
  private kick(){void this.poll().catch(()=>{});}
  private route(){for(const event of this.store.pending()){const result=this.deliver(event);if(result!=='wait')this.store.settle(event.goalId,event.key,result==='dispatched');}}
  poll(){
    if(this.closed)return Promise.resolve();
    return this.work??=Promise.resolve().then(()=>this.cycle()).finally(()=>{this.work=undefined;});
  }
  private async cycle(){
    this.route();
    for(const source of this.sources()){
      if(this.closed)break;
      const subs=this.subscriptions(source,this.now());
      if(!subs.length)continue;
      const valid=()=>{const current=this.subscriptions(source,this.now());return subs.filter(s=>current.some(c=>c.goalId===s.goalId&&c.goalRevision===s.goalRevision&&c.triggerId===s.triggerId&&c.authorizationRevision===s.authorizationRevision));};
      const controller=new AbortController(),signal=AbortSignal.any([controller.signal,this.shutdown.signal,AbortSignal.timeout(30000)]);
      const confirm=()=>{
        if(signal.aborted)return false;
        try{if(!this.closed&&this.sources().some(s=>s.sourceId===source.sourceId&&s.version===source.version&&s.target===source.target)&&valid().length)return true;}catch{}
        controller.abort();return false;
      };
      const timer=setInterval(confirm,100).unref();
      try{
        if(!confirm())continue;
        const result=await source.poll(this.store.cursor(source.sourceId,source.version),{signal,confirm});
        if(!confirm())continue;
        // A revoked or revised goal never receives a delivery just because polling started earlier.
        this.store.acceptEmail(source.sourceId,source.version,result,valid(),this.now());
      }catch{}finally{clearInterval(timer);}
    }
    this.route();
  }
  async close(){this.closed=true;this.shutdown.abort();
    clearInterval(this.timer);await this.work;}
}
