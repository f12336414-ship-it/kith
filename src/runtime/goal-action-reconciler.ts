import type {GoalActionReconciliationPort,GoalUnknownAction} from '../contracts/goal-action-reconciliation.js';
import type {GoalManagedAdapterTool} from '../contracts/goal-execution-provider.js';
/** Unknown external effects are verified by an independently reviewed read adapter, never replayed. */
export class GoalActionReconciler{
  private active?:Promise<void>;
  private closed=false;
  private readonly abort=new AbortController();
  constructor(private readonly port:GoalActionReconciliationPort,private readonly resolve:(a:GoalUnknownAction)=>GoalManagedAdapterTool|null,private readonly now=Date.now){}
  kick(){void this.run().catch(()=>{});}
  run(){
    if(this.closed)return Promise.resolve();
    return this.active??=Promise.resolve().then(()=>this.cycle()).finally(()=>{this.active=undefined;});
  }
  private async cycle(){
    for(const action of this.port.dueUnknown(this.now(),2)){
      if(this.closed)break;
      const tool=this.resolve(action),fence=this.port.currentFence(action);
      if(!fence||!tool?.reconcileEffect){this.port.reconcileResult(action,{state:'unknown',evidenceRef:'reviewed_reconciliation_unavailable'},this.now());continue;}
      const control=new AbortController(),signal=AbortSignal.any([this.abort.signal,control.signal,AbortSignal.timeout(30000)]);
      const confirm=()=>{
        if(signal.aborted)return false;
        try{
          const current=this.resolve(action);
          if(!this.closed&&this.port.currentFence(action)===fence&&current?.reconcileEffect&&current.name===tool.name&&current.binding.id===tool.binding.id&&current.binding.version===tool.binding.version)return true;
        }catch{}
        control.abort();return false;
      };
      const check=setInterval(confirm,100).unref();
      try{
        if(!confirm())continue;
        const proof=await tool.reconcileEffect(action.operation,action.id,signal,confirm);
        if(confirm())this.port.reconcileResult(action,proof,this.now());
      }catch{if(confirm())this.port.reconcileResult(action,{state:'unknown',evidenceRef:'read_only_reconciliation_failed'},this.now());}
      finally{clearInterval(check);}
    }
  }
  async close(){this.closed=true;
    this.abort.abort();await this.active;}
}
