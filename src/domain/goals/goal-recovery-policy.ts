import {createHash} from 'node:crypto';
import {MAX_AUTO_RECOVERY_ROUNDS} from '../../contracts/goal-budget.js';
import type {EvidenceRequirement,RecoveryMode,VerificationDecision,VerificationIssue,VerificationVerdict} from '../../contracts/goal-execution-provider.js';
import type {GoalRunSnapshot,GoalTaskSnapshot,GoalTaskSpec} from '../../contracts/goal-runtime-types.js';

const DEFAULT_TIME_ZONE='Asia/Shanghai';
const MAX_TASK_ATTEMPTS=12;
const READ_ONLY_CAPABILITY=/(^|\.)(read|get|list|search|fetch|screenshot|inspect|view|query|check|compute)$/;
const BROWSER_STATUS_RANK:Readonly<Record<string,number>>={
  LOAD_TIMEOUT:0,
  TAB_NOT_FOUND:1,
  LOGIN_REQUIRED:1,
  PARTIAL_CONTENT:2,
  EMPTY_CONFIRMED:3,
  CONTENT_READY:4,
};

export type RecoveryDecision=
  |{action:'none';reason:string}
  |{
    action:'recover';
    mode:RecoveryMode;
    auto:boolean;
    reason:string;
    allowedCapabilities?:readonly string[];
    needsAuthorization?:boolean;
  };

export type DisplayStatusCode=
  |'active_running'
  |'auto_recovering'
  |'verifying'
  |'pending_action'
  |'paused'
  |'accepted'
  |'failed'
  |'cancelled';

export type RecoveryUiAction=
  |'reverify'
  |'collect_evidence'
  |'revise_output'
  |'retry_step'
  |'reconcile_effect'
  |'authorize'
  |'stop';

export interface DisplayVerificationSummary{
  state:string;
  reason:string|null;
  verdict?:VerificationVerdict;
  issues?:readonly VerificationIssue[];
}

export interface TaskDisplayStatus{
  code:DisplayStatusCode;
  label:string;
  reason:string;
  needsUserAction:boolean;
  actions:readonly RecoveryUiAction[];
  blocker:GoalTaskSnapshot['blocker'];
  recoveryMode:RecoveryMode|null;
  recoveryCount:number;
  maxRecoveryRounds:number;
}

export interface RunDisplayStatus{
  code:DisplayStatusCode;
  label:string;
  reason:string;
  needsUserAction:boolean;
  actions:readonly RecoveryUiAction[];
  counts:{
    total:number;
    activeRunning:number;
    autoRecovering:number;
    verifying:number;
    pendingAction:number;
    accepted:number;
    failed:number;
    cancelled:number;
  };
}

function isReadOnlyCapability(capability:string):boolean{
  return READ_ONLY_CAPABILITY.test(capability);
}

function isMissingActionReceipt(issues:readonly VerificationIssue[]):boolean{
  return issues.some(issue=>
    issue.code==='missing_evidence'
    &&(issue.criterionId==='action_receipt'||(issue.missingEvidence??[]).some(m=>m.kind==='action_receipt')),
  );
}

function readOnlyCapabilities(taskCapabilities:readonly string[],authorizedReadCapabilities?:readonly string[]):readonly string[]{
  const candidates=authorizedReadCapabilities===undefined
    ?taskCapabilities.filter(isReadOnlyCapability)
    :taskCapabilities.filter(cap=>authorizedReadCapabilities.includes(cap)&&isReadOnlyCapability(cap));
  return [...new Set(candidates)].sort();
}

function normalizeList(items:readonly string[]):string[]{
  return [...new Set(items)].sort();
}

function browserStatusesImproved(prev:readonly string[]|undefined,next:readonly string[]|undefined):boolean{
  if(!prev?.length||!next?.length)return false;
  const bestRank=(values:readonly string[])=>values.reduce((max,status)=>Math.max(max,BROWSER_STATUS_RANK[status]??-1),-1);
  return bestRank(next)>bestRank(prev);
}

export function deriveEvidenceRequirements(
  task:Pick<GoalTaskSpec,'capabilities'|'outputs'|'evidenceRequirements'|'effectRisk'>,
):readonly EvidenceRequirement[]{
  if(task.evidenceRequirements?.length)return task.evidenceRequirements;
  const reqs:EvidenceRequirement[]=[];
  if(task.effectRisk==='possible_write'){
    reqs.push({
      id:'req:action_receipt',
      kind:'action_receipt',
      label:'外部操作回执',
      required:true,
    });
  }
  for(const capability of task.capabilities??[]){
    if(capability==='goal.compute')continue;
    if(capability.includes('screenshot')){
      reqs.push({
        id:`req:cap:${capability}`,
        kind:'screenshot',
        label:`截图回执（${capability}）`,
        required:true,
        capability,
        freshness:'current_attempt',
      });
      continue;
    }
    if(isReadOnlyCapability(capability)){
      reqs.push({
        id:`req:cap:${capability}`,
        kind:'read_receipt',
        label:`读取回执（${capability}）`,
        required:true,
        capability,
        freshness:'any',
      });
    }
  }
  for(const outputKey of task.outputs??[]){
    reqs.push({
      id:`req:out:${outputKey}`,
      kind:'structured_data',
      label:`交付成果（${outputKey}）`,
      required:true,
    });
  }
  return reqs;
}

export function formatBusinessDate(nowMs:number,timeZone:string=DEFAULT_TIME_ZONE):string{
  const parts=new Intl.DateTimeFormat('en-US',{
    timeZone,
    year:'numeric',
    month:'2-digit',
    day:'2-digit',
  }).formatToParts(new Date(nowMs));
  const get=(type:Intl.DateTimeFormatPartTypes)=>parts.find(p=>p.type===type)?.value??'';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function computeEvidenceProgressFingerprint(input:{
  receiptDigests:readonly string[];
  browserStatuses:readonly string[];
  artifactDigests:readonly string[];
  issueCodes:readonly string[];
  missingIds:readonly string[];
}):string{
  const canonical={
    receiptDigests:normalizeList(input.receiptDigests),
    browserStatuses:normalizeList(input.browserStatuses),
    artifactDigests:normalizeList(input.artifactDigests),
    issueCodes:normalizeList(input.issueCodes),
    missingIds:normalizeList(input.missingIds),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function hasMeaningfulRecoveryProgress(
  prevFingerprint:string|null,
  nextFingerprint:string,
  prevMissingIds:readonly string[],
  nextMissingIds:readonly string[],
  prevBrowserStatuses?:readonly string[],
  nextBrowserStatuses?:readonly string[],
):boolean{
  if(prevFingerprint===null)return true;
  if(prevFingerprint!==nextFingerprint)return true;
  const nextSet=new Set(nextMissingIds);
  if(prevMissingIds.some(id=>!nextSet.has(id)))return true;
  return browserStatusesImproved(prevBrowserStatuses,nextBrowserStatuses);
}

export function resolveRecoveryPolicy(input:{
  task:GoalTaskSnapshot;
  decision:VerificationDecision;
  hasConfirmedEffect:boolean;
  hasUnknownEffect:boolean;
  hasAuthorizedReadCapabilities:boolean;
  prevProgressFingerprint:string|null;
  nextProgressFingerprint:string;
  prevMissingIds?:readonly string[];
  nextMissingIds?:readonly string[];
  maxAutoRounds?:number;
  autoCollectEnabled?:boolean;
  authorizedReadCapabilities?:readonly string[];
  prevBrowserStatuses?:readonly string[];
  nextBrowserStatuses?:readonly string[];
}):RecoveryDecision{
  const {task,decision}=input;
  const issues=decision.issues;
  const hasCode=(code:VerificationIssue['code'])=>issues.some(issue=>issue.code===code);
  const recoveryCount=task.recoveryCount??0;
  const maxRounds=input.maxAutoRounds??task.maxRecoveryRounds??MAX_AUTO_RECOVERY_ROUNDS;
  const hasProgress=hasMeaningfulRecoveryProgress(
    input.prevProgressFingerprint,
    input.nextProgressFingerprint,
    input.prevMissingIds??[],
    input.nextMissingIds??[],
    input.prevBrowserStatuses,
    input.nextBrowserStatuses,
  );

  if(input.hasUnknownEffect||hasCode('effect_unknown')){
    return {
      action:'recover',
      mode:'reconcile_effect',
      auto:true,
      reason:'External effect state is unknown and must be reconciled before retrying',
    };
  }
  if(decision.verdict==='accepted'){
    return {action:'none',reason:decision.summary||'Verification accepted'};
  }
  if(hasCode('goal_conflict')){
    return {
      action:'recover',
      mode:'human_review',
      auto:false,
      reason:'Verification found a conflict with the goal definition or constraints',
    };
  }
  if(hasCode('budget_exhausted')){
    return {
      action:'recover',
      mode:'human_review',
      auto:false,
      reason:'Goal budget is exhausted',
    };
  }
  if(hasCode('access_required')){
    return {
      action:'recover',
      mode:'human_review',
      auto:false,
      needsAuthorization:true,
      reason:'Additional access or authorization is required to gather evidence',
    };
  }
  if(hasCode('provider_unavailable')){
    return {
      action:'recover',
      mode:'wait_environment',
      auto:true,
      reason:'Execution provider or external environment is temporarily unavailable',
    };
  }

  const checkAutoBudget=(label:string):string|null=>{
    if(recoveryCount>=maxRounds)return `Auto recovery exhausted (${recoveryCount}/${maxRounds} rounds) for ${label}`;
    if(task.attemptCount>=MAX_TASK_ATTEMPTS)return `Task attempt limit reached (${task.attemptCount}/${MAX_TASK_ATTEMPTS})`;
    if(!hasProgress)return `No meaningful progress detected during ${label}`;
    return null;
  };

  if(hasCode('missing_evidence')||hasCode('stale_evidence')){
    if(isMissingActionReceipt(issues)&&!input.hasConfirmedEffect){
      return {
        action:'recover',
        mode:'human_review',
        auto:false,
        reason:'Missing confirmed external action receipt; human review required before retrying',
      };
    }
    if(input.autoCollectEnabled===false){
      return {
        action:'recover',
        mode:'human_review',
        auto:false,
        reason:'Automatic evidence collection is disabled',
      };
    }
    const blockedReason=checkAutoBudget('evidence collection');
    if(blockedReason){
      return {action:'recover',mode:'human_review',auto:false,reason:blockedReason};
    }
    const allowedCapabilities=readOnlyCapabilities(task.capabilities,input.authorizedReadCapabilities);
    if(!input.hasAuthorizedReadCapabilities||allowedCapabilities.length===0){
      return {
        action:'recover',
        mode:'human_review',
        auto:false,
        needsAuthorization:true,
        reason:'No authorized read-only capabilities available to collect missing evidence',
      };
    }
    return {
      action:'recover',
      mode:'collect_evidence',
      auto:true,
      allowedCapabilities,
      reason:'Missing or stale evidence can be collected using authorized read-only capabilities',
    };
  }

  if(hasCode('incomplete_output')||hasCode('quality_insufficient')){
    const blockedReason=checkAutoBudget('output revision');
    if(blockedReason){
      return {action:'recover',mode:'human_review',auto:false,reason:blockedReason};
    }
    return {
      action:'recover',
      mode:'revise_output',
      auto:true,
      allowedCapabilities:[],
      reason:'Output is incomplete or insufficient; revise from existing evidence without write tools',
    };
  }

  if(decision.verdict==='inconclusive'){
    return {
      action:'recover',
      mode:'reverify',
      auto:false,
      reason:decision.summary||'Verification verdict is inconclusive',
    };
  }
  return {
    action:'recover',
    mode:'human_review',
    auto:false,
    reason:decision.summary||'Verification rejected without an automatically recoverable issue',
  };
}

export function availableRecoveryActions(
  task:GoalTaskSnapshot,
  latestVerification?:DisplayVerificationSummary|null,
  hasExternalEffects?:boolean,
):readonly RecoveryUiAction[]{
  if(task.state==='succeeded'||task.state==='cancelled'||task.state==='failed')return [];
  if(task.state==='running'||task.state==='ready')return ['stop'];
  if(task.state==='verifying')return ['reverify','stop'];
  if(task.blocker==='execution_stopping')return [];
  if(task.blocker==='effect_unverified')return ['reconcile_effect'];
  if(task.blocker==='authorization'||task.blocker==='authorization_missing'||task.blocker==='approval'){
    return ['authorize','stop'];
  }
  if(task.blocker==='human_review'){
    const actions:RecoveryUiAction[]=[];
    const issues=latestVerification?.issues??task.repairIssues??[];
    const missingWriteReceipt=isMissingActionReceipt(issues)||(latestVerification?.reason??'').includes('缺少已核实的外部写入回执');
    const canSafeRetryStep=hasExternalEffects===false&&task.attemptCount<MAX_TASK_ATTEMPTS;
    if(issues.some(issue=>issue.code==='effect_unknown'))actions.push('reconcile_effect');
    if(issues.some(issue=>issue.code==='access_required'))actions.push('authorize');
    if(task.effectRisk==='possible_write'&&canSafeRetryStep&&missingWriteReceipt){
      actions.push('retry_step','stop');
      return actions;
    }
    if(task.effectRisk==='possible_write'&&canSafeRetryStep){
      actions.push('retry_step');
    }
    actions.push('reverify');
    if(task.attemptCount<MAX_TASK_ATTEMPTS){
      if(readOnlyCapabilities(task.capabilities).length>0)actions.push('collect_evidence');
      actions.push('revise_output');
    }
    actions.push('stop');
    return actions;
  }
  return ['stop'];
}

export function evaluateTaskDisplayStatus(
  task:GoalTaskSnapshot,
  latestVerification?:DisplayVerificationSummary|null,
  hasExternalEffects?:boolean,
):TaskDisplayStatus{
  const recoveryCount=task.recoveryCount??0;
  const maxRecoveryRounds=task.maxRecoveryRounds??MAX_AUTO_RECOVERY_ROUNDS;
  const recoveryMode=task.recoveryMode??null;
  const actions=availableRecoveryActions(task,latestVerification,hasExternalEffects);
  const base=(code:DisplayStatusCode,label:string,reason:string,needsUserAction:boolean):TaskDisplayStatus=>({
    code,label,reason,needsUserAction,actions,blocker:task.blocker,recoveryMode,recoveryCount,maxRecoveryRounds,
  });
  const repairActive=recoveryMode==='collect_evidence'||recoveryMode==='revise_output';

  switch(task.state){
    case 'succeeded':
      return base('accepted','已验收',task.acceptedEvidence??latestVerification?.reason??'Verified and accepted',false);
    case 'cancelled':
      return base('cancelled','已取消',latestVerification?.reason??task.repairFeedback??'Task cancelled',false);
    case 'failed':
      return base('failed','失败',latestVerification?.reason??task.repairFeedback??'Task failed',false);
    case 'verifying':
      if(latestVerification?.state==='blocked'){
        return base('pending_action','验收未通过',latestVerification.reason??'Verification blocked and requires review',true);
      }
      return base('verifying','验收中',latestVerification?.reason??'Independent verification in progress',false);
    case 'running':
      if(repairActive){
        return base(
          'auto_recovering',
          recoveryMode==='collect_evidence'?'自动补证中':'自动修订中',
          task.repairFeedback??'Automatic recovery attempt in progress',
          false,
        );
      }
      return base('active_running','执行中','Worker attempt in progress',false);
    case 'ready':
      if(repairActive){
        return base(
          'auto_recovering',
          recoveryMode==='collect_evidence'?'等待自动补证':'等待自动修订',
          task.repairFeedback??'Scheduled for automatic recovery',
          false,
        );
      }
      return base('active_running','待执行','Ready to execute',false);
    case 'waiting':
      switch(task.blocker){
        case 'dependencies':
          return base('active_running','等待依赖','Waiting for upstream dependencies',false);
        case 'execution_stopping':
          return base('active_running','正在停止','Waiting for confirmed execution stop',false);
        case 'human_review':
          return base('pending_action','待人工复核',task.repairFeedback??latestVerification?.reason??'Human review required',true);
        case 'approval':
          return base('pending_action','待审批','Waiting for user approval',true);
        case 'authorization':
        case 'authorization_missing':
          return base('pending_action','待授权','Waiting for authorization scope',true);
        case 'effect_unverified':
          return base('pending_action','待核验外部结果','External effect requires reconciliation',true);
        case 'capability':
          return base('pending_action','缺少能力','Required capability is unavailable',true);
        case 'provider':
          return base('pending_action','服务不可用','Execution provider is temporarily unavailable',true);
        case 'budget':
          return base('pending_action','预算耗尽','Goal budget is exhausted',true);
        default:
          return base('pending_action','等待中',latestVerification?.reason??'Waiting for action',true);
      }
  }
}

function lookupVerification(
  map:Readonly<Record<string,DisplayVerificationSummary|null|undefined>>|ReadonlyMap<string,DisplayVerificationSummary|null|undefined>|undefined,
  taskId:string,
):DisplayVerificationSummary|null{
  if(!map)return null;
  if(map instanceof Map)return map.get(taskId)??null;
  return (map as Readonly<Record<string,DisplayVerificationSummary|null|undefined>>)[taskId]??null;
}

function lookupExternalEffects(
  map:Readonly<Record<string,boolean|undefined>>|ReadonlyMap<string,boolean|undefined>|undefined,
  taskId:string,
):boolean|undefined{
  if(!map)return undefined;
  if(map instanceof Map)return map.get(taskId);
  return (map as Readonly<Record<string,boolean|undefined>>)[taskId];
}

export function evaluateRunDisplayStatus(
  run:Pick<GoalRunSnapshot,'state'|'mode'|'acceptedEvidence'>,
  tasks:readonly GoalTaskSnapshot[],
  taskVerifications?:Readonly<Record<string,DisplayVerificationSummary|null|undefined>>|ReadonlyMap<string,DisplayVerificationSummary|null|undefined>,
  runVerification?:DisplayVerificationSummary|null,
  taskExternalEffects?:Readonly<Record<string,boolean|undefined>>|ReadonlyMap<string,boolean|undefined>,
):RunDisplayStatus{
  const counts={
    total:tasks.length,
    activeRunning:0,
    autoRecovering:0,
    verifying:0,
    pendingAction:0,
    accepted:0,
    failed:0,
    cancelled:0,
  };
  const statuses=tasks.map(task=>evaluateTaskDisplayStatus(task,lookupVerification(taskVerifications,task.id),lookupExternalEffects(taskExternalEffects,task.id)));
  for(const status of statuses){
    if(status.code==='active_running')counts.activeRunning++;
    else if(status.code==='auto_recovering')counts.autoRecovering++;
    else if(status.code==='verifying')counts.verifying++;
    else if(status.code==='pending_action')counts.pendingAction++;
    else if(status.code==='accepted')counts.accepted++;
    else if(status.code==='failed')counts.failed++;
    else if(status.code==='cancelled')counts.cancelled++;
  }
  const done=(code:DisplayStatusCode,label:string,reason:string,needsUserAction:boolean,actions:readonly RecoveryUiAction[]):RunDisplayStatus=>({
    code,label,reason,needsUserAction,actions,counts,
  });

  if(run.state==='succeeded')return done('accepted','已验收',run.acceptedEvidence??runVerification?.reason??'Run verified and accepted',false,[]);
  if(run.state==='cancelled')return done('cancelled','已取消',runVerification?.reason??'Run cancelled',false,[]);
  if(run.state==='failed'){
    const failedTask=statuses.find(s=>s.code==='failed');
    return done('failed','失败',runVerification?.reason??failedTask?.reason??'Run failed',false,[]);
  }
  if(run.mode==='cancelling')return done('active_running','正在取消','Run cancellation in progress',false,[]);
  if(run.mode==='paused')return done('paused','已暂停','Run is paused by user',true,['stop']);
  if(counts.pendingAction>0){
    const pending=statuses.filter(s=>s.code==='pending_action');
    const actions=[...new Set(pending.flatMap(s=>s.actions))];
    return done('pending_action','待处理',pending[0]?.reason??'One or more tasks require attention',true,actions);
  }
  if(run.state==='verifying'||(counts.verifying>0&&counts.activeRunning===0&&counts.autoRecovering===0)){
    return done('verifying','验收中',runVerification?.reason??'Independent verification in progress',false,['reverify','stop']);
  }
  if(counts.autoRecovering>0){
    const recovering=statuses.find(s=>s.code==='auto_recovering');
    return done('auto_recovering','自动恢复中',recovering?.reason??'Autonomous recovery in progress',false,['stop']);
  }
  return done('active_running','执行中','Run is actively executing',false,['stop']);
}
