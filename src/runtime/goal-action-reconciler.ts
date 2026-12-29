import type {GoalActionReconciliationPort,GoalUnknownAction} from '../contracts/goal-action-reconciliation.js';
import type {GoalManagedAdapterTool} from '../contracts/goal-execution-provider.js';
/** Unknown external effects are verified by an independently reviewed read adapter, never replayed. */
export class GoalActionReconciler{
  private active?:Promise<void>;
  private closed=false;
  private readonly abort=new AbortController();
  constructor(private readonly port:GoalActionReconciliationPort,private readonly resolve:(a:GoalUnknownAction)=>GoalManagedAdapterTool|null,private readonly now=Date.now){}
  kick(){
    if(!this.active&&!this.closed)this.active=this.run().catch(()=>{}).finally(()=>{this.active=undefined;});
  }
  async run(){
    for(const action of this.port.dueUnknown(this.now(),2)){
      if(this.closed)break;
      const tool=this.resolve(action);
      if(!tool?.reconcileEffect){this.port.reconcileResult(action,{state:'unknown',evidenceRef:'reviewed_reconciliation_unavailable'},this.now());continue;}
      try{
        const proof=await tool.reconcileEffect(action.operation,action.id,AbortSignal.any([this.abort.signal,AbortSignal.timeout(30000)]));
        if(!this.closed&&this.resolve(action))this.port.reconcileResult(action,proof,this.now());
      }catch{this.port.reconcileResult(action,{state:'unknown',evidenceRef:'read_only_reconciliation_failed'},this.now());}
    }
  }
  async close(){this.closed=true;
    this.abort.abort();await this.active;}
}
