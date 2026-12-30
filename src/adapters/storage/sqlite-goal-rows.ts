import type {GoalAttempt,GoalDefinition,GoalOccurrence,GoalRecord,GoalRunSnapshot,GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
import type {DatabaseSync} from 'node:sqlite';
export type Row=Record<string,unknown>;
export const nullable=(v:unknown)=>v==null?null:String(v);
export const define=(v:unknown):GoalDefinition=>JSON.parse(String(v));
export const goalRow=(r:Row):GoalRecord=>({definition:define(r.definition_json),revision:Number(r.revision),state:r.state as GoalRecord['state']});
export const runRow=(r:Row):GoalRunSnapshot=>({id:String(r.id),goalId:String(r.goal_id),goalRevision:Number(r.goal_revision),triggerKey:String(r.trigger_key),definition:define(r.definition_json),
 state:r.state as GoalRunSnapshot['state'],mode:r.mode as GoalRunSnapshot['mode'],controlRevision:Number(r.control_revision),acceptedEvidence:nullable(r.accepted_evidence)});
export const taskRow=(r:Row):GoalTaskSnapshot=>({
  ...JSON.parse(String(r.spec_json)),
  id:String(r.id),
  runId:String(r.run_id),
  state:r.state,
  blocker:r.blocker,
  acceptedEvidence:nullable(r.accepted_evidence),
  attemptCount:Number(r.attempt_count),
  failedAttempts:Number(r.failed_attempts),
  recoveryCount:r.recovery_count==null?0:Number(r.recovery_count),
  recoveryMode:nullable(r.recovery_mode) as GoalTaskSnapshot['recoveryMode'],
  repairFeedback:nullable(r.repair_feedback),
  repairCapabilities:r.repair_capabilities_json==null?null:JSON.parse(String(r.repair_capabilities_json)),
  repairIssues:r.repair_issues_json==null?null:JSON.parse(String(r.repair_issues_json)),
  progressFingerprint:nullable(r.progress_fingerprint),
  lastRecoveryKey:nullable(r.last_recovery_key),
});
export const attemptRow=(r:Row):GoalAttempt=>({id:String(r.id),taskId:String(r.task_id),workerId:String(r.worker_id),workerRevision:String(r.worker_revision),number:Number(r.number),leaseToken:String(r.lease_token),leaseUntil:Number(r.lease_until),
 state:r.state as GoalAttempt['state'],stopEvidence:nullable(r.stop_evidence),observation:nullable(r.observation),effectResolution:r.effect_resolution as GoalAttempt['effectResolution'],plannedStop:r.planned_stop===1,checkpointId:nullable(r.checkpoint_id)});
export const occurrenceRow=(r:Row):GoalOccurrence=>({goalId:String(r.goal_id),goalRevision:Number(r.goal_revision),key:String(r.trigger_key),triggerId:String(r.trigger_id),at:Number(r.at),state:r.state as GoalOccurrence['state'],reason:nullable(r.reason)});
export const getGoal=(db:DatabaseSync,id:string)=>{const row=db.prepare('SELECT * FROM goals WHERE id=?').get(id);return row?goalRow(row):null;};
export const getRun=(db:DatabaseSync,id:string)=>{const row=db.prepare('SELECT * FROM goal_runs WHERE id=?').get(id);return row?runRow(row):null;};
export const getTask=(db:DatabaseSync,id:string)=>{const row=db.prepare('SELECT * FROM goal_tasks WHERE id=?').get(id);return row?taskRow(row):null;};
export const getAttempt=(db:DatabaseSync,id:string)=>{const row=db.prepare('SELECT * FROM goal_attempts WHERE id=?').get(id);return row?attemptRow(row):null;};
export const listTasks=(db:DatabaseSync,id:string)=>db.prepare('SELECT * FROM goal_tasks WHERE run_id=? ORDER BY rowid').all(id).map(taskRow);
export const listAttempts=(db:DatabaseSync,id:string)=>db.prepare('SELECT * FROM goal_attempts WHERE task_id=? ORDER BY number').all(id).map(attemptRow);
export function safeTime(now:number){if(!Number.isSafeInteger(now)||now<0)throw Error('Invalid runtime timestamp');}
