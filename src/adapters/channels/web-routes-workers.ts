import type { WorkerConnectionSummary, WorkerOverview, WorkerProfile, WorkerProfileInput, WorkerRepo, WorkerRun } from '../../contracts/worker-types.js';
import { normalizeWorkerInput } from '../../contracts/worker-types.js';
import { HttpError, decodePathParam, type WebRouteModule } from './web-http.js';

const BASE='/api/workers';
const fields=new Set(['name','role','enabled','maxConcurrency','model','mode','taskKinds','offerModel']);
export interface WorkerRoutesDeps {
  workers: WorkerRepo;
  connections(): WorkerConnectionSummary[];
  activeTaskIds(): ReadonlySet<string>;
  schedulerStopped(): boolean;
  availableTaskKinds?: string[];
  onChanged?: () => void;
}

function publicConnections(connections: WorkerConnectionSummary[]): WorkerConnectionSummary[] {
  return connections.map(({id,name,kind,models,maxTasks})=>({id,name,kind,models:[...models],maxTasks}));
}
function hasConnection(p: WorkerProfileInput, connections: WorkerConnectionSummary[]): boolean {
  if (!p.model) return connections.length>0;
  return connections.some(c=>c.id===p.model!.connectionId && (c.models.includes(p.model!.model) || c.kind==='acp' && p.model!.model===''));
}
function bodyFields(body: Record<string,unknown>, update=false): Partial<WorkerProfileInput> {
  if (!body || typeof body!=='object' || Array.isArray(body) || Object.keys(body).some(k=>!fields.has(k) && !(update&&k==='expectedRevision'))) {
    throw new HttpError(400,'未知 Worker 字段');
  }
  const out=Object.fromEntries(Object.entries(body).filter(([k])=>fields.has(k))) as Partial<WorkerProfileInput>;
  if (out.model !== undefined && out.model !== null && (typeof out.model!=='object' || Array.isArray(out.model) ||
      Object.keys(out.model).some(k=>!['connectionId','model'].includes(k)))) throw new HttpError(400,'无效模型配置');
  return out;
}
function checkedProfile(input: WorkerProfileInput, connections: WorkerConnectionSummary[], requireConnection: boolean): WorkerProfileInput {
  try{
    const spec=normalizeWorkerInput(input);
    if(requireConnection && spec.model && !hasConnection(spec,connections)) throw new Error('模型连接或模型不在当前配置中');
    return spec;
  } catch(err){throw new HttpError(400,err instanceof Error?err.message:'无效 Worker');}
}
function historyLimit(raw: string|null): number {
  if(raw===null||raw==='')return 30;
  const n=Number(raw);
  if(!Number.isInteger(n)||n<1||n>200)throw new HttpError(400,'无效查询上限');
  return n;
}
function liveRun(r: WorkerRun, live: ReadonlySet<string>): boolean {
  return !r.finishedAt && live.has(r.taskId) && ['running','waiting_approval'].includes(r.status);
}
function project(profile: WorkerProfile, runs: WorkerRun[], open: WorkerRun[], live: ReadonlySet<string>, connections: WorkerConnectionSummary[]): WorkerOverview {
  const active=open.filter(r=>liveRun(r,live));
  // Claim admission counts every durable open run, even if no live execution is observed.
  const unreconciled=open.filter(r=>!liveRun(r,live));
  return {...profile,activeCount:active.length,occupiedCount:open.length,runs:active,unreconciledRuns:unreconciled,
    recentRuns:runs.filter(r=>Boolean(r.finishedAt)).slice(0,30),
    state:!profile.enabled?'disabled':!hasConnection(profile,connections)?'unconfigured':open.length>=profile.maxConcurrency?'busy':'available'};
}

export function createWorkerRoutes(d: WorkerRoutesDeps): WebRouteModule {
  return {name:'workers',async handle(ctx){
    const {url,method,readJson,sendJson}=ctx,p=url.pathname;
    if(p!==BASE&&!p.startsWith(BASE+'/'))return false;
    if(!ctx.authenticated||!ctx.ownerSessionKey)throw new HttpError(403,'仅已配对的本机浏览器可管理 Worker');
    ctx.res.setHeader('Cache-Control','no-store');
    if(p===BASE&&method==='GET'){
      const connections=publicConnections(d.connections()), live=d.activeTaskIds();
      sendJson(200,{schedulerState:d.schedulerStopped()?'stopped':'running',
        workers:d.workers.list().map(p=>project(p,d.workers.history(p.id,30),d.workers.openRuns(p.id),live,connections)),connections,
        availableTaskKinds:d.availableTaskKinds??['agent-job','workstream-step','mission-step','temp-worker']});return true;
    }
    if(p===BASE&&method==='POST'){
      const input=bodyFields(await readJson(8192));
      const worker=d.workers.create(checkedProfile(input as WorkerProfileInput,publicConnections(d.connections()),true));
      d.onChanged?.();
      sendJson(201,{worker});return true;
    }
    const match=/^\/api\/workers\/([^/]+)(\/runs)?$/.exec(p);
    if(!match)return false;
    const id=decodePathParam(match[1]),current=d.workers.get(id);
    if(!current)throw new HttpError(404,'Worker 不存在');
    if(match[2]&&method==='GET'){
      const runs=d.workers.history(id,historyLimit(url.searchParams.get('limit'))),live=d.activeTaskIds();
      sendJson(200,{runs,liveRunIds:runs.filter(r=>liveRun(r,live)).map(r=>r.runId)});return true;
    }
    if(!match[2]&&method==='PATCH'){
      const body=await readJson(8192),input=bodyFields(body,true),revision=body.expectedRevision;
      if(!Number.isSafeInteger(revision)||Number(revision)<1)throw new HttpError(400,'缺少 Worker 版本');
      if(current.revision!==revision)throw new HttpError(409,'Worker 已变更，请刷新');
      const checked=checkedProfile({...current,...input},publicConnections(d.connections()),Object.hasOwn(input,'model'));
      // Normalize clear-to-inherit and empty kind-list without reintroducing values during repo merge.
      const worker=d.workers.update(id,Number(revision),{...checked,model:checked.model??null,taskKinds:checked.taskKinds??[],offerModel:checked.offerModel===true});
      if(!worker)throw new HttpError(409,'Worker 已变更，请刷新');
      d.onChanged?.();
      sendJson(200,{worker});return true;
    }
    return false;
  }};
}
