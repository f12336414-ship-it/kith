import {GoalModelOutputError,readArtifactOutput} from '../domain/goals/goal-model-output.js';
import {classifyZeroUsageOutputError,detectZeroUsageUpstreamError,GoalUpstreamProviderError} from './goal-model-coordinator.js';
import {deriveEvidenceRequirements,formatBusinessDate} from '../domain/goals/goal-recovery-policy.js';
import {isNativeExecutionKind} from '../contracts/goal-native-provider.js';
import {goalProviderBlocker,type GoalProviderBlocker} from '../contracts/goal-provider-health.js';
import type {GoalFaultEvidence} from '../contracts/goal-incident.js';
import {workerLimitsForRecovery} from '../contracts/goal-budget.js';
import type {GoalCollaborationRequest} from '../contracts/goal-collaboration.js';
import type {GoalClaim,GoalTaskSnapshot} from '../contracts/goal-runtime-types.js';
import type {GoalRuntimePort} from '../contracts/goal-runtime-port.js';
import type {GoalModelTool,GoalPromptLimits,GoalProviderSession} from '../contracts/goal-execution-provider.js';
export interface GoalPreparedExecution{
  provider:GoalProviderSession;
  tools:readonly GoalModelTool[];
  inputContext:string;
  preflight?:string;
  stop():Promise<{confirmed:boolean;evidence:string}>;
  checkpoint?():readonly string[];
  recordTurn(prompt:string,text:string):void;
}
interface Options{
  port:GoalRuntimePort;
  prepare(claim:GoalClaim,signal:AbortSignal,onApproval:(id:string)=>void,onScope:(id:string)=>void,onCollaboration:(r:GoalCollaborationRequest)=>void):Promise<GoalPreparedExecution>;
  incident?(e:GoalFaultEvidence):void;
  providerUnavailable?(claim:GoalClaim,reason:GoalProviderBlocker):void;
  quotaExhausted?(claim:GoalClaim,err:GoalUpstreamProviderError):boolean;
  sanitize?(text:string):string;
  now?:()=>number;
}
function buildPreflightSection(task:GoalTaskSnapshot,limits:GoalPromptLimits,nowMs:number,extraPreflight?:string):string{
  const timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Shanghai';
  const businessDate=formatBusinessDate(nowMs,timeZone);
  const lines:string[]=[
    `[Pre-flight] Business date: ${businessDate} (${timeZone}, ISO: ${new Date(nowMs).toISOString()})`,
  ];
  const requirements=deriveEvidenceRequirements(task);
  if(extraPreflight?.trim()){
    lines.push(extraPreflight.trim());
  }else if(requirements.length){
    lines.push('Evidence requirements: '+requirements.map(r=>`${r.required?'[required]':'[optional]'} ${r.label}${r.capability?` (${r.capability})`:''}`).join(' | '));
  }
  if(task.recoveryMode==='collect_evidence'||task.recoveryMode==='revise_output'){
    const modeLabel=task.recoveryMode==='collect_evidence'?'read-only evidence collection':'output revision with zero external tools';
    lines.push(`Bounded repair attempt (${task.recoveryMode}: ${modeLabel}; no external writes; toolCalls=${limits.toolCalls}, reserved=${limits.reservedToolCalls??0}).`);
    if(task.repairFeedback?.trim())lines.push(`Repair feedback: ${task.repairFeedback.trim()}`);
    if(task.repairIssues?.length){
      lines.push('Repair issues: '+JSON.stringify(task.repairIssues.map(i=>({
        criterionId:i.criterionId,
        code:i.code,
        description:i.description,
        missingEvidence:i.missingEvidence.map(m=>({id:m.id,kind:m.kind,label:m.label,capability:m.capability})),
      }))));
    }
  }
  return lines.join('\n');
}
export class GoalExecutionSupervisor{
  constructor(private readonly d:Options){}
  async execute(claim:GoalClaim,signal:AbortSignal){
    const {port}=this.d,{attempt:a,task:t}=claim,now=this.d.now??Date.now;
    const controller=new AbortController(),bounded=AbortSignal.any([signal,controller.signal]);
    let providerBlocked=false;
    let quotaFailover=false;
    let phase:'prepare'|'prompt'|'validate'|'stop'='prepare';
    const incident=(code:string,error:unknown)=>{try{
      const reason=isNativeExecutionKind(claim.worker.executionKind)||claim.worker.executionKind==='acp-api'?goalProviderBlocker(error):null;
      if(reason){providerBlocked=true;this.d.providerUnavailable?.(claim,reason);}
      const isUpstream=error instanceof GoalUpstreamProviderError;
      if(isUpstream&&error.kind==='quota'&&this.d.quotaExhausted?.(claim,error)===true)quotaFailover=true;
      this.d.incident?.({attemptId:a.id,taskId:t.id,layer:reason||phase==='stop'||isUpstream?'environment':phase==='prompt'||error instanceof GoalModelOutputError?'model':'unknown',code:reason??(isUpstream?'goal_provider_quota_or_transient':error instanceof GoalModelOutputError?'goal_worker_output_invalid':code),detail:reason??(error instanceof Error?error.message:String(error)),at:now()});
    }catch{}};
    let prep:GoalPreparedExecution|undefined,pending:{id:string;scope:boolean}|{collaboration:GoalCollaborationRequest}|undefined,observed=false,stopped=false,interrupted=false,authorizationStopped=false;
    const heartbeat=setInterval(()=>{if(!port.renew(a.id,a.leaseToken,now(),30000)){authorizationStopped=port.executionScopeValid?.(t.id,now())===false;controller.abort();}},5000).unref();
    const interrupt=()=>{if(!interrupted){interrupted=true;port.interrupt(a.id,a.leaseToken,now(),signal.aborted||authorizationStopped||providerBlocked||quotaFailover);}};
    try{
      prep=await this.d.prepare(claim,bounded,id=>{pending??={id,scope:false};queueMicrotask(()=>controller.abort());},id=>{pending??={id,scope:true};queueMicrotask(()=>controller.abort());},r=>{pending??={collaboration:r};queueMicrotask(()=>controller.abort());});
      bounded.throwIfAborted();
      if(port.executionScopeValid?.(t.id,now())===false){authorizationStopped=true;throw Error('Task authorization changed before prompt');}
      const baseLimits=workerLimitsForRecovery(t.recoveryMode);
      const limits:GoalPromptLimits=t.outputs?.length?{...baseLimits,outputFormat:'json-object'}:baseLimits;
      const preflight=buildPreflightSection(t,limits,now(),prep.preflight);
      const prompt=[preflight,t.objective,'Acceptance: '+JSON.stringify(t.acceptance),prep.inputContext].filter(Boolean).join('\n');
      const turnSummary=[t.recoveryMode?`[repair:${t.recoveryMode}]`:'',t.objective.slice(0,1200)].filter(Boolean).join(' ');
      let result;
      phase='prompt';
      try{result=await prep.provider.prompt(prompt,prep.tools,limits,bounded);}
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
      if(result.toolCalls===0){
        const upstream=detectZeroUsageUpstreamError(result,this.d.sanitize,prep.provider.pin);
        if(upstream)throw upstream;
      }
      if(t.outputs?.length){
        try{readArtifactOutput(result.text,t.outputs);}
        catch(parseError){classifyZeroUsageOutputError(result,parseError,this.d.sanitize,prep.provider.pin);}
      }
      // One host transaction commits the entire declared output set with its observation and lease fence.
      observed=port.observe(a.id,a.leaseToken,result.text,now());
      if(!observed)throw Error('Fenced Worker observation');
      prep.recordTurn(turnSummary,result.text);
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
