import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { TaskRepo } from '../../contracts/ports.js';
import type { TaskRecord, TaskStatus } from '../../contracts/types.js';
import type { WorkerAssignment } from '../../contracts/worker-types.js';
import type { TaskTimelineInputs, TimelineActionInput, TimelineApprovalInput, TimelineEventInput, TimelineRelatedTask, TimelineRunInput, TimelineVerificationInput } from '../../contracts/task-timeline.js';
import type { SqlitePermissionJournal } from './sqlite-permission-journal.js';

const LIMIT=100;
const text=(r:Record<string,unknown>,k:string)=>typeof r[k]==='string'?r[k] as string:undefined;
const rowText=(r:Record<string,unknown>,k:string)=>text(r,k)??'';

/** Read only task-bound rows and only columns required for the timeline. Raw
 * approval JSON, message bodies, action URLs/notes, recipients and credentials are never selected. */
export class SqliteTaskTimelineStore {
  constructor(private readonly db:DatabaseSync,private readonly tasks:Pick<TaskRepo,'getById'>,private readonly journal:SqlitePermissionJournal){}

  read(taskId:string):TaskTimelineInputs|null {
    const task=this.tasks.getById(taskId);
    if(!task)return null;
    const scope=task.scopeId??'main';
    let truncated=false, evidenceTruncated=false;
    const rows=(sql:string,args:SQLInputValue[],evidence=false)=>{
      const all=this.db.prepare(sql+' LIMIT ?').all(...args,LIMIT+1) as Record<string,unknown>[];
      if(all.length>LIMIT){truncated=true;if(evidence)evidenceTruncated=true;}
      return all.slice(0,LIMIT);
    };
    const runs=rows('SELECT id,worker_id,task_id,scope_id,status,assigned_at,finished_at,assignment_json FROM worker_runs WHERE task_id=? AND scope_id=? AND worker_id IS NOT NULL AND assignment_json IS NOT NULL ORDER BY assigned_at DESC,rowid DESC',[taskId,scope])
      .flatMap((r):TimelineRunInput[]=>{
        if(typeof r.worker_id!=='string'||!r.worker_id||typeof r.assignment_json!=='string'||!r.assignment_json)return [];
        try{const a=JSON.parse(r.assignment_json) as WorkerAssignment;
          if(a.workerId!==r.worker_id||typeof a.workerName!=='string'||!a.workerName||!Number.isInteger(a.workerRevision))return [];
          return [{runId:rowText(r,'id'),taskId,scopeId:scope,status:rowText(r,'status') as TimelineRunInput['status'],assignedAt:rowText(r,'assigned_at'),finishedAt:text(r,'finished_at'),assignment:a}];
        }catch{return [];}
      });
    const approvals=rows('SELECT id,task_id,tool_name,status,created_at,resolved_at FROM approvals WHERE task_id=? ORDER BY created_at DESC,rowid DESC',[taskId])
      .map((r):TimelineApprovalInput=>({id:rowText(r,'id'),taskId,toolName:rowText(r,'tool_name'),status:rowText(r,'status') as TimelineApprovalInput['status'],createdAt:rowText(r,'created_at'),resolvedAt:text(r,'resolved_at')}));
    const events=rows('SELECT id,task_id,target_slug,source,status,discovered_at,dispatched_at,resolved_at,required_outcome,external_action_id FROM event_inbox WHERE task_id=? AND target_slug=? ORDER BY discovered_at DESC,rowid DESC',[taskId,scope.startsWith('ws:')?scope.slice(3):''],true)
      .map((r):TimelineEventInput=>({id:rowText(r,'id'),taskId,targetSlug:text(r,'target_slug'),source:rowText(r,'source'),status:rowText(r,'status') as TimelineEventInput['status'],discoveredAt:rowText(r,'discovered_at'),dispatchedAt:text(r,'dispatched_at'),resolvedAt:text(r,'resolved_at'),requiredOutcome:text(r,'required_outcome') as TimelineEventInput['requiredOutcome'],externalActionId:text(r,'external_action_id')}));
    const actionCount=Number(this.db.prepare('SELECT count(*) AS n FROM external_actions WHERE task_id=? AND scope_id=?').get(taskId,scope)?.n??0);
    if(this.db.prepare('SELECT 1 FROM external_actions WHERE task_id=? AND scope_id<>? LIMIT 1').get(taskId,scope)||this.db.prepare('SELECT 1 FROM task_verifications WHERE task_id=? AND scope_id<>? LIMIT 1').get(taskId,scope))evidenceTruncated=true;
    const actions=rows(`SELECT a.id,a.task_id,a.scope_id,a.platform,a.account,a.action_type,a.content_hash,a.status,a.evidence_source,a.created_at,a.updated_at,r.started_at
      FROM external_actions a LEFT JOIN mail_reservations r ON r.action_id=a.id WHERE a.task_id=? AND a.scope_id=? ORDER BY a.created_at DESC,a.rowid DESC`,[taskId,scope],true)
      .map((r):TimelineActionInput=>({id:rowText(r,'id'),taskId,scopeId:rowText(r,'scope_id'),platform:rowText(r,'platform'),account:rowText(r,'account'),actionType:rowText(r,'action_type'),contentHash:rowText(r,'content_hash'),status:rowText(r,'status') as TimelineActionInput['status'],evidenceSource:text(r,'evidence_source'),createdAt:rowText(r,'created_at'),updatedAt:rowText(r,'updated_at'),startedAt:text(r,'started_at')}));
    const verifications=rows('SELECT rowid AS row_id,task_id,scope_id,status,evidence_source,verified_at,updated_at FROM task_verifications WHERE task_id=? AND scope_id=? ORDER BY updated_at DESC,rowid DESC',[taskId,scope],true)
      .map((r):TimelineVerificationInput=>({id:String(r.row_id),taskId,scopeId:rowText(r,'scope_id'),status:rowText(r,'status') as TimelineVerificationInput['status'],evidenceSource:rowText(r,'evidence_source') as TimelineVerificationInput['evidenceSource'],verifiedAt:text(r,'verified_at'),updatedAt:rowText(r,'updated_at')}));
    const decisions=this.journal.timelineForTask(taskId,LIMIT+1);
    if(decisions.length>LIMIT)truncated=true;
    const missionId=task.capabilityCeiling?.missionId,nodeId=task.capabilityCeiling?.missionNodeId;
    const node=task.originKind==='mission'&&missionId&&nodeId?this.db.prepare('SELECT status,finished_at,updated_at,node_key FROM mission_nodes WHERE id=? AND mission_id=? AND task_id=?').get(nodeId,missionId,taskId):undefined;
    const related=this.related(task);
    return {task,runs,approvals,events,actions,verifications,decisions:decisions.slice(0,LIMIT),actionCount,evidenceTruncated,
      ...(node?{mission:{status:rowText(node,'status'),finishedAt:text(node,'finished_at'),updatedAt:text(node,'updated_at'),nodeKey:text(node,'node_key')}}:{}),relatedTasks:related.slice(0,20),truncated:truncated||related.length>20};
  }

  private related(task:TaskRecord):TimelineRelatedTask[] {
    const found=new Map<string,TimelineRelatedTask>();
    const add=(r:Record<string,unknown>|undefined,relation:TimelineRelatedTask['relation'])=>{
      if(!r||r.id===task.id||found.has(String(r.id)))return;
      found.set(String(r.id),{id:String(r.id),title:rowText(r,'title'),status:rowText(r,'status') as TaskStatus,relation});
    };
    const byId=(id:string)=>this.db.prepare('SELECT id,title,status,scope_id FROM tasks WHERE id=?').get(id);
    if(task.parentTaskId)add(byId(task.parentTaskId),'parent');
    for(const r of this.db.prepare('SELECT id,title,status FROM tasks WHERE parent_task_id=? ORDER BY created_at DESC LIMIT 21').all(task.id))add(r,'child');
    if(task.kind==='workstream-step'&&['workstream_schedule','user_workstream','event_router','recovery'].includes(task.originKind??'')){
      try {const p=JSON.parse(task.payloadJson);
        for(const id of [p.parentTaskId,p.supersedesTaskId])if(typeof id==='string'){const r=byId(id);if(r?.scope_id===task.scopeId)add(r,'retry_of');}
      }catch{}
      for(const r of this.db.prepare(`SELECT id,title,status FROM tasks WHERE scope_id=? AND kind='workstream-step' AND json_valid(payload_json)
        AND origin_kind IN ('workstream_schedule','user_workstream','event_router','recovery')
        AND (json_extract(payload_json,'$.parentTaskId')=? OR json_extract(payload_json,'$.supersedesTaskId')=?) ORDER BY created_at DESC LIMIT 21`).all(task.scopeId??'main',task.id,task.id))add(r,'related_attempt');
    }
    const cap=task.capabilityCeiling;
    if(task.originKind==='mission'&&cap?.missionId&&cap.missionNodeId){
      for(const r of this.db.prepare(`SELECT id,title,status FROM tasks WHERE scope_id=? AND origin_kind='mission' AND id<>? AND json_valid(capability_json)
        AND json_extract(capability_json,'$.missionId')=? AND json_extract(capability_json,'$.missionNodeId')=? ORDER BY created_at DESC LIMIT 21`).all(task.scopeId??'main',task.id,cap.missionId,cap.missionNodeId))add(r,'related_attempt');
    }
    return [...found.values()];
  }
}
