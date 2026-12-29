import {GoalAttachmentUnavailable} from '../contracts/goal-attachment.js';
import {GoalModelOutputError,readArtifactOutput} from '../domain/goals/goal-model-output.js';
import {isNativeExecutionKind} from '../contracts/goal-native-provider.js';
import {goalProviderBlocker,type GoalProviderBlocker} from '../contracts/goal-provider-health.js';
import type {GoalFaultEvidence} from '../contracts/goal-incident.js';
import {WORKER_MODEL_LIMITS} from '../contracts/goal-budget.js';
import type {GoalCollaborationRequest} from '../contracts/goal-collaboration.js';
import type {ChatAttachmentInput} from '../contracts/types.js';
import type {GoalClaim} from '../contracts/goal-runtime-types.js';
import type {GoalRuntimePort} from '../contracts/goal-runtime-port.js';
import type {GoalModelTool,GoalProviderSession} from '../contracts/goal-execution-provider.js';
export interface GoalPreparedExecution{
  provider:GoalProviderSession;
  tools:readonly GoalModelTool[];
  inputContext:string;attachments?:readonly ChatAttachmentInput[];
  stop():Promise<{confirmed:boolean;evidence:string}>;
  checkpoint?():readonly string[];
  recordTurn(prompt:string,text:string):void;
}
interface Options{
  port:GoalRuntimePort;
  prepare(claim:GoalClaim,signal:AbortSignal,onApproval:(id:string)=>void,onScope:(id:string)=>void,onCollaboration:(r:GoalCollaborationRequest)=>void):Promise<GoalPreparedExecution>;
  incident?(e:GoalFaultEvidence):void;
  providerUnavailable?(claim:GoalClaim,reason:GoalProviderBlocker):void;
  now?:()=>number;
}
export class GoalExecutionSupervisor{
  constructor(private readonly d:Options){}
  async execute(claim:GoalClaim,signal:AbortSignal){
    const {port}=this.d,{attempt:a,task:t}=claim,now=this.d.now??Date.now;
    const controller=new AbortController(),bounded=AbortSignal.any([signal,controller.signal,AbortSignal.timeout(120000)]);
    let providerBlocked=false;
    let phase:'prepare'|'prompt'|'validate'|'stop'='prepare';
    const incident=(code:string,error:unknown)=>{try{
      const reason=isNativeExecutionKind(claim.worker.executionKind)||claim.worker.executionKind==='acp-api'?goalProviderBlocker(error):null;
      if(reason){providerBlocked=true;this.d.providerUnavailable?.(claim,reason);}
      this.d.incident?.({attemptId:a.id,taskId:t.id,layer:reason||phase==='stop'?'environment':phase==='prompt'||error instanceof GoalModelOutputError?'model':'unknown',code:reason??(error instanceof GoalAttachmentUnavailable?'goal_attachment_unavailable':error instanceof GoalModelOutputError?'goal_worker_output_invalid':code),detail:reason??(error instanceof Error?error.message:String(error)),at:now()});
    }catch{}};
    let prep:GoalPreparedExecution|undefined,pending:{id:string;scope:boolean}|{collaboration:GoalCollaborationRequest}|undefined,observed=false,stopped=false,interrupted=false,authorizationStopped=false;
    const heartbeat=setInterval(()=>{if(!port.renew(a.id,a.leaseToken,now(),30000)){authorizationStopped=port.executionScopeValid?.(t.id,now())===false;controller.abort();}},5000).unref();
    const interrupt=()=>{if(!interrupted){interrupted=true;port.interrupt(a.id,a.leaseToken,now(),signal.aborted||authorizationStopped||providerBlocked);}};
    try{
      prep=await this.d.prepare(claim,bounded,id=>{pending??={id,scope:false};queueMicrotask(()=>controller.abort());},id=>{pending??={id,scope:true};queueMicrotask(()=>controller.abort());},r=>{pending??={collaboration:r};queueMicrotask(()=>controller.abort());});
      bounded.throwIfAborted();
      if(port.executionScopeValid?.(t.id,now())===false){authorizationStopped=true;throw Error('Task authorization changed before prompt');}
      const prompt=[t.objective,'Acceptance: '+JSON.stringify(t.acceptance),prep.inputContext].filter(Boolean).join('\n');
      let result;
      phase='prompt';
      try{result=await prep.provider.prompt(prompt,prep.tools,t.outputs?.length?{...WORKER_MODEL_LIMITS,outputFormat:'json-object'}:WORKER_MODEL_LIMITS,bounded,prep.attachments);}
      catch(e){if(!pending)throw e;}
      if(pending){
        phase='stop';
        const proof=await prep.stop();
        stopped=proof.confirmed;
        if(!stopped)incident('execution_stop_unverified',proof.evidence);
        if(stopped&&('collaboration' in pending?port.suspendCollaboration?.(a.id,a.leaseToken,pending.collaboration,proof.evidence,now()):pending.scope?port.suspendScope?.(a.id,a.leaseToken,pending.id,t.objective,proof.evidence,now()):port.suspendApproval(a.id,a.leaseToken,pending.id,t.objective,prep.checkpoint?.()??[],proof.evidence,now())))return;
        interrupt();
        if(stopped)port.confirmStopped(a.id,proof.evidence,now());
        return;
      }
      phase='validate';
      if(!result||bounded.aborted||!['stop','end_turn'].includes(result.stopReason)||!result.text.trim())throw Error('Incomplete Worker result');
      if(t.outputs?.length)readArtifactOutput(result.text,t.outputs);
      // One host transaction commits the entire declared output set with its observation and lease fence.
      observed=port.observe(a.id,a.leaseToken,result.text,now());
      if(!observed)throw Error('Fenced Worker observation');
      prep.recordTurn(prompt,result.text);
      phase='stop';
      const proof=await prep.stop();
      stopped=proof.confirmed;
      if(!stopped)incident('execution_stop_unverified',proof.evidence);
      if(stopped)port.confirmStopped(a.id,proof.evidence,now());
    }catch(e){
      if(!signal.aborted&&!pending&&!controller.signal.aborted)incident('execution_'+phase+'_failed',e);
      if(!observed)interrupt();
      if(prep&&!stopped){
        const proof=await prep.stop().catch(()=>({confirmed:false,evidence:'stop_unverified'}));
        if(proof.confirmed)port.confirmStopped(a.id,proof.evidence,now());
      }
    }finally{clearInterval(heartbeat);}
  }
}
