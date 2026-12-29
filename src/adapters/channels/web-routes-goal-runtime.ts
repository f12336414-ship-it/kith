import type {GoalModelHealthStatus} from '../../contracts/goal-native-provider.js';
import {randomUUID} from 'node:crypto';
import type {GoalSandboxOwnerRoute} from '../../contracts/goal-sandbox-backend.js';
import type {GoalDiscoveryRecord} from '../../contracts/goal-capability-discovery.js';
import type {GoalAuthorization} from '../../contracts/goal-authority-types.js';
import type {GoalSkillVersion} from '../../contracts/goal-skill-lifecycle.js';
import type {GoalDiagnosticRecord} from '../../contracts/goal-incident-diagnostics.js';
import type {GoalIncident} from '../../contracts/goal-incident.js';
import type {GoalBudgetPolicy,GoalBudgetScope,GoalBudgetUsage} from '../../contracts/goal-budget.js';
import type {GoalDefinition} from '../../contracts/goal-runtime-types.js';
import type {GoalRuntimePort} from '../../contracts/goal-runtime-port.js';
import type {GoalSchedulingPort} from '../../contracts/goal-scheduling-types.js';
import {CHAT_ATTACHMENT_LIMITS,validateChatAttachments} from '../../contracts/chat-attachment-policy.js';
import type {ChatAttachmentInput} from '../../contracts/types.js';
import type {GoalChatAttachment,GoalChatMessage} from '../../contracts/goal-chat-types.js';
import type {GoalApproval,GoalScopeRequest} from '../../contracts/goal-authority-types.js';
import {HttpError,type WebRouteModule} from './web-http.js';
interface Options{
  port:GoalRuntimePort;store:GoalSchedulingPort;chat?:{submit(id:string,text:string,attachments?:readonly ChatAttachmentInput[]):GoalChatMessage|null;history(n?:number):readonly GoalChatMessage[];attachment?(id:string):(GoalChatAttachment&{data:Uint8Array})|null};
  createGoal(g:GoalDefinition):void;requestSchedule?(g:GoalDefinition,revision:number,now:number):boolean;installRoot(root:GoalAuthorization):boolean;
  authorization?(id:string):GoalAuthorization|null;
  pendingScopeRequests?():readonly GoalScopeRequest[];resolveScopeRequest?(id:string,revision:number,approved:boolean,now:number,mode?:'automatic'|'notify'|'approve'):boolean;
  pendingApprovals():readonly GoalApproval[];resolveApproval(id:string,key:string,approved:boolean,now:number):boolean;
  discovery?(goalId:string,revision:number):readonly GoalDiscoveryRecord[];
  capabilityGaps?(goal:GoalDefinition,revision:number):readonly {capability:string;reason:string;candidates:readonly string[]}[];
  legacyHistory?(id:string,workMessagesBefore?:number):unknown;legacyReview?(id:string,revision:number):Promise<boolean>;
  memorySearch?(query:string,signal:AbortSignal):Promise<unknown>;
  memoryMutate?(action:'correct'|'forget',id:string,revision:number,operationId:string,value?:string):Promise<{state:string;reason:string}>;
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
  sanitize(text:string):string;now?:()=>number;
}
export function createGoalRuntimeRoutes(d:Options):WebRouteModule{
  const snapshot=()=>({
    eventSeq:d.port.latestEventSeq?.()??0,stopped:d.isStopped(),mode:d.mode?.()??'isolated',memory:d.memoryHealth?.(),models:d.modelHealth?.(),sandboxCandidates:d.sandboxCandidates?.(),
    goals:d.port.listGoals().map(g=>({id:g.definition.id,revision:g.revision,state:g.state,kind:g.definition.kind,title:d.sanitize(g.definition.title),objective:d.sanitize(g.definition.objective),requiredCapabilities:g.definition.requiredCapabilities,capabilityGaps:d.capabilityGaps?.(g.definition,g.revision),discovery:d.discovery?.(g.definition.id,g.revision),legacy: g.definition.id.startsWith('legacy:'),triggerSpec:g.definition.triggerSpec,nextDue:g.definition.triggerSpec?.map(t=>({id:t.id,at:d.store.cursor(g.definition.id,g.revision,t.id)})),pendingSchedule:d.port.pendingSchedule?.(g.definition.id)?.definition.triggerSpec,acceptance:g.definition.acceptance.map(d.sanitize),authorizationRef:g.definition.authorizationRef,authorizationProposal:g.definition.authorizationProposal?.map(r=>({...r,target:d.sanitize(r.target)})),authorization:g.definition.authorizationRef?d.authorization?.(g.definition.authorizationRef):null})),
    runs:d.port.listRuns(100).map(r=>({id:r.id,goalId:r.goalId,goalRevision:r.goalRevision,key:r.triggerKey,verifications:d.store.verificationStatus?.(r.id),budget:d.budgetUsage?.({goalId:r.goalId,revision:r.goalRevision,key:r.triggerKey}),title:d.sanitize(r.definition.title),state:r.state,mode:r.mode,revision:r.controlRevision,accepted:!!r.acceptedEvidence,
      tasks:d.port.listTasks(r.id).map(t=>({id:t.id,title:d.sanitize(t.objective),state:t.state,blocker:t.blocker,incidents:d.incidents?.(t.id),artifacts:d.browserArtifacts?.(t.id).map(a=>({...a,target:d.sanitize(a.target)})),accepted:!!t.acceptedEvidence,
        attempts:d.port.attempts(t.id).map(a=>({id:a.id,workerId:a.workerId,number:a.number,state:a.state,stopped:!!a.stopEvidence,sandbox:d.sandboxPlacement?.(a.id),observation:a.observation?d.sanitize(a.observation).slice(0,6000):null}))}))})),
    workers:d.port.workers().filter(w=>w.state!=='reclaimed').map(w=>({id:w.registration.id,title:d.sanitize(w.registration.displayName??w.registration.id),revision:w.registration.revision,role:w.registration.role,lifecycle:w.registration.lifecycle,state:w.state,capacity:w.registration.maxConcurrency,occupied:w.occupied,capabilities:w.registration.capabilities.available})),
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
    if(ctx.method==='GET'&&p==='/api/goal-runtime/chat/attachment-limits'){ctx.sendJson(200,CHAT_ATTACHMENT_LIMITS);return true;}
    const upload=/^\/api\/goal-runtime\/chat\/attachments\/([a-f0-9-]{36})$/.exec(p);
    if(ctx.method==='GET'&&upload&&d.chat?.attachment){
      const a=d.chat.attachment(upload[1]);
      if(!a)throw new HttpError(404,'附件不存在或已损坏');
      const image=a.mimeType.startsWith('image/');
      ctx.res.writeHead(200,{'Content-Type':image?a.mimeType:'application/octet-stream','Content-Length':a.data.byteLength,'Content-Disposition':(image?'inline':'attachment')+"; filename*=UTF-8''"+encodeURIComponent(a.name),'Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; sandbox",'X-Content-Type-Options':'nosniff'}).end(a.data);
      return true;
    }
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
    const body=await ctx.readJson(p==='/api/goal-runtime/chat'?CHAT_ATTACHMENT_LIMITS.maxBodyBytes:32000),now=(d.now??Date.now)();
    let accepted=false;
    try{
      if(p==='/api/goal-runtime/models/retry'&&d.modelRetry){
        if(body.lane!=='chat'&&body.lane!=='task')throw new HttpError(400,'模型服务类型无效');
        const ok=d.modelRetry(body.lane);ctx.sendJson(ok?200:409,{accepted:ok});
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
        let a;try{a=validateChatAttachments(body.attachments);}catch(e){throw new HttpError(400,e instanceof Error?e.message:'附件无效');}
        const m=d.chat.submit(body.requestId,body.text,a);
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
          accepted=!!trigger&&!!d.port.enqueue(id,body.requestId,trigger,now);
        }else if(goal[2]==='authorization'){
          const root=body.authorization as GoalAuthorization;
          if(!root||root.goalId!==id)throw new HttpError(400,'目标授权不匹配');
          accepted=d.installRoot(root);
        }else if(goal[2]==='review-legacy'&&d.legacyReview){
          accepted=Number.isSafeInteger(body.revision)&&await d.legacyReview(id,Number(body.revision));
        }else if(goal[2]==='archive'&&d.port.archiveGoal){
          accepted=Number.isSafeInteger(body.revision)&&d.port.archiveGoal(id,Number(body.revision),now);
        }else if(goal[2]==='revise'&&d.requestSchedule){
          const prior=d.port.getGoal(id);
          if(!prior||!Number.isSafeInteger(body.revision)||prior.revision!==body.revision||prior.definition.kind!=='recurring')throw new HttpError(409,'目标已变更或不是长期目标');
          if(prior.definition.triggerSpec?.some(t=>t.kind==='event'||'objective' in t&&t.objective)||(prior.definition.triggerSpec?.filter(t=>t.kind!=='manual').length??0)>1)throw new HttpError(409,'该目标含独立子计划或事件条件，请保留并逐项核实');
          const interval=Number(body.intervalMinutes);
          if(!Number.isSafeInteger(interval)||interval<0||interval>43200)throw new HttpError(400,'间隔必须为 0 到 43200 分钟');
          const triggerSpec=interval===0?[{id:'manual' as const,kind:'manual' as const,overlap:'skip' as const}]:[{id:'manual' as const,kind:'manual' as const,overlap:'skip' as const},{id:'schedule',kind:'interval' as const,startAt:now+interval*60000,intervalMs:interval*60000,overlap:'skip' as const}];
          accepted=d.requestSchedule({...prior.definition,triggerSpec},Number(body.revision),now);
          if(accepted)d.port.applySchedules?.(now);
        }else {
          const prior=d.port.getGoal(id);
          if(goal[2]==='resume'&&prior?.definition.id.startsWith('legacy:')&&prior.definition.requiredCapabilities?.includes('capability.unresolved'))throw new HttpError(409,'请先核实迁移目标的能力和触发条件');
          accepted=Number.isSafeInteger(body.revision)&&d.port.pauseGoal(id,goal[2]==='pause',Number(body.revision),now);
        }
      }else if(run)accepted=Number.isSafeInteger(body.revision)&&d.port.controlRun(decodeURIComponent(run[1]),run[2]==='pause'?'paused':run[2]==='resume'?'running':'cancelling',Number(body.revision),now);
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
      }else return false;
      ctx.sendJson(accepted?200:409,{accepted});
      return true;
    }catch(e){if(e instanceof HttpError)throw e;throw new HttpError(400,'目标操作未通过验证');}
  }};
}
