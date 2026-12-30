import {createHash} from 'node:crypto';
import type {GoalFaultEvidence} from '../contracts/goal-incident.js';
import type {GoalAttempt} from '../contracts/goal-runtime-types.js';
import type {GoalBrowserContext} from '../contracts/goal-browser.js';
import {NO_PROGRESS_REPEAT_READ_LIMIT} from '../contracts/goal-budget.js';
import type {GoalEffectProof,GoalOperationAdmission,GoalOperationRequest} from '../contracts/goal-authority-types.js';
import type {EvidenceRequirement,GoalBrowserReadStatus,GoalManagedAdapterTool,GoalModelTool,GoalReadReceipt} from '../contracts/goal-execution-provider.js';
const MAX_READ_RESULT_CHARS=30000;
const VALID_BROWSER_STATUSES=new Set<GoalBrowserReadStatus>(['CONTENT_READY','PARTIAL_CONTENT','LOGIN_REQUIRED','EMPTY_CONFIRMED','TAB_NOT_FOUND','LOAD_TIMEOUT']);
const sha256Hex=(text:string)=>createHash('sha256').update(text).digest('hex');
function extractBrowserReadMeta(result:unknown,text:string,truncated:boolean):Pick<GoalReadReceipt,'browserStatus'|'observedAt'|'contentDigest'|'truncated'>{
  const meta:Pick<GoalReadReceipt,'browserStatus'|'observedAt'|'contentDigest'|'truncated'>={contentDigest:sha256Hex(text)};
  if(truncated)meta.truncated=true;
  if(result&&typeof result==='object'&&!Array.isArray(result)){
    const obj=result as Record<string,unknown>;
    if(typeof obj.status==='string'&&VALID_BROWSER_STATUSES.has(obj.status as GoalBrowserReadStatus)){
      meta.browserStatus=obj.status as GoalBrowserReadStatus;
    }
    if(typeof obj.observedAt==='number'&&Number.isFinite(obj.observedAt)&&obj.observedAt>0){
      meta.observedAt=obj.observedAt;
    }
  }
  return meta;
}
interface Hooks{
  authorize(req:GoalOperationRequest):GoalOperationAdmission;
  active(req:GoalOperationRequest):boolean;
  readTargetAllowed?(req:GoalOperationRequest,target:string):boolean;
  readTargetDenied?(req:GoalOperationRequest,target:string):boolean;
  authorizeScreenshot?(target:string):boolean;
  onScreenshotReceipt?(info:{target:string;artifactId:string;mimeType:'image/jpeg';at:number}):string|null;
  settle(actionId:string,attemptId:string,proof:GoalEffectProof,now:number):boolean;
  read(receipt:GoalReadReceipt):string|null;
  pending(id:string):void;scopePending?(id:string):void;incident?(e:GoalFaultEvidence):void;
  sanitize(text:string):string;
  now():number;
}
/** Model output selects only declared tool parameters. The host independently classifies actual effect, target and scope. */
export function bindGoalTool(tool:GoalManagedAdapterTool,attempt:GoalAttempt,taskAuthorizationId:string,h:Hooks):GoalModelTool{
  return {name:tool.name,description:tool.description,inputSchema:tool.inputSchema,async invoke(args,signal){
    signal.throwIfAborted();
    const classified=tool.classify(args);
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
      const callContext:GoalBrowserContext&{actionId?:string}={
        attemptId:attempt.id,
        taskId:attempt.taskId,
        leaseToken:attempt.leaseToken,
        actionId:admission.actionId,
        canReadTarget:target=>active()&&h.readTargetAllowed?.({...req,now:h.now()},target)===true,
        isTargetDenied:target=>h.readTargetDenied?.({...req,now:h.now()},target)===true,
        canCaptureScreenshot:target=>active()&&h.authorizeScreenshot?.(target)===true,
        onScreenshotCaptured:info=>{
          if(!active()||h.authorizeScreenshot?.(info.target)!==true)return null;
          if(h.onScreenshotReceipt)return h.onScreenshotReceipt(info);
          const shotText=h.sanitize(JSON.stringify({artifactId:info.artifactId,mimeType:info.mimeType,target:info.target}));
          return h.read({
            attemptId:attempt.id,
            capability:'browser.screenshot',
            bindingId:tool.binding.id,
            bindingVersion:tool.binding.version,
            target:info.target,
            result:shotText,
            argumentDigest:sha256Hex(JSON.stringify(['browser.screenshot',info.target,info.artifactId])),
            risk:'low',
            at:info.at,
            observedAt:info.at,
            contentDigest:sha256Hex(shotText),
          });
        },
      };
      const result=await tool.call(args,signal,active,callContext);
      const rawText=h.sanitize(JSON.stringify(result)??'null');
      const truncated=rawText.length>MAX_READ_RESULT_CHARS;
      const text=truncated?rawText.slice(0,MAX_READ_RESULT_CHARS):rawText;
      if(admission.actionId){
        const proof=await tool.verifyEffect!(args,result,signal);
        const settledAt=h.now();
        if(!h.settle(admission.actionId,attempt.id,proof,settledAt))return {status:'uncertain',reason:'receipt_fenced'};
        return {status:proof.state,result:text,receipt:proof.evidenceRef,settledAt,settledAtIso:new Date(settledAt).toISOString()};
      }
      if(!active())return {status:'denied',reason:'scope_ended'};
      const meta=extractBrowserReadMeta(result,text,truncated);
      const ref=h.read({
        attemptId:attempt.id,
        capability:classified.operation.capability,
        bindingId:tool.binding.id,
        bindingVersion:tool.binding.version,
        target:classified.operation.target,
        result:text,
        argumentDigest:classified.operation.argumentDigest,
        risk:classified.operation.risk,
        at:h.now(),
        ...meta,
      });
      return ref?{status:'completed',result:text,receipt:ref}:{status:'denied',reason:'read_receipt_fenced'};
    }catch(e){
      const detail=h.sanitize(e instanceof Error?e.message:String(e));
      const isScopeBlock=e instanceof Error&&e.name==='GoalBrowserScopeError';
      const isNavError=e instanceof Error&&e.name==='GoalBrowserNavigationError';
      const isWrite=!!admission.actionId;
      if(!signal.aborted&&(isWrite||(!isScopeBlock&&!isNavError))){
        try{h.incident?.({attemptId:attempt.id,taskId:attempt.taskId,layer:'mcp',code:'managed_adapter_invocation_failed',detail,binding:tool.binding,at:h.now()});}catch{}
      }
      if(admission.actionId)h.settle(admission.actionId,attempt.id,{state:'unknown',evidenceRef:'adapter_invoked_receipt_unavailable'},h.now());
      const reason=isWrite?'adapter_call_failed':isScopeBlock?'navigation_scope_blocked':isNavError?'page_navigation_failed':'adapter_call_failed';
      return {status:isWrite?'uncertain':'failed',reason,detail};
    }
  }};
}
/** Deterministically restrict adapter tools during bounded repair attempts or after any external effect. */
export function filterToolsForRecovery<T extends Pick<GoalManagedAdapterTool,'verifyEffect'>>(
  tools:readonly T[],
  options:{
    recoveryMode?:string|null;
    hasExternalEffects:boolean;
    repairCapabilities?:readonly string[]|null;
    capabilitiesOf:(tool:T)=>readonly string[];
  },
):T[]{
  if(options.recoveryMode==='revise_output')return [];
  const isCollect=options.recoveryMode==='collect_evidence';
  const stripWrites=isCollect||options.hasExternalEffects;
  const allowed=isCollect?new Set(options.repairCapabilities??[]):null;
  return tools.filter(tool=>{
    if(stripWrites&&tool.verifyEffect)return false;
    if(allowed&&!options.capabilitiesOf(tool).some(cap=>allowed.has(cap)))return false;
    return true;
  });
}
export interface ToolProgressTracker{
  recordCapability(capability:string):void;
  recordActionReceipt():void;
  missingExternalRequirements():readonly EvidenceRequirement[];
  collectedRequirementIds():readonly string[];
  formatChecklist():string;
  formatProgress():string;
  wrap(tool:GoalModelTool,meta:{capabilities:readonly string[];isWrite:boolean}):GoalModelTool;
}
/** Track required evidence coverage, enforce reserved tool budget for missing evidence, and warn on identical repeated reads. */
export function createToolProgressTracker(input:{
  requirements:readonly EvidenceRequirement[];
  maxCalls:number;
  reservedCalls:number;
  initialCollectedCapabilities?:readonly string[];
  initialHasActionReceipt?:boolean;
}):ToolProgressTracker{
  const required=input.requirements.filter(r=>r.required);
  const externalRequired=required.filter(r=>r.kind==='screenshot'||r.kind==='read_receipt'||r.kind==='action_receipt');
  const collectedCaps=new Set<string>(input.initialCollectedCapabilities??[]);
  const collectedKinds=new Set<string>();
  if(collectedCaps.size>0)collectedKinds.add('read_receipt');
  if(collectedCaps.has('browser.screenshot'))collectedKinds.add('screenshot');
  if(input.initialHasActionReceipt)collectedKinds.add('action_receipt');
  const repeatCounts=new Map<string,number>();
  let callCount=0;
  const isSatisfied=(r:EvidenceRequirement):boolean=>{
    if(r.kind==='action_receipt')return collectedKinds.has('action_receipt');
    if(r.kind==='screenshot')return collectedKinds.has('screenshot')||(!!r.capability&&collectedCaps.has(r.capability));
    if(r.kind==='read_receipt')return r.capability?collectedCaps.has(r.capability):collectedKinds.has('read_receipt');
    return false;
  };
  const missingExternalRequirements=()=>externalRequired.filter(r=>!isSatisfied(r));
  const collectedRequirementIds=()=>externalRequired.filter(isSatisfied).map(r=>r.id);
  const formatChecklist=()=>externalRequired.map(r=>`${isSatisfied(r)?'✓':'✗'} ${r.label}${r.capability?` (${r.capability})`:''}`).join('；');
  const formatProgress=()=>{
    const done=externalRequired.filter(isSatisfied).length;
    const remaining=Math.max(0,input.maxCalls-callCount);
    const details=externalRequired.length?`；${formatChecklist()}`:'';
    return `证据完成度 ${done}/${externalRequired.length}${details}；剩余工具调用 ${remaining} 次`;
  };
  const parsePayload=(out:unknown):Record<string,unknown>|null=>{
    if(!out||typeof out!=='object'||Array.isArray(out))return null;
    const rec=out as Record<string,unknown>;
    if(typeof rec.result==='string'){
      try{
        const inner=JSON.parse(rec.result);
        if(inner&&typeof inner==='object'&&!Array.isArray(inner))return inner as Record<string,unknown>;
      }catch{}
    }
    return rec;
  };
  return {
    recordCapability(capability){
      collectedCaps.add(capability);
      collectedKinds.add('read_receipt');
      if(capability.includes('screenshot'))collectedKinds.add('screenshot');
    },
    recordActionReceipt(){
      collectedKinds.add('action_receipt');
    },
    missingExternalRequirements,
    collectedRequirementIds,
    formatChecklist,
    formatProgress,
    wrap(tool,meta){
      return {
        ...tool,
        async invoke(args,signal){
          const missing=missingExternalRequirements();
          const remainingBefore=input.maxCalls-callCount;
          if(input.reservedCalls>0&&missing.length>0&&remainingBefore<=input.reservedCalls){
            const wantsShot=args.captureScreenshot===true&&missing.some(r=>r.kind==='screenshot'||r.capability==='browser.screenshot');
            const servesMissing=wantsShot
              ||meta.capabilities.some(cap=>missing.some(r=>r.capability===cap||(r.kind==='screenshot'&&cap.includes('screenshot'))))
              ||(meta.isWrite&&missing.some(r=>r.kind==='action_receipt'));
            if(!servesMissing){
              return {
                status:'reserved_budget',
                message:`已进入必需证据预留额度，请立即采集缺失项：${missing.map(r=>r.label).join('、')}`,
                checklist:formatChecklist(),
                remainingCalls:Math.max(0,remainingBefore),
              };
            }
          }
          callCount++;
          const out=await tool.invoke(args,signal);
          if(!out||typeof out!=='object'||Array.isArray(out))return out;
          const rec=out as Record<string,unknown>;
          let warning:string|undefined;
          const payload=parsePayload(out);
          if(meta.isWrite&&rec.status==='confirmed'){
            collectedKinds.add('action_receipt');
            for(const cap of meta.capabilities)collectedCaps.add(cap);
          }else if(!meta.isWrite&&rec.status==='completed'){
            for(const cap of meta.capabilities){
              collectedCaps.add(cap);
              collectedKinds.add('read_receipt');
              if(cap.includes('screenshot'))collectedKinds.add('screenshot');
            }
            if(payload?.screenshot&&payload.screenshotDenied!==true){
              collectedCaps.add('browser.screenshot');
              collectedKinds.add('screenshot');
            }
            const target=typeof args.url==='string'?args.url.trim():typeof args.target==='string'?args.target.trim():'';
            const clickText=typeof args.clickText==='string'?args.clickText.trim():'';
            const rawDigest=typeof payload?.contentDigest==='string'?payload.contentDigest:sha256Hex(typeof rec.result==='string'?rec.result:JSON.stringify(out)??'');
            const key=JSON.stringify([tool.name,target,clickText,rawDigest]);
            const seen=(repeatCounts.get(key)??0)+1;
            repeatCounts.set(key,seen);
            if(seen>=NO_PROGRESS_REPEAT_READ_LIMIT){
              warning=`连续 ${seen} 次读取返回相同内容（${target||tool.name}），请调整策略（例如 clickText、readyWhen、采集截图或汇总输出）`;
            }
          }
          return {
            ...rec,
            evidenceProgress:formatProgress(),
            ...(warning?{progressWarning:warning}:{}),
          };
        },
      };
    },
  };
}
