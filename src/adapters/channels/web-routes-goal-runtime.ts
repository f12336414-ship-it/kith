import {randomUUID} from 'node:crypto';
import type {GoalAuthorization} from '../../contracts/goal-authority-types.js';
import type {GoalSkillVersion} from '../../contracts/goal-skill-lifecycle.js';
import type {GoalIncident} from '../../contracts/goal-incident.js';
import type {GoalBudgetPolicy,GoalBudgetScope,GoalBudgetUsage} from '../../contracts/goal-budget.js';
import type {GoalDefinition} from '../../contracts/goal-runtime-types.js';
import type {GoalRuntimePort} from '../../contracts/goal-runtime-port.js';
import type {GoalSchedulingPort} from '../../contracts/goal-scheduling-types.js';
import type {GoalChatMessage} from '../../contracts/goal-chat-types.js';
import type {GoalApproval,GoalScopeRequest} from '../../contracts/goal-authority-types.js';
import {HttpError,type WebRouteModule} from './web-http.js';
interface Options{
  port:GoalRuntimePort;store:GoalSchedulingPort;chat?:{submit(id:string,text:string):GoalChatMessage|null;history(n?:number):readonly GoalChatMessage[]};
  createGoal(g:GoalDefinition):void;installRoot(root:GoalAuthorization):boolean;
  authorization?(id:string):GoalAuthorization|null;
  pendingScopeRequests?():readonly GoalScopeRequest[];resolveScopeRequest?(id:string,revision:number,approved:boolean,now:number,mode?:'automatic'|'notify'|'approve'):boolean;
  pendingApprovals():readonly GoalApproval[];resolveApproval(id:string,key:string,approved:boolean,now:number):boolean;
  modelHealth?():{chat:{configured:boolean;label:string;status:string};task:{configured:boolean;label:string;status:string}};
  memoryHealth?():{enabled:boolean;counts:Record<string,number>;blocked:unknown};
  mode?():string;isStopped():boolean;emergencyStop(stopped:boolean,now:number):boolean;
  browserArtifacts?(taskId:string):readonly {id:string;target:string;createdAt:number;bytes:number}[];browserArtifact?(id:string):Uint8Array|null;
  skillVersions?():readonly GoalSkillVersion[];
  incidents?(taskId:string):readonly GoalIncident[];
  budgetUsage?(scope:GoalBudgetScope):GoalBudgetUsage|null;extendBudget?(scope:GoalBudgetScope,version:number,policy:GoalBudgetPolicy,now:number):boolean;
  sanitize(text:string):string;now?:()=>number;
}
export function createGoalRuntimeRoutes(d:Options):WebRouteModule{
  const snapshot=()=>({
    stopped:d.isStopped(),mode:d.mode?.()??'isolated',memory:d.memoryHealth?.(),models:d.modelHealth?.(),
    goals:d.port.listGoals().map(g=>({id:g.definition.id,revision:g.revision,state:g.state,kind:g.definition.kind,title:d.sanitize(g.definition.title),objective:d.sanitize(g.definition.objective),authorizationRef:g.definition.authorizationRef,authorizationProposal:g.definition.authorizationProposal?.map(r=>({...r,target:d.sanitize(r.target)})),authorization:g.definition.authorizationRef?d.authorization?.(g.definition.authorizationRef):null})),
    runs:d.port.listRuns(100).map(r=>({id:r.id,goalId:r.goalId,goalRevision:r.goalRevision,key:r.triggerKey,verifications:d.store.verificationStatus?.(r.id),budget:d.budgetUsage?.({goalId:r.goalId,revision:r.goalRevision,key:r.triggerKey}),title:d.sanitize(r.definition.title),state:r.state,mode:r.mode,revision:r.controlRevision,accepted:!!r.acceptedEvidence,
      tasks:d.port.listTasks(r.id).map(t=>({id:t.id,title:d.sanitize(t.objective),state:t.state,blocker:t.blocker,incidents:d.incidents?.(t.id),artifacts:d.browserArtifacts?.(t.id).map(a=>({...a,target:d.sanitize(a.target)})),accepted:!!t.acceptedEvidence,
        attempts:d.port.attempts(t.id).map(a=>({id:a.id,workerId:a.workerId,number:a.number,state:a.state,stopped:!!a.stopEvidence,observation:a.observation?d.sanitize(a.observation).slice(0,6000):null}))}))})),
    workers:d.port.workers().filter(w=>w.state!=='reclaimed').map(w=>({id:w.registration.id,title:d.sanitize(w.registration.displayName??w.registration.id),revision:w.registration.revision,role:w.registration.role,lifecycle:w.registration.lifecycle,state:w.state,capacity:w.registration.maxConcurrency,occupied:w.occupied,capabilities:w.registration.capabilities.available})),
    skills:d.skillVersions?.().map(s=>({id:s.manifest.id,version:s.manifest.version,state:s.state,provides:s.manifest.provides,reviewReason:s.reviewReason,lastReviewAt:s.lastReviewAt})),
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
    if(ctx.method==='GET'&&p==='/api/goal-runtime/chat'&&d.chat){ctx.sendJson(200,{messages:d.chat.history()});return true;}
    if(ctx.method==='GET'&&p==='/api/goal-runtime'){ctx.sendJson(200,snapshot());return true;}
    if(ctx.method!=='POST')return false;
    const body=await ctx.readJson(32000),now=(d.now??Date.now)();
    let accepted=false;
    try{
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
      const goal=/^\/api\/goal-runtime\/goals\/([^/]+)\/(run|pause|resume|authorization)$/.exec(p);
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
        }else accepted=Number.isSafeInteger(body.revision)&&d.port.pauseGoal(id,goal[2]==='pause',Number(body.revision),now);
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
