import { createHash, randomUUID } from 'node:crypto';
import type { EventInboxRepo, ProactiveRepo, TaskRepo, WorkstreamScheduleRepo } from '../../contracts/ports.js';
import type { TaskRecord } from '../../contracts/types.js';
import type { WorkstreamMetaRow } from '../../contracts/ports.js';
import { redactJson } from '../../kernel/dlp.js';
import type { EventRouter } from './event-router.js';

export interface WebhookOccurrenceResult {
  accepted:boolean;deduplicated?:boolean;queued?:boolean;reason?:string;task?:TaskRecord;
}
interface WebhookDeps {
  events:EventInboxRepo;proactiveRepo:ProactiveRepo;
  schedule?: Pick<WorkstreamScheduleRepo,'getCircuit'>;
  taskRepo?: Pick<TaskRepo,'listActive'> & {getById?:TaskRepo['getById']};
  router:Pick<EventRouter,'flushWorkstream'>;
}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');

/** Machine payload is evidence, never an owner plan or a scheduled occurrence. */
export function persistWebhookOccurrence(deps:WebhookDeps,ws:WorkstreamMetaRow, input:{eventId?:string;summary:string;payload?:unknown}):WebhookOccurrenceResult {
  if(ws.status==='done'||ws.status==='archived') return {accepted:false,reason:'closed'};
  const evId=input.eventId?.trim();
  const legacyKey=evId?'wsev:'+ws.slug+':'+hash(evId):undefined;
  if(legacyKey && deps.proactiveRepo.getSignalCursor(legacyKey)) return {accepted:false,deduplicated:true,reason:'duplicate_event'};
  const summary=input.summary.trim()||'收到外部事件';
  const inserted=deps.events.ingest({source:'webhook',sourceAccount:ws.slug,eventType:'webhook.trigger',
    rawEventId:legacyKey??'webhook:'+randomUUID(),targetSlug:ws.slug,requiredOutcome:'trigger_execution',title:'收到外部事件',summary,
    payload:JSON.parse(redactJson(input.payload??{}))});
  if(inserted.deduplicated) return {accepted:false,deduplicated:true,reason:'duplicate_event'};
  // Event is already durable, even if immediate dispatch fails/is paused.
  try { deps.router.flushWorkstream(ws.slug); } catch {}
  const row=deps.events.listPendingBySlug(ws.slug).find(e=>e.id===inserted.record.id);
  const task=row?.taskId ? deps.taskRepo?.getById?.(row.taskId) : undefined;
  const hasCircuit = Boolean(deps.schedule?.getCircuit(ws.slug));
  return task ? {accepted:true,task} : {accepted:true,queued:true,
    reason:ws.status!=='active'?'paused':ws.autonomy==='manual'?'manual_mode':ws.waitFor==='user'||hasCircuit?'waiting_user':'already_running'};
}
