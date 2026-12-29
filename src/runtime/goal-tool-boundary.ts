import type {GoalSourceEvent} from '../contracts/goal-event-trigger.js';
import type {GoalFaultEvidence} from '../contracts/goal-incident.js';
import type {GoalAttempt} from '../contracts/goal-runtime-types.js';
import type {GoalEffectProof,GoalOperationAdmission,GoalOperationRequest} from '../contracts/goal-authority-types.js';
import type {GoalManagedAdapterTool,GoalModelTool,GoalReadReceipt} from '../contracts/goal-execution-provider.js';
interface Hooks{
  authorize(req:GoalOperationRequest):GoalOperationAdmission;
  active(req:GoalOperationRequest):boolean;
  readTargetAllowed?(req:GoalOperationRequest,target:string):boolean;
  settle(actionId:string,attemptId:string,proof:GoalEffectProof,now:number):boolean;
  read(receipt:GoalReadReceipt):string|null;
  pending(id:string):void;scopePending?(id:string):void;incident?(e:GoalFaultEvidence):void;
  sanitize(text:string):string;
  now():number;event?:GoalSourceEvent;
}
/** Model output selects only declared tool parameters. The host independently classifies actual effect, target and scope. */
export function bindGoalTool(tool:GoalManagedAdapterTool,attempt:GoalAttempt,taskAuthorizationId:string,h:Hooks):GoalModelTool{
  return {name:tool.name,description:tool.description,inputSchema:tool.inputSchema,async invoke(args,signal){
    signal.throwIfAborted();
    const classified=tool.classify(args,h.event);
    if(!classified||classified.operation.effect==='write'&&!tool.verifyEffect)return {status:'denied',reason:'unverified_adapter'};
    const req:GoalOperationRequest={taskAuthorizationId,attemptId:attempt.id,leaseToken:attempt.leaseToken,logicalActionKey:classified.logicalActionKey,operation:classified.operation,now:h.now()};
    const admission=h.authorize(req);
    if(!admission.admitted){
      if(admission.approvalId&&admission.reason==='approval_pending')h.pending(admission.approvalId);
      if(admission.scopeRequestId)h.scopePending?.(admission.scopeRequestId);
      return {status:'denied',reason:admission.reason};
    }
    const active=()=>!signal.aborted&&h.active({...req,now:h.now()});
    if(!active()){
      if(admission.actionId)h.settle(admission.actionId,attempt.id,{state:'failed_safe',evidenceRef:'scope_ended_before_adapter_invocation'},h.now());
      return {status:'denied',reason:'scope_ended'};
    }
    try{
      const result=await tool.call(args,signal,active,{attemptId:attempt.id,taskId:attempt.taskId,leaseToken:attempt.leaseToken,actionId:admission.actionId,event:h.event,canReadTarget:target=>active()&&h.readTargetAllowed?.({...req,now:h.now()},target)===true});
      const text=h.sanitize(JSON.stringify(result)??'null').slice(0,30000);
      if(admission.actionId){
        const proof=await tool.verifyEffect!(args,result,signal);
        if(!h.settle(admission.actionId,attempt.id,proof,h.now()))return {status:'uncertain',reason:'receipt_fenced'};
        return {status:proof.state,result:text,receipt:proof.evidenceRef};
      }
      if(!active())return {status:'denied',reason:'scope_ended'};
      const ref=h.read({attemptId:attempt.id,capability:classified.operation.capability,bindingId:tool.binding.id,bindingVersion:tool.binding.version,target:classified.operation.target,result:text,argumentDigest:classified.operation.argumentDigest,risk:classified.operation.risk,at:h.now()});
      return ref?{status:'completed',result:text,receipt:ref}:{status:'denied',reason:'read_receipt_fenced'};
    }catch(e){
      try{if(!signal.aborted)h.incident?.({attemptId:attempt.id,taskId:attempt.taskId,layer:'mcp',code:'managed_adapter_invocation_failed',detail:e instanceof Error?e.message:String(e),binding:tool.binding,at:h.now()});}catch{}
      if(admission.actionId)h.settle(admission.actionId,attempt.id,{state:'unknown',evidenceRef:'adapter_invoked_receipt_unavailable'},h.now());
      return {status:admission.actionId?'uncertain':'failed',reason:'adapter_call_failed'};
    }
  }};
}
