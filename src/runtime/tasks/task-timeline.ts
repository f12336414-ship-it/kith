import { createHash } from 'node:crypto';
import { isBoundExternalAction, isTrustedVerificationEvidence } from '../../contracts/external-action-types.js';
import type { ArtifactOwner } from '../../contracts/artifact-ownership.js';
import type { TaskRecord } from '../../contracts/types.js';
import type { TaskTraceView } from '../../contracts/runtime-types.js';
import type { TaskTimelineEntry, TaskTimelineInputs, TaskTimelineResult, TaskTimelineView, TimelineActionInput, TimelineVerification, TimelineWorker } from '../../contracts/task-timeline.js';
import type { WorkerAssignment } from '../../contracts/worker-types.js';
import { redactSecrets } from '../../kernel/dlp.js';

const safeTime=(raw:unknown):string|undefined=>typeof raw==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)&&Number.isFinite(Date.parse(raw))?new Date(raw).toISOString():undefined;
const short=(raw:string)=>redactSecrets(typeof raw==='string'?raw:'').replace(/https?:\/\/[^\s<>"']+/gi,'[链接]').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[邮箱]').replace(/\s+/g,' ').trim().slice(0,120);
const opaque=(kind:string,...parts:string[])=>kind+':'+createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0,18);
const worker=(a:WorkerAssignment):TimelineWorker=>({id:a.workerId,name:short(a.workerName),revision:a.workerRevision,role:short(a.workerRole??'')});
const known=(value:unknown,options:readonly string[],fallback='recorded')=>typeof value==='string'&&options.includes(value)?value:fallback;
const statusLabels:Record<string,string>={queued:'任务正在排队',running:'任务执行中',waiting_approval:'等待你的确认',needs_human_check:'执行结果需核对',done:'本次执行已结束',failed:'本次执行失败',cancelled:'任务已取消',interrupted:'恢复时记录执行中断'};
const proof=(task:TaskRecord,a:TimelineActionInput)=>isBoundExternalAction(task,a)&&isTrustedVerificationEvidence(a);
const completedReport=(value:unknown)=>known(value,['completed','incomplete','blocked'],'');

function resultOf(d:TaskTimelineInputs,artifactAvailable:boolean,live:boolean):TaskTimelineResult {
  const {task,actions,verifications,events}=d,r=task.receipt;
  const actualReceipt=r&&r.taskId===task.id&&(!r.scopeId||r.scopeId===task.scopeId)&&safeTime(r.finishedAt)?r:undefined;
  const reported=completedReport(actualReceipt?.reportedOutcome?.status) as TaskTimelineResult['reportedOutcome']|'';
  const unresolved=(!live&&task.effectStarted===true&&task.status==='cancelled'&&!actualReceipt&&actions.length===0)||actions.some(a=>a.status==='reserved'? !live : !proof(task,a))||d.evidenceTruncated||verifications.some(v=>v.scopeId!==task.scopeId||v.status==='pending'||!['adapter','verified_readonly','user_reconcile'].includes(v.evidenceSource))||events.some(e=>e.status==='needs_check'||(e.status==='verified'&&!!e.externalActionId&&!actions.some(a=>a.id===e.externalActionId&&a.status==='confirmed'&&proof(task,a))));
  const hasKnownExternal=actions.some(a=>a.status==='confirmed'&&proof(task,a));
  let status:TaskTimelineResult['status']='pending',verification:TimelineVerification='pending',summary='当前尚无最终执行回执。';
  if(task.status==='needs_human_check'||unresolved||d.mission?.status==='needs_review'){
    status='needs_review';verification='needs_review';
    summary='存在未核实的执行结果或外部动作，不能认定已完成业务目标。';
  }else if(task.status==='cancelled'){
    status='cancelled';verification='cancelled';
    summary='任务已取消。';
  }else if(task.status==='failed'||actualReceipt?.status==='failed'){
    status='failed';verification='failed';
    summary=hasKnownExternal?'本次执行失败；存在已确认的外部动作，不应盲目重试。':'本次执行失败，未认定业务目标完成。';
  }else if(task.status==='done'){
    if(!actualReceipt||actualReceipt.status!=='done'||reported==='incomplete'||reported==='blocked'||actions.some(a=>a.status!=='confirmed')||actualReceipt.platformIssues?.some(p=>p.status!=='done')){
      status='needs_review';verification='needs_review';
    summary='已有任务结束记录，但执行证据不完整或报告未完成。';
    }else{
      status='done';verification=hasKnownExternal?'trusted_external_receipts':'receipt_only';
      summary=hasKnownExternal?'本次执行已提交，已记录可信外部回执；整体业务目标仍须独立验收。':'本次执行已提交回执，业务结果未被独立验证。';
    }
  }
  return {status,verification,summary,externalActions:d.actionCount,artifactAvailable,...(reported?{reportedOutcome:reported}:{}),...(actualReceipt?{finishedAt:safeTime(actualReceipt.finishedAt)}:{})};
}

function originLabel(task:TaskRecord):string {
  if(['user_web','user_im','user_chat','user_workstream'].includes(task.originKind??''))return '由用户交办（未记录独立触发时刻）';
  if(task.originKind==='mission')return '由协调计划派发（未记录独立触发时刻）';
  if(task.originKind==='recovery')return '由原任务的恢复流程派发';
  if(task.originKind==='workstream_schedule')return '由目标调度器派发（未记录独立触发时刻）';
  if(task.originKind==='event_router')return '由事件路由器派发（原事件历史未关联）';
  if(task.originKind==='subtask')return '由已登记父任务派发';
  return '触发来源没有足够历史记录';
}

const actionLabel=(a:TimelineActionInput)=>a.actionType==='send'&&a.platform==='email'?'邮件外部操作':'外部业务操作';
const eventLabel=(source:string)=>({scheduled_task:'定时触发已记录',webhook:'Webhook 事件已收到',monitor:'监控事件已收到',email:'邮箱事件已收到',signal:'事件信号已收到'} as Record<string,string>)[source]??'已登记触发事件';
const approvalLabel=(tool:string)=>tool==='kith_send_email'?'邮件操作':tool==='kith_sandbox_exec'?'沙箱操作':tool==='task_budget'?'执行额度':'本次操作';

/** Project only allowlisted event/status fields. A diagnostic trace observation is never business evidence. */
export function buildTaskTimeline(d:TaskTimelineInputs,opt:{live:boolean;waitingReason?:TaskTimelineView['task']['waitingReason'];trace?:TaskTraceView;verifyArtifact?:(rel:string,owner:ArtifactOwner)=>boolean}):TaskTimelineView {
  const {task}=d,scopeId=task.scopeId??'main',entries:TaskTimelineEntry[]=[];
  const add=(kind:TaskTimelineEntry['kind'],source:TaskTimelineEntry['source'],key:string,status:string,label:string,time?:unknown,more?:Pick<TaskTimelineEntry,'worker'|'count'>)=>{
    entries.push({id:opaque(kind,source,key),kind,source,status,label,...(safeTime(time)?{at:safeTime(time)}:{}),...more});
  };
  if(!d.events.length)add('trigger','task',task.id,'recorded',originLabel(task));
  add('queued','task',task.id,'queued','任务已受理并进入队列',task.createdAt);
  for(const e of d.events){
    add('trigger','event',e.id,'recorded',eventLabel(e.source),e.discoveredAt);
    if(e.dispatchedAt)add('execution','event',e.id+':dispatch','dispatched','触发事件已关联本次任务',e.dispatchedAt);
    if(e.status==='verified'||e.status==='needs_check'||e.status==='failed'){
      const verifiedAction=d.actions.find(a=>a.id===e.externalActionId&&a.status==='confirmed'&&proof(task,a));
      const trusted=!!verifiedAction;
      add('verification','event',e.id+':settle',e.status==='verified'?(trusted?'confirmed':'recorded'):e.status,
        e.status==='verified'?(trusted?'事件关联可信外部回执':'事件台账记录已处理，不等同业务验收'):e.status==='needs_check'?'事件结果待人工核对':'事件记录未完成或已撤销',e.resolvedAt);
    }
  }
  for(const r of d.runs){
    const w=worker(r.assignment);
    add('assigned','worker_run',r.runId,'assigned','Worker 已领取本次执行',r.assignedAt,{worker:w});
    if(r.finishedAt||['done','failed','cancelled','interrupted','needs_human_check'].includes(r.status))add('execution','worker_run',r.runId+':end',r.status,statusLabels[r.status]??'本次执行已结束记录',r.finishedAt,{worker:w});
  }
  for(const a of d.approvals){
    add('approval','approval',a.id,'pending',approvalLabel(a.toolName)+'需要确认',a.createdAt);
    if(a.status!=='pending')add('approval','approval',a.id+':resolution',known(a.status,['approved','denied','expired']),a.status==='approved'?'本次操作已获确认':a.status==='denied'?'本次操作未获确认':'审批已失效',a.resolvedAt);
  }
  for(const a of d.actions){
    add('external_action','action',a.id,'reserved',actionLabel(a)+'已登记防重记录',a.createdAt);
    if(a.startedAt)add('external_action','action',a.id+':started','sending',actionLabel(a)+'已进入受控执行阶段',a.startedAt);
    if(a.status!=='reserved'){
      const trusted=proof(task,a),confirmed=a.status==='confirmed'&&trusted;
      add('verification','action',a.id+':result',confirmed?'confirmed':a.status==='failed_safe'&&trusted?'failed_safe':'needs_review',confirmed?actionLabel(a)+'取得可信回执':a.status==='failed_safe'&&trusted?'外部操作已核实为安全失败':'外部结果未取得可信核验',a.updatedAt);
    }
  }
  for(const v of d.verifications){
    const trusted=v.scopeId===scopeId&&['adapter','verified_readonly','user_reconcile'].includes(v.evidenceSource)&&v.status!=='pending';
    add('verification','verification',v.id,trusted?v.status:'needs_review',trusted?'已有独立结果核验记录':'结果仍待核对',trusted?v.verifiedAt??v.updatedAt:v.updatedAt);
  }
  const approvedIds=new Set(d.approvals.map(a=>a.id));
  for(const p of d.decisions)if(!p.approvalId||!approvedIds.has(p.approvalId)){
    if(p.decision==='deny'||p.decision==='ask')add('approval','permission',p.id,p.decision,p.decision==='deny'?'系统策略拒绝本次操作':'权限策略要求核对本次操作',p.time);
  }
  if(d.relatedTasks.some(r=>r.relation==='retry_of'))add('retry','task',task.id,'recorded','已关联原任务的恢复或重试',task.createdAt);
  addDiagnosticObservations(task,d.runs,opt.trace,opt.live,add);
  if(d.mission?.status==='done'||d.mission?.status==='needs_review')add('verification','mission',task.id,d.mission.status==='done'?'confirmed':'needs_review',d.mission.status==='done'?'协调计划已记录本步骤验收':'协调计划本步骤待核验',d.mission.finishedAt??d.mission.updatedAt);
  const missionId=task.originKind==='mission'?task.capabilityCeiling?.missionId:undefined;
  const available=!!task.receipt?.artifactPath&&Boolean(opt.verifyArtifact?.(task.receipt.artifactPath,{taskId:task.id,missionId,nodeKey:d.mission?.nodeKey}));
  const result=resultOf(d,available,opt.live);
  if(result.status!=='pending')add('result','task',task.id,result.verification,result.summary,result.finishedAt);
  if(['queued','running','waiting_approval','needs_human_check'].includes(task.status)){
    const label=task.status==='queued'&&opt.waitingReason==='worker_capacity'?'正在等待 Worker 容量':task.status==='queued'&&opt.waitingReason==='worker_unconfigured'?'没有匹配的 Worker，等待配置':task.status==='running'&&!opt.live?'历史标记为执行中，当前没有运行实例':statusLabels[task.status];
    add('status','task',task.id+':state',task.status,label);
  }
  entries.sort((a,b)=>a.at&&b.at?a.at.localeCompare(b.at):a.at?(b.kind==='trigger'?1:-1):b.at?(a.kind==='trigger'?-1:1):0);
  // Undated current state must remain last, separate from historical time order.
  const state=entries.findIndex(e=>e.kind==='status');if(state>=0)entries.push(entries.splice(state,1)[0]);
  const truncated=d.truncated||entries.length>180;
  const latest=task.status==='queued'?undefined:task.workerAssignment;
  return {task:{id:task.id,title:short(task.title),scopeId,...(missionId?{goalId:missionId}:scopeId.startsWith('ws:')?{goalId:scopeId}:{}),kind:/^[a-z0-9_-]{1,64}$/i.test(task.kind)?task.kind:'task',status:task.status,createdAt:task.createdAt,updatedAt:task.updatedAt,live:opt.live,...(latest?{worker:worker(latest)}:{}),result,...(task.status==='queued'&&opt.waitingReason?{waitingReason:opt.waitingReason}:{})},
    entries:truncated&&entries.length>180?[...entries.slice(0,20),...entries.slice(-160)]:entries,relatedTasks:d.relatedTasks.map(r=>({...r,title:short(r.title)})),truncated};
}

type Add=(kind:TaskTimelineEntry['kind'],source:TaskTimelineEntry['source'],key:string,status:string,label:string,time?:unknown)=>void;
function addDiagnosticObservations(task:TaskRecord,runs:TaskTimelineInputs['runs'],trace:TaskTraceView|undefined,live:boolean,add:Add):void {
  if(!trace||trace.taskId!==task.id)return;
  const last=[...runs].sort((a,b)=>b.assignedAt.localeCompare(a.assignedAt))[0];
  const begin=safeTime(last?.assignedAt??task.createdAt),end=safeTime(last?.finishedAt??task.receipt?.finishedAt??task.updatedAt);
  const within=(raw:unknown)=>{const at=safeTime(raw);return at&&(!begin||at>=begin)&&(!end||at<=end)?at:undefined;};
  const stage=trace.checkpoint?.stage;
  const checkpointAt=within(trace.checkpoint?.updatedAt);
  // The latest checkpoint has a real timestamp only if the host stored one.
  if(live&&checkpointAt&&stage&&['tool','platform','sandbox_exec'].includes(stage))add('execution','checkpoint',task.id,'observed',stage==='tool'?'最近记录到工具执行':stage==='platform'?'最近记录到平台执行状态':'最近记录到沙箱执行',checkpointAt);
  if(live)return; // Stored trace may correspond to a previous, interrupted attempt.
  const start=trace.traceEvents.find(e=>e.step==='start'&&within(e.at));
  if(!start)return; // No durable time bound, do not invent a historical sequence.
  add('started','trace',task.id,'recorded','执行启动记录',start.at);
  for(const [i,e] of trace.traceEvents.entries()){
    const at=within(e.at);if(!at||!(e.step==='tool'||e.step==='platform'))continue;
    const status=known(e.status,['pending','running','in_progress','completed','done','failed','error','blocked','cancelled'],'observed');
    add('execution','trace',task.id+':'+i,status,e.step==='tool'?'工具调用状态记录':'平台步骤状态记录',at);
  }
}
