import type {GoalModelHealthStatus} from '../../contracts/goal-native-provider.js';
import {randomUUID} from 'node:crypto';
import type {GoalSandboxOwnerRoute} from '../../contracts/goal-sandbox-backend.js';
import type {GoalDiscoveryRecord} from '../../contracts/goal-capability-discovery.js';
import type {GoalAuthorization} from '../../contracts/goal-authority-types.js';
import type {GoalSkillVersion} from '../../contracts/goal-skill-lifecycle.js';
import type {GoalDiagnosticRecord} from '../../contracts/goal-incident-diagnostics.js';
import type {GoalIncident} from '../../contracts/goal-incident.js';
import type {GoalBudgetPolicy,GoalBudgetScope,GoalBudgetUsage} from '../../contracts/goal-budget.js';
import type {GoalDefinition,GoalRunSnapshot,GoalTaskSnapshot,GoalTaskSpec,GoalTriggerSpec} from '../../contracts/goal-runtime-types.js';
import type {GoalRuntimePort} from '../../contracts/goal-runtime-port.js';
import type {EvidenceRequirement,GoalSchedulingPort,RecoveryMode,RecoveryRecord,VerificationHistoryEntry,VerificationIssue,VerificationVerdict} from '../../contracts/goal-scheduling-types.js';
import type {GoalChatMessage} from '../../contracts/goal-chat-types.js';
import type {GoalApproval,GoalScopeRequest} from '../../contracts/goal-authority-types.js';
import {HttpError,type WebRouteModule} from './web-http.js';
type DisplayStatusCode='active_running'|'auto_recovering'|'verifying'|'pending_action'|'paused'|'accepted'|'failed'|'cancelled';
type RecoveryUiAction='reverify'|'collect_evidence'|'revise_output'|'retry_step'|'reconcile_effect'|'authorize'|'stop';
interface DisplayVerificationSummary{state:string;reason:string|null;verdict?:VerificationVerdict;issues?:readonly VerificationIssue[]}
interface TaskDisplayStatus{code:DisplayStatusCode;label:string;reason:string;needsUserAction:boolean;actions:readonly RecoveryUiAction[];blocker:GoalTaskSnapshot['blocker'];recoveryMode:RecoveryMode|null;recoveryCount:number;maxRecoveryRounds:number}
interface RunDisplayStatus{code:DisplayStatusCode;label:string;reason:string;needsUserAction:boolean;actions:readonly RecoveryUiAction[];counts:{total:number;activeRunning:number;autoRecovering:number;verifying:number;pendingAction:number;accepted:number;failed:number;cancelled:number}}
const ALLOWED_RECOVERY_MODES=new Set(['reverify','collect_evidence','revise_output','retry_step','reconcile_effect','cancel']);
interface Options{
  port:GoalRuntimePort;store:GoalSchedulingPort;chat?:{submit(id:string,text:string):GoalChatMessage|null;history(n?:number):readonly GoalChatMessage[]};
  createGoal(g:GoalDefinition):void;reviseGoal?(g:GoalDefinition,revision:number):number|null;requestSchedule?(g:GoalDefinition,revision:number,now:number):boolean;installRoot(root:GoalAuthorization):boolean;
  authorization?(id:string):GoalAuthorization|null;
  pendingScopeRequests?():readonly GoalScopeRequest[];resolveScopeRequest?(id:string,revision:number,approved:boolean,now:number,mode?:'automatic'|'notify'|'approve'):boolean;
  pendingApprovals():readonly GoalApproval[];resolveApproval(id:string,key:string,approved:boolean,now:number):boolean;
  discovery?(goalId:string,revision:number):readonly GoalDiscoveryRecord[];
  capabilityGaps?(goal:GoalDefinition,revision:number):readonly {capability:string;reason:string;candidates:readonly string[]}[];
  legacyHistory?(id:string,workMessagesBefore?:number):unknown;legacyReview?(id:string,revision:number):Promise<boolean>;
  legacyReviewStatus?(id:string):{canAutoReview:boolean;reasons:string[];originalState?:string}|null;
  memorySearch?(query:string,signal:AbortSignal):Promise<unknown>;
  memoryMutate?(action:'correct'|'forget',id:string,revision:number,operationId:string,value?:string):Promise<{state:string;reason:string}>;
  memoryRebind?(expectedGenerationId?:string):Promise<{state:string;reason:string}>;
  recentIncidents?():readonly (GoalIncident&{diagnostic?:GoalDiagnosticRecord|null;issueDraft?:unknown})[];
  modelHealth?():{chat:GoalModelHealthStatus;task:GoalModelHealthStatus};
  modelRetry?(lane:'chat'|'task'):boolean;
  sandboxPlacement?(attemptId:string):GoalSandboxOwnerRoute|null;
  sandboxCandidates?():readonly {name:string;version:string;ready:boolean;status:string}[];
  memoryHealth?():{enabled:boolean;counts:Record<string,number>;blocked:unknown};
  mode?():string;isStopped():boolean;emergencyStop(stopped:boolean,now:number):boolean;
  browserArtifacts?(taskId:string):readonly {id:string;target:string;createdAt:number;bytes:number}[];browserArtifact?(id:string):Uint8Array|null;
  skillVersions?():readonly (GoalSkillVersion&{currentProfile?:{decision:string|null;reason:string;at:number;usable:boolean}|null})[];
  incidents?(taskId:string):readonly GoalIncident[];
  budgetUsage?(scope:GoalBudgetScope):GoalBudgetUsage|null;extendBudget?(scope:GoalBudgetScope,version:number,policy:GoalBudgetPolicy,now:number):boolean;
  recoverTask?(req:{taskId:string;expectedAttemptId:string;mode:RecoveryMode;requestKey:string;source:'manual'}):{admitted:boolean;reason:string;record?:RecoveryRecord};
  resolveHumanReview?(taskId:string,action:'reverify'|'collect_evidence'|'revise_output'|'retry_step'|'cancel',requestKey:string,now:number):{admitted:boolean;reason:string};
  verificationHistory?(runId:string):readonly VerificationHistoryEntry[];
  recoveryHistory?(taskId:string):readonly RecoveryRecord[];
  taskHasExternalEffects?(taskId:string):boolean;
  kickReconcile?():void;
  evaluateTaskDisplayStatus?(task:GoalTaskSnapshot,latestVerification?:DisplayVerificationSummary|null,hasExternalEffects?:boolean):TaskDisplayStatus;
  evaluateRunDisplayStatus?(run:Pick<GoalRunSnapshot,'state'|'mode'|'acceptedEvidence'>,tasks:readonly GoalTaskSnapshot[],taskVerifications?:Readonly<Record<string,DisplayVerificationSummary|null|undefined>>,runVerification?:DisplayVerificationSummary|null,taskExternalEffects?:Readonly<Record<string,boolean|undefined>>):RunDisplayStatus;
  availableRecoveryActions?(task:GoalTaskSnapshot,latestVerification?:DisplayVerificationSummary|null,hasExternalEffects?:boolean):readonly RecoveryUiAction[];
  deriveEvidenceRequirements?(task:Pick<GoalTaskSpec,'capabilities'|'outputs'|'evidenceRequirements'|'effectRisk'>):readonly EvidenceRequirement[];
  sanitize(text:string):string;now?:()=>number;
}
export function createGoalRuntimeRoutes(d:Options):WebRouteModule{
  const sanitizeIssues=(issues:readonly VerificationIssue[]|null|undefined)=>issues?.map(i=>({
    ...i,
    description:d.sanitize(i.description),
    missingEvidence:(i.missingEvidence??[]).map(m=>({...m,label:d.sanitize(m.label),...(m.hint?{hint:d.sanitize(m.hint)}:{})})),
  }))??null;
  const sanitizeReqs=(reqs:readonly EvidenceRequirement[])=>reqs.map(m=>({...m,label:d.sanitize(m.label),...(m.hint?{hint:d.sanitize(m.hint)}:{})}));
  const sanitizeRecoveryRecord=(rec:RecoveryRecord)=>({
    ...rec,
    reason:d.sanitize(rec.reason),
    issues:sanitizeIssues(rec.issues)??[],
  });
  const sanitizeVerificationEntry=(entry:VerificationHistoryEntry)=>({
    ...entry,
    reason:d.sanitize(entry.reason),
    decision:{
      ...entry.decision,
      summary:d.sanitize(entry.decision.summary),
      issues:sanitizeIssues(entry.decision.issues)??[],
    },
  });
  const readVerificationHistory=(runId:string)=>d.verificationHistory?.(runId)??d.store.verificationHistory?.(runId)??d.port.verificationHistory?.(runId)??[];
  const readRecoveryHistory=(taskId:string)=>d.recoveryHistory?.(taskId)??d.port.recoveryHistory?.(taskId)??[];
  const readHasExternalEffects=(taskId:string)=>d.taskHasExternalEffects?d.taskHasExternalEffects(taskId):d.port.taskHasExternalEffects?d.port.taskHasExternalEffects(taskId):undefined;
  const latestAttemptIdOf=(attempts:readonly {id:string;number:number}[])=>{
    if(!attempts.length)return null;
    const latest=attempts.reduce((best,cur)=>cur.number>=best.number?cur:best,attempts[0]);
    return latest.id;
  };
  const latestEntry=(entries:readonly VerificationHistoryEntry[],subject:'task'|'run',subjectId:string)=>{
    let best:VerificationHistoryEntry|undefined;
    for(const entry of entries){
      if(entry.subject===subject&&entry.subjectId===subjectId&&(!best||entry.at>=best.at))best=entry;
    }
    return best;
  };
  const snapshot=()=>({
    eventSeq:d.port.latestEventSeq?.()??0,stopped:d.isStopped(),mode:d.mode?.()??'isolated',memory:d.memoryHealth?.(),models:d.modelHealth?.(),sandboxCandidates:d.sandboxCandidates?.(),
    goals:d.port.listGoals().map(g=>({id:g.definition.id,revision:g.revision,state:g.state,kind:g.definition.kind,title:d.sanitize(g.definition.title),objective:d.sanitize(g.definition.objective),requiredCapabilities:g.definition.requiredCapabilities,capabilityGaps:d.capabilityGaps?.(g.definition,g.revision),discovery:d.discovery?.(g.definition.id,g.revision),legacy: g.definition.id.startsWith('legacy:'),legacyReviewStatus:g.definition.id.startsWith('legacy:')?(d.legacyReviewStatus?.(g.definition.id)??null):null,triggerSpec:g.definition.triggerSpec,nextDue:g.definition.triggerSpec?.map(t=>({id:t.id,at:d.store.cursor(g.definition.id,g.revision,t.id)})),pendingSchedule:d.port.pendingSchedule?.(g.definition.id)?.definition.triggerSpec,acceptance:g.definition.acceptance.map(d.sanitize),authorizationRef:g.definition.authorizationRef,authorizationProposal:g.definition.authorizationProposal?.map(r=>({...r,target:d.sanitize(r.target)})),authorization:g.definition.authorizationRef?d.authorization?.(g.definition.authorizationRef):null})),
    runs:d.port.listRuns(100).map(r=>{
      const verifications=d.store.verificationStatus?.(r.id);
      const rawVerifHistory=readVerificationHistory(r.id);
      const runVerifStatus=verifications?.find(v=>v.subject==='run'&&v.id===r.id);
      const runLatestEntry=latestEntry(rawVerifHistory,'run',r.id);
      const runVerification:DisplayVerificationSummary|null=runVerifStatus||runLatestEntry?{
        state:runVerifStatus?.state??(runLatestEntry?.verdict==='accepted'?'accepted':'blocked'),
        reason:runVerifStatus?.reason??runLatestEntry?.reason??null,
        ...(runLatestEntry?{verdict:runLatestEntry.verdict,issues:runLatestEntry.decision.issues}:{}),
      }:null;
      const tasks=d.port.listTasks(r.id);
      const taskVerifications:Record<string,DisplayVerificationSummary|null>={};
      const taskExternalEffects:Record<string,boolean|undefined>={};
      const taskViews=tasks.map(t=>{
        const attempts=d.port.attempts(t.id);
        const tvStatus=verifications?.find(v=>v.subject==='task'&&v.id===t.id);
        const tvEntry=latestEntry(rawVerifHistory,'task',t.id);
        const tvSummary:DisplayVerificationSummary|null=tvStatus||tvEntry?{
          state:tvStatus?.state??(tvEntry?.verdict==='accepted'?'accepted':'blocked'),
          reason:tvStatus?.reason??tvEntry?.reason??null,
          ...(tvEntry?{verdict:tvEntry.verdict,issues:tvEntry.decision.issues}:{}),
        }:null;
        taskVerifications[t.id]=tvSummary;
        const hasExternalEffects=readHasExternalEffects(t.id);
        taskExternalEffects[t.id]=hasExternalEffects;
        const rawDisplay=d.evaluateTaskDisplayStatus?.(t,tvSummary,hasExternalEffects);
        const displayStatus=rawDisplay?{...rawDisplay,label:d.sanitize(rawDisplay.label),reason:d.sanitize(rawDisplay.reason)}:undefined;
        const availableActions=d.availableRecoveryActions?d.availableRecoveryActions(t,tvSummary,hasExternalEffects):displayStatus?.actions;
        const evidenceRequirements=d.deriveEvidenceRequirements?sanitizeReqs(d.deriveEvidenceRequirements(t)):(t.evidenceRequirements?sanitizeReqs(t.evidenceRequirements):undefined);
        const recoveryHistory=readRecoveryHistory(t.id).map(sanitizeRecoveryRecord);
        const effectiveIssues=t.repairIssues?.length?t.repairIssues:(t.state!=='succeeded'?tvSummary?.issues:null);
        return {
          id:t.id,title:d.sanitize(t.objective),state:t.state,blocker:t.blocker,incidents:d.incidents?.(t.id),
          artifacts:d.browserArtifacts?.(t.id).map(a=>({...a,target:d.sanitize(a.target)})),accepted:!!t.acceptedEvidence,
          ...(displayStatus?{displayStatus}:{}),
          recoveryCount:t.recoveryCount??0,
          recoveryMode:t.recoveryMode??null,
          repairFeedback:t.repairFeedback?d.sanitize(t.repairFeedback):null,
          repairIssues:sanitizeIssues(effectiveIssues),
          ...(evidenceRequirements!==undefined?{evidenceRequirements}:{}),
          ...(hasExternalEffects!==undefined?{hasExternalEffects}:{}),
          recoveryHistory,
          ...(availableActions!==undefined?{availableActions}:{}),
          latestAttemptId:latestAttemptIdOf(attempts),
          attempts:attempts.map(a=>({
            id:a.id,workerId:a.workerId,number:a.number,state:a.state,stopped:!!a.stopEvidence,
            sandbox:d.sandboxPlacement?.(a.id),observation:a.observation?d.sanitize(a.observation).slice(0,6000):null,
            effectResolution:a.effectResolution??null,
          })),
        };
      });
      const rawRunDisplay=d.evaluateRunDisplayStatus?.(r,tasks,taskVerifications,runVerification,taskExternalEffects);
      const displayStatus=rawRunDisplay?{...rawRunDisplay,label:d.sanitize(rawRunDisplay.label),reason:d.sanitize(rawRunDisplay.reason)}:undefined;
      const verificationHistory=rawVerifHistory.map(sanitizeVerificationEntry);
      return {
        id:r.id,goalId:r.goalId,goalRevision:r.goalRevision,key:r.triggerKey,verifications,
        budget:d.budgetUsage?.({goalId:r.goalId,revision:r.goalRevision,key:r.triggerKey}),
        title:d.sanitize(r.definition.title),state:r.state,mode:r.mode,revision:r.controlRevision,accepted:!!r.acceptedEvidence,
        ...(displayStatus?{displayStatus}:{}),
        verificationHistory,
        tasks:taskViews,
      };
    }),
    workers:d.port.workers().filter(w=>w.state!=='reclaimed').map(w=>({id:w.registration.id,title:d.sanitize(w.registration.displayName??w.registration.id),revision:w.registration.revision,role:w.registration.role,lifecycle:w.registration.lifecycle,state:w.state,capacity:w.registration.maxConcurrency,occupied:w.occupied,capabilities:w.registration.capabilities.available,resourceLocks:w.registration.resourceLocks??[]})),
    incidents:d.recentIncidents?.(),
    skills:d.skillVersions?.().map(s=>({id:s.manifest.id,version:s.manifest.version,state:s.state,provides:s.manifest.provides,reviewReason:s.reviewReason,lastReviewAt:s.lastReviewAt,currentProfile:s.currentProfile})),
    scopeRequests:d.pendingScopeRequests?.().map(q=>({id:q.id,taskId:q.taskId,rootRevision:q.rootRevision,capability:q.operation.capability,target:d.sanitize(q.operation.target),risk:q.operation.risk,preview:d.sanitize(q.operation.reviewPreview??'')})),
    approvals:d.pendingApprovals().map(a=>({id:a.id,taskId:a.taskId,operationKey:a.operationKey,capability:a.operation.capability,target:d.sanitize(a.operation.target),risk:a.operation.risk,preview:d.sanitize(a.operation.reviewPreview??''),expiresAt:a.expiresAt})),
    occurrences:d.port.listOccurrences(100).map(o=>({...o,budget:d.budgetUsage?.({goalId:o.goalId,revision:o.goalRevision,key:o.key})}))
  });
  return {name:'goal-runtime',async handle(ctx){
    const p=ctx.url.pathname;
    if(p!=='/api/goal-runtime'&&!p.startsWith('/api/goal-runtime/'))return false;
    if(!ctx.ownerSessionKey||!ctx.authenticated)throw new HttpError(403,'仅配对本人可管理目标。');
    ctx.res.setHeader('Cache-Control','no-store');
    const artifact=/^\/api\/goal-runtime\/browser-artifacts\/([a-f0-9-]{36})$/.exec(p);
    if(ctx.method==='GET'&&artifact&&d.browserArtifact){const data=d.browserArtifact(artifact[1]);if(!data)throw new HttpError(404,'截图不存在');
      ctx.res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':data.byteLength,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).end(data);return true;}
    const legacy=/^\/api\/goal-runtime\/legacy-history\/([^/]+)$/.exec(p);
    if(ctx.method==='GET'&&legacy&&d.legacyHistory){
      const cursor=ctx.url.searchParams.get('before'),before=cursor===null?undefined:Number(cursor);
      if(before!==undefined&&(!Number.isSafeInteger(before)||before<1))throw new HttpError(400,'历史对话游标无效');
      const data=d.legacyHistory(decodeURIComponent(legacy[1]),before);
      if(!data)throw new HttpError(404,'旧目标记录不存在');
      ctx.sendJson(200,data);return true;
    }
    if(ctx.method==='GET'&&p==='/api/goal-runtime/events'){
      const after=Number(ctx.url.searchParams.get('after')??0);
      if(!Number.isSafeInteger(after)||after<0)throw new HttpError(400,'事件游标无效');
      const latest=d.port.latestEventSeq?.()??0,events=after>latest?[]:d.port.events(after,200).map(e=>({seq:e.seq,at:e.at,runId:e.runId,subjectId:e.subjectId,type:e.type}));
      ctx.sendJson(200,{latest,events,resetRequired:after>latest,hasMore:!!events.length&&events.at(-1)!.seq<latest});
      return true;
    }
    if(ctx.method==='GET'&&p==='/api/goal-runtime/memory'&&d.memorySearch){
      const q=(ctx.url.searchParams.get('query')??'').trim();
      if(!q||q.length>160)throw new HttpError(400,'请输入 1–160 字查询词');
      ctx.sendJson(200,await d.memorySearch(q,AbortSignal.timeout(15000)));
      return true;
    }
    if(ctx.method==='GET'&&p==='/api/goal-runtime/chat'&&d.chat){ctx.sendJson(200,{messages:d.chat.history()});return true;}
    if(ctx.method==='GET'&&p==='/api/goal-runtime'){ctx.sendJson(200,snapshot());return true;}
    if(ctx.method!=='POST')return false;
    const body=await ctx.readJson(32000),now=(d.now??Date.now)();
    let accepted=false;
    try{
      if(p==='/api/goal-runtime/models/retry'&&d.modelRetry){
        if(body.lane!=='chat'&&body.lane!=='task')throw new HttpError(400,'模型服务类型无效');
        const ok=d.modelRetry(body.lane);ctx.sendJson(ok?200:409,{accepted:ok});
        return true;
      }
      if(p==='/api/goal-runtime/memory/rebind'&&d.memoryRebind){
        if(body.expectedGenerationId!==undefined&&(typeof body.expectedGenerationId!=='string'||!body.expectedGenerationId.trim()||body.expectedGenerationId.length>128))throw new HttpError(400,'记忆代次编号无效');
        ctx.sendJson(200,await d.memoryRebind(typeof body.expectedGenerationId==='string'?body.expectedGenerationId.trim():undefined));
        return true;
      }
      if((p==='/api/goal-runtime/memory/correct'||p==='/api/goal-runtime/memory/forget')&&d.memoryMutate){
        const action=p.endsWith('/correct')?'correct':'forget';
        if(typeof body.id!=='string'||!body.id.trim()||body.id.length>256||!Number.isSafeInteger(body.revision)||Number(body.revision)<1||typeof body.operationId!=='string'||!/^[a-f0-9-]{36}$/.test(body.operationId)||action==='correct'&&(typeof body.value!=='string'||!body.value.trim()||body.value.length>4000))throw new HttpError(400,'记忆版本或更正内容无效');
        const result=await d.memoryMutate(action,body.id,Number(body.revision),body.operationId,typeof body.value==='string'?d.sanitize(body.value):undefined);
        ctx.sendJson(200,result);
        return true;
      }
      if(p==='/api/goal-runtime/chat'&&d.chat){
        if(typeof body.requestId!=='string'||typeof body.text!=='string')throw new HttpError(400,'缺少对话内容');
        const m=d.chat.submit(body.requestId,body.text);
        ctx.sendJson(m?202:409,{accepted:!!m,message:m});
        return true;
      }
      if(p==='/api/goal-runtime/goals'){
        const g={...body.goal as GoalDefinition,id:randomUUID()};
        d.createGoal(g);
        if(g.kind==='once')d.port.enqueue(g.id,'initial','manual',now);
        ctx.sendJson(201,{accepted:true,goalId:g.id});
        return true;
      }
      const goal=/^\/api\/goal-runtime\/goals\/([^/]+)\/(run|pause|resume|archive|revise|review-legacy|authorization)$/.exec(p);
      const run=/^\/api\/goal-runtime\/runs\/([^/]+)\/(pause|resume|cancel)$/.exec(p);
      const worker=/^\/api\/goal-runtime\/workers\/([^/]+)\/retire$/.exec(p);
      const scope=/^\/api\/goal-runtime\/scope-requests\/([^/]+)\/decision$/.exec(p);
      const approval=/^\/api\/goal-runtime\/approvals\/([^/]+)\/decision$/.exec(p);
      if(goal){
        const id=decodeURIComponent(goal[1]);
        if(goal[2]==='run'){
          if(typeof body.requestId!=='string'||!body.requestId.trim())throw new HttpError(400,'缺少请求编号');
          const g=d.port.getGoal(id),trigger=g?.definition.kind==='once'?'manual':g?.definition.triggerSpec?.find(t=>t.kind==='manual')?.id;
          const occ=trigger?d.port.enqueue(id,body.requestId,trigger,now):null;
          if(!occ){ctx.sendJson(409,{accepted:false});return true;}
          ctx.sendJson(200,{accepted:true,queued:occ.state==='queued',state:occ.state,reason:occ.reason??null});
          return true;
        }else if(goal[2]==='authorization'){
          const root=body.authorization as GoalAuthorization;
          if(!root||root.goalId!==id)throw new HttpError(400,'目标授权不匹配');
          accepted=d.installRoot(root);
        }else if(goal[2]==='review-legacy'&&d.legacyReview){
          const status=d.legacyReviewStatus?.(id);
          if(status&&!status.canAutoReview)throw new HttpError(409,status.reasons.join('；')||'此迁移任务无法自动核实，请点击「确认并恢复为新版任务」');
          accepted=Number.isSafeInteger(body.revision)&&await d.legacyReview(id,Number(body.revision));
          if(!accepted)throw new HttpError(409,'自动核实未通过（可能涉及未认证外部写入或触发范围不匹配），请点击「确认并恢复为新版任务」手动确认');
        }else if(goal[2]==='archive'&&d.port.archiveGoal){
          accepted=Number.isSafeInteger(body.revision)&&d.port.archiveGoal(id,Number(body.revision),now);
        }else if(goal[2]==='revise'){
          const prior=d.port.getGoal(id);
          if(!prior||!Number.isSafeInteger(body.revision)||prior.revision!==body.revision||!['active','paused'].includes(prior.state))throw new HttpError(409,'目标状态或版本已变化，请刷新后重试');
          if(prior.definition.id.startsWith('legacy:')&&prior.definition.requiredCapabilities?.includes('capability.unresolved'))throw new HttpError(409,'旧版迁移任务请使用「确认并恢复为新版任务」');
          let title=prior.definition.title;
          if(body.title!==undefined){
            if(typeof body.title!=='string'||!body.title.trim()||body.title.trim().length>200)throw new HttpError(400,'目标标题须为 1 到 200 个字符');
            title=d.sanitize(body.title.trim());
          }
          let objective=prior.definition.objective;
          if(body.objective!==undefined){
            if(typeof body.objective!=='string'||!body.objective.trim()||body.objective.trim().length>12000)throw new HttpError(400,'目标内容须为 1 到 12000 个字符');
            objective=d.sanitize(body.objective.trim());
          }
          let acceptance=prior.definition.acceptance;
          if(body.acceptance!==undefined){
            if(!Array.isArray(body.acceptance)||body.acceptance.length<1||body.acceptance.length>16)throw new HttpError(400,'验收标准须为 1 到 16 条');
            const cleaned=body.acceptance.map(x=>typeof x==='string'?d.sanitize(x.trim()):'');
            if(cleaned.some(x=>!x||x.length>1000)||new Set(cleaned).size!==cleaned.length)throw new HttpError(400,'验收标准须为不重复的非空文本（每条不超过 1000 字）');
            acceptance=cleaned;
          }
          let triggerSpec=prior.definition.triggerSpec;
          const isUpstreamTrigger=(t:GoalTriggerSpec)=>t.kind==='event'&&t.eventType==='goal.run.succeeded';
          const wantsSchedule=body.intervalMinutes!==undefined||body.schedule!==undefined;
          const wantsUpstream=body.upstreamGoalId!==undefined;
          if(wantsSchedule||wantsUpstream){
            if(prior.definition.kind!=='recurring')throw new HttpError(409,'仅长期目标支持调整调度计划');
            const existingSpecs=prior.definition.triggerSpec??[];
            if(existingSpecs.some(t=>(t.kind==='event'&&!isUpstreamTrigger(t))||'objective' in t&&t.objective)||existingSpecs.filter(t=>t.kind!=='manual'&&!isUpstreamTrigger(t)).length>1){
              throw new HttpError(409,'该目标含独立子计划或事件条件，请保留并逐项核实');
            }
            const manual:GoalTriggerSpec={id:'manual',kind:'manual',overlap:'skip'};
            let schedTriggers=existingSpecs.filter(t=>t.kind!=='manual'&&!isUpstreamTrigger(t));
            let upstreamTriggers=existingSpecs.filter(isUpstreamTrigger);
            if(wantsSchedule){
              if(body.schedule!==undefined){
                const sched=body.schedule as {mode?:unknown;intervalMinutes?:unknown;dailyTime?:unknown;timeZone?:unknown};
                if(!sched||typeof sched!=='object')throw new HttpError(400,'调度参数无效');
                if(sched.mode==='manual'){
                  schedTriggers=[];
                }else if(sched.mode==='interval'){
                  const interval=Number(sched.intervalMinutes);
                  if(!Number.isSafeInteger(interval)||interval<1||interval>43200)throw new HttpError(400,'间隔必须为 1 到 43200 分钟');
                  schedTriggers=[{id:'schedule',kind:'interval',startAt:now+interval*60000,intervalMs:interval*60000,overlap:'skip'}];
                }else if(sched.mode==='daily'){
                  const dailyTime=typeof sched.dailyTime==='string'?sched.dailyTime.trim():'';
                  if(!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dailyTime))throw new HttpError(400,'每日时间格式须为 HH:mm');
                  const timeZone=typeof sched.timeZone==='string'&&sched.timeZone.trim()?sched.timeZone.trim():Intl.DateTimeFormat().resolvedOptions().timeZone;
                  try{new Intl.DateTimeFormat('en-US',{timeZone});}catch{throw new HttpError(400,'时区格式无效');}
                  schedTriggers=[{id:'schedule',kind:'daily',startAt:now,scheduleLocalTime:dailyTime,scheduleTimeZone:timeZone,overlap:'skip'}];
                }else{
                  throw new HttpError(400,'不支持的调度模式');
                }
              }else{
                const interval=Number(body.intervalMinutes);
                if(!Number.isSafeInteger(interval)||interval<0||interval>43200)throw new HttpError(400,'间隔必须为 0 到 43200 分钟');
                schedTriggers=interval===0?[]:[{id:'schedule',kind:'interval',startAt:now+interval*60000,intervalMs:interval*60000,overlap:'skip'}];
              }
            }
            if(wantsUpstream){
              if(body.upstreamGoalId===null||body.upstreamGoalId===''){
                upstreamTriggers=[];
              }else if(typeof body.upstreamGoalId==='string'&&body.upstreamGoalId.trim()){
                const upId=body.upstreamGoalId.trim();
                if(upId===id)throw new HttpError(400,'不能将目标联动到自身');
                const src=d.port.getGoal(upId);
                if(!src||src.state==='archived')throw new HttpError(400,'上游目标不存在或已归档');
                upstreamTriggers=[{id:'upstream:'+upId.slice(0,48),kind:'event',eventType:'goal.run.succeeded',sourceId:upId,overlap:'queue'}];
              }else{
                throw new HttpError(400,'上游目标参数无效');
              }
            }
            triggerSpec=[manual,...schedTriggers,...upstreamTriggers];
          }
          const nextDef:GoalDefinition={...prior.definition,title,objective,acceptance,triggerSpec};
          const contentChanged=title!==prior.definition.title||objective!==prior.definition.objective||JSON.stringify(acceptance)!==JSON.stringify(prior.definition.acceptance);
          const scheduleChanged=JSON.stringify(nextDef.triggerSpec)!==JSON.stringify(prior.definition.triggerSpec);
          if(!contentChanged&&!scheduleChanged){
            ctx.sendJson(200,{accepted:true,revision:prior.revision,unchanged:true,requiresReauthorization:false});
            return true;
          }
          if(!contentChanged&&scheduleChanged&&d.requestSchedule){
            accepted=d.requestSchedule(nextDef,Number(body.revision),now);
            if(!accepted)throw new HttpError(409,'目标状态或版本已变化，请刷新后重试');
            d.port.applySchedules?.(now);
            ctx.sendJson(200,{accepted:true,revision:d.port.getGoal(id)?.revision??prior.revision+1,requiresReauthorization:false});
            return true;
          }
          const nextRev=d.reviseGoal?d.reviseGoal(nextDef,Number(body.revision)):d.port.reviseGoal(nextDef,Number(body.revision));
          if(nextRev===null)throw new HttpError(409,'目标状态或版本已变化，请刷新后重试');
          ctx.sendJson(200,{accepted:true,revision:nextRev,requiresReauthorization:Boolean(nextDef.authorizationRef)});
          return true;
        }else {
          const prior=d.port.getGoal(id);
          if(goal[2]==='resume'&&prior?.definition.id.startsWith('legacy:')&&prior.definition.requiredCapabilities?.includes('capability.unresolved'))throw new HttpError(409,'请先核实迁移目标的能力和触发条件');
          accepted=Number.isSafeInteger(body.revision)&&d.port.pauseGoal(id,goal[2]==='pause',Number(body.revision),now);
        }
      }else if(run){
        const runId=decodeURIComponent(run[1]);
        accepted=Number.isSafeInteger(body.revision)&&d.port.controlRun(runId,run[2]==='pause'?'paused':run[2]==='resume'?'running':'cancelling',Number(body.revision),now);
        if(accepted&&run[2]==='cancel'){
          d.kickReconcile?.();
          const updated=d.port.getRun(runId);
          ctx.sendJson(200,{accepted:true,state:updated?.state??null,mode:updated?.mode??null});
          return true;
        }
      }
      else if(worker){
        if(typeof body.revision!=='string')throw new HttpError(400,'缺少 Worker 版本');
        accepted=d.port.retireWorker(decodeURIComponent(worker[1]),body.revision);
        if(accepted)d.port.reconcileWorkers(now);
      }else if(scope&&d.resolveScopeRequest){
        if(!Number.isSafeInteger(body.rootRevision)||typeof body.approved!=='boolean')throw new HttpError(400,'目标授权请求无效');
        if(body.mode!==undefined&&!['automatic','notify','approve'].includes(String(body.mode)))throw new HttpError(400,'授权方式无效');
        accepted=d.resolveScopeRequest(decodeURIComponent(scope[1]),Number(body.rootRevision),body.approved,now,body.mode as 'automatic'|'notify'|'approve'|undefined);
      }else if(approval){
        if(typeof body.operationKey!=='string'||typeof body.approved!=='boolean')throw new HttpError(400,'缺少准确审批参数');
        accepted=d.resolveApproval(decodeURIComponent(approval[1]),body.operationKey,body.approved,now);
        if(accepted)d.port.reconcileApprovals(now);
      }else if(p==='/api/goal-runtime/emergency-stop'){
        if(typeof body.stopped!=='boolean')throw new HttpError(400,'缺少急停状态');
        accepted=d.emergencyStop(body.stopped,now);
      }else if(p==='/api/goal-runtime/extend-budget'&&d.extendBudget){
        const scope=body.scope as GoalBudgetScope;
        if(!scope||typeof scope.goalId!=='string'||typeof scope.key!=='string'||!Number.isSafeInteger(scope.revision)||!Number.isSafeInteger(body.version))throw new HttpError(400,'预算范围无效');
        accepted=d.extendBudget({goalId:scope.goalId,revision:scope.revision,key:scope.key},Number(body.version),body.policy as GoalBudgetPolicy,now);
      }else if(p==='/api/goal-runtime/retry-verification'){
        if(!['task','run'].includes(String(body.subject))||typeof body.id!=='string')throw new HttpError(400,'验收请求无效');
        accepted=d.store.wakeVerification(body.subject as 'task'|'run',body.id,now);
      }else if(p==='/api/goal-runtime/recover-task'){
        const taskId=typeof body.taskId==='string'?body.taskId.trim():'';
        const mode=typeof body.mode==='string'?body.mode.trim():'';
        const requestKey=typeof body.requestKey==='string'?body.requestKey.trim():'';
        const hasExpectedAttempt=body.expectedAttemptId!==undefined;
        const expectedAttemptId=typeof body.expectedAttemptId==='string'?body.expectedAttemptId.trim():'';
        if(!taskId||taskId.length>256)throw new HttpError(400,'任务编号无效');
        if(!ALLOWED_RECOVERY_MODES.has(mode))throw new HttpError(400,'恢复动作无效');
        if(!requestKey||requestKey.length>128)throw new HttpError(400,'请求幂等键无效');
        if(hasExpectedAttempt&&typeof body.expectedAttemptId!=='string')throw new HttpError(400,'尝试编号无效');
        let targetTask:GoalTaskSnapshot|undefined;
        for(const r of d.port.listRuns(100)){
          targetTask=d.port.listTasks(r.id).find(t=>t.id===taskId);
          if(targetTask)break;
        }
        if(!targetTask){
          ctx.sendJson(409,{accepted:false,reason:'task_not_found'});
          return true;
        }
        const latestAttemptId=latestAttemptIdOf(d.port.attempts(taskId));
        if(targetTask.state==='verifying'&&!expectedAttemptId)throw new HttpError(400,'验收中的任务必须提供 expectedAttemptId');
        const resolveReview=d.resolveHumanReview??(d.port.resolveHumanReview?(id,act,key,at)=>d.port.resolveHumanReview!(id,act,key,at):undefined);
        if(targetTask.state==='waiting'&&targetTask.blocker==='human_review'){
          if(mode==='reverify'||mode==='collect_evidence'||mode==='revise_output'||mode==='retry_step'||mode==='cancel'){
            if(!resolveReview){
              ctx.sendJson(409,{accepted:false,reason:'human_review_handler_unavailable'});
              return true;
            }
            const res=resolveReview(taskId,mode,requestKey,now);
            ctx.sendJson(res.admitted?200:409,{accepted:res.admitted,reason:d.sanitize(res.reason)});
            return true;
          }
          if(d.recoverTask){
            const res=d.recoverTask({taskId,expectedAttemptId:expectedAttemptId||latestAttemptId||'',mode:'reconcile_effect',requestKey,source:'manual'});
            ctx.sendJson(res.admitted?200:409,{accepted:res.admitted,reason:d.sanitize(res.reason),...(res.record?{record:sanitizeRecoveryRecord(res.record)}:{})});
            return true;
          }
          if(d.port.reconcileEffect){
            const ok=d.port.reconcileEffect(taskId,now);
            ctx.sendJson(ok?200:409,{accepted:ok,reason:ok?'reconcile_requested':'reconcile_rejected'});
            return true;
          }
          ctx.sendJson(409,{accepted:false,reason:'reconcile_handler_unavailable'});
          return true;
        }
        if(mode==='cancel'){
          ctx.sendJson(409,{accepted:false,reason:'use_run_cancel_endpoint'});
          return true;
        }
        if(targetTask.state==='waiting'&&targetTask.blocker==='effect_unverified'&&mode==='reconcile_effect'){
          if(d.recoverTask){
            const res=d.recoverTask({taskId,expectedAttemptId:expectedAttemptId||latestAttemptId||'',mode:'reconcile_effect',requestKey,source:'manual'});
            ctx.sendJson(res.admitted?200:409,{accepted:res.admitted,reason:d.sanitize(res.reason),...(res.record?{record:sanitizeRecoveryRecord(res.record)}:{})});
            return true;
          }
          if(d.port.reconcileEffect){
            const ok=d.port.reconcileEffect(taskId,now);
            ctx.sendJson(ok?200:409,{accepted:ok,reason:ok?'reconcile_requested':'reconcile_rejected'});
            return true;
          }
          ctx.sendJson(409,{accepted:false,reason:'reconcile_handler_unavailable'});
          return true;
        }
        if(targetTask.state==='verifying'){
          if(d.recoverTask){
            const res=d.recoverTask({taskId,expectedAttemptId,mode:mode as RecoveryMode,requestKey,source:'manual'});
            ctx.sendJson(res.admitted?200:409,{accepted:res.admitted,reason:d.sanitize(res.reason),...(res.record?{record:sanitizeRecoveryRecord(res.record)}:{})});
            return true;
          }
          if(mode==='reverify'){
            if(latestAttemptId&&expectedAttemptId!==latestAttemptId){
              ctx.sendJson(409,{accepted:false,reason:'stale_attempt'});
              return true;
            }
            const ok=d.store.wakeVerification('task',taskId,now);
            ctx.sendJson(ok?200:409,{accepted:ok,reason:ok?'verification_woken':'verification_not_blocked'});
            return true;
          }
          ctx.sendJson(409,{accepted:false,reason:'recovery_handler_unavailable'});
          return true;
        }
        ctx.sendJson(409,{accepted:false,reason:'task_not_recoverable'});
        return true;
      }else if(p==='/api/goal-runtime/retry-plan'){
        if(typeof body.goalId!=='string'||typeof body.key!=='string'||!body.goalId.trim()||!body.key.trim())throw new HttpError(400,'规划重试参数无效');
        const g=d.port.getGoal(body.goalId);
        if(!g||g.state!=='active')throw new HttpError(409,'目标当前不是跟进中状态，请刷新后重试');
        accepted=d.store.wakePlan(body.goalId,body.key);
      }else return false;
      ctx.sendJson(accepted?200:409,{accepted});
      return true;
    }catch(e){if(e instanceof HttpError)throw e;throw new HttpError(400,'目标操作未通过验证');}
  }};
}
