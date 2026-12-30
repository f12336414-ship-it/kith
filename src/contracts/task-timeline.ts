import type { TaskRecord, TaskStatus } from './types.js';
import type { ExternalActionRecord, TaskVerificationRecord } from './external-action-types.js';
import type { EventInboxRecord } from './monitoring-types.js';
import type { ApprovalRecord } from './runtime-types.js';
import type { WorkerAssignment, WorkerRun } from './worker-types.js';

export type TimelineKind='trigger'|'queued'|'assigned'|'started'|'approval'|'execution'|'external_action'|'verification'|'retry'|'result'|'status';
export type TimelineSource='task'|'worker_run'|'event'|'approval'|'action'|'verification'|'permission'|'trace'|'checkpoint'|'mission';
export interface TimelineWorker {id:string;name:string;revision:number;role?:string}
export interface TaskTimelineEntry {id:string;kind:TimelineKind;status:string;label:string;at?:string;worker?:TimelineWorker;count?:number;source:TimelineSource}
export type TimelineVerification='pending'|'receipt_only'|'trusted_external_receipts'|'needs_review'|'failed'|'cancelled';
export interface TaskTimelineResult {
  status:'done'|'failed'|'cancelled'|'needs_review'|'pending';
  reportedOutcome?:'completed'|'incomplete'|'blocked';
  verification:TimelineVerification;
  summary:string;
  finishedAt?:string;
  externalActions:number;
  artifactAvailable:boolean;
}
export interface TimelineRelatedTask {id:string;title:string;status:TaskStatus;relation:'parent'|'retry_of'|'child'|'related_attempt'}
export interface TaskTimelineView {
  task:{id:string;title:string;scopeId:string;goalId?:string;kind:string;status:TaskStatus;createdAt:string;updatedAt:string;live:boolean;
    worker?:TimelineWorker;result:TaskTimelineResult;waitingReason?:'worker_unconfigured'|'worker_capacity'};
  entries:TaskTimelineEntry[];
  relatedTasks:TimelineRelatedTask[];
  truncated:boolean;
}

// Internal inputs from existing durable tables, not an additional activity ledger.
export type TimelineRunInput=Pick<WorkerRun,'runId'|'taskId'|'scopeId'|'status'|'assignedAt'|'finishedAt'> & {assignment:WorkerAssignment};
export type TimelineApprovalInput=Pick<ApprovalRecord,'id'|'taskId'|'toolName'|'createdAt'|'resolvedAt'|'status'>;
export type TimelineEventInput=Pick<EventInboxRecord,'id'|'taskId'|'targetSlug'|'source'|'status'|'discoveredAt'|'dispatchedAt'|'resolvedAt'|'requiredOutcome'|'externalActionId'>;
export type TimelineActionInput=Pick<ExternalActionRecord,'id'|'taskId'|'scopeId'|'platform'|'account'|'actionType'|'contentHash'|'status'|'evidenceSource'|'createdAt'|'updatedAt'> & {startedAt?:string};
export type TimelineVerificationInput=Pick<TaskVerificationRecord,'taskId'|'scopeId'|'status'|'evidenceSource'|'verifiedAt'|'updatedAt'> & {id:string};
export interface TimelineDecisionInput {id:string;time:string;decision:string;rule:string;approvalId?:string}
export interface TaskTimelineInputs {
  task:TaskRecord;
  runs:TimelineRunInput[];
  approvals:TimelineApprovalInput[];
  events:TimelineEventInput[];
  actions:TimelineActionInput[];
  verifications:TimelineVerificationInput[];
  decisions:TimelineDecisionInput[];
  mission?:{status:string;finishedAt?:string;updatedAt?:string;nodeKey?:string};
  relatedTasks:TimelineRelatedTask[];
  actionCount:number;
  evidenceTruncated:boolean;
  truncated:boolean;
}
