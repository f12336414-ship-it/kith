import type {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import type {GoalAttempt,GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
import {readArtifactOutput} from '../../contracts/goal-model-output.js';
import {getAttempt,getRun,getTask,safeTime} from './sqlite-goal-rows.js';
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
/** Caller must be in the same IMMEDIATE transaction as the validated Attempt observation. Never commit one key at a time. */
export function stageGoalResult(db:DatabaseSync,a:GoalAttempt,t:GoalTaskSnapshot,text:string){
  if(!t.outputs?.length)return true;
  const values=readArtifactOutput(text,t.outputs).artifacts;
  if(db.prepare('SELECT 1 FROM goal_artifacts WHERE attempt_id=?').get(a.id))return false; // pre-upgrade incomplete staging
  const insert=db.prepare("INSERT INTO goal_artifacts VALUES(?,?,?,?,?,?,'staged')");
  for(const k of t.outputs)if(insert.run(randomUUID(),t.id,a.id,k,values[k],digest(values[k])).changes!==1)throw Error('Worker output transaction incomplete');
  return true;
}
/** An old staged row is not a commit receipt. Reconcile the *whole* bundle against the persisted observation (also works for pre-upgrade valid raw JSON). */
export function committedGoalArtifacts(db:DatabaseSync,a:GoalAttempt,t:GoalTaskSnapshot,want?:'staged'|'accepted'){
  if(!t.outputs?.length)return [];
  if(!a.observation||a.taskId!==t.id||a.number!==t.attemptCount||!['ended','interrupted'].includes(a.state))return null;
  let values:Record<string,string>;
  try{values=readArtifactOutput(a.observation,t.outputs).artifacts;}catch{return null;}
  const rows=db.prepare('SELECT id,task_id,artifact_key,content,digest,state FROM goal_artifacts WHERE attempt_id=?').all(a.id);
  const states=new Set(rows.map(r=>r.state));
  if(rows.length!==t.outputs.length||states.size!==1||rows.some(r=>r.task_id!==t.id||(want?r.state!==want:r.state!=='staged'&&r.state!=='accepted')||
    !Object.hasOwn(values,String(r.artifact_key))||values[String(r.artifact_key)]!==r.content||digest(String(r.content))!==r.digest))return null;
  return rows;
}
export function hasAcceptedGoalBundles(db:DatabaseSync,tasks:readonly GoalTaskSnapshot[]){
  const current=db.prepare('SELECT id FROM goal_attempts WHERE task_id=? AND number=? AND stop_evidence IS NOT NULL');
  return tasks.every(t=>{
    if(!t.outputs?.length)return true;
    const row=current.get(t.id,t.attemptCount),a=row?getAttempt(db,String(row.id)):null;
    return !!a&&!!committedGoalArtifacts(db,a,t,'accepted');
  });
}
/** Exposes stopped prior attempts' staged drafts for repair input without loosening acceptance checks. */
export function priorStagedArtifacts(
  db:DatabaseSync,
  taskId:string,
  beforeAttempt:number,
):readonly {attemptId:string;attemptNumber:number;artifactKey:string;content:string;digest:string}[]{
  if(!Number.isSafeInteger(beforeAttempt)||beforeAttempt<=1)return [];
  const rows=db.prepare(`SELECT g.attempt_id,a.number AS attempt_number,g.artifact_key,g.content,g.digest
    FROM goal_artifacts g
    JOIN goal_attempts a ON a.id=g.attempt_id
    WHERE g.task_id=? AND a.task_id=? AND a.number<? AND a.stop_evidence IS NOT NULL AND g.state='staged'
    ORDER BY a.number DESC,g.rowid DESC
    LIMIT 64`).all(taskId,taskId,beforeAttempt);
  const seen=new Set<string>();
  const out:{attemptId:string;attemptNumber:number;artifactKey:string;content:string;digest:string}[]=[];
  for(const r of rows){
    const artifactKey=String(r.artifact_key);
    if(seen.has(artifactKey))continue;
    seen.add(artifactKey);
    const content=String(r.content),storedDigest=String(r.digest);
    if(digest(content)!==storedDigest)continue;
    out.push({attemptId:String(r.attempt_id),attemptNumber:Number(r.attempt_number),artifactKey,content,digest:storedDigest});
    if(out.length>=16)break;
  }
  return out;
}
export class SqliteGoalArtifacts{
  constructor(private readonly db:DatabaseSync){}
  input(id:string,lease:string,taskKey:string,artifactKey:string,now:number){
    safeTime(now);
    const a=getAttempt(this.db,id),t=a?getTask(this.db,a.taskId):null,r=t?getRun(this.db,t.runId):null;
    if(!a||!t||!r||a.state!=='running'||a.leaseToken!==lease||a.leaseUntil<=now||t.state!=='running'||a.number!==t.attemptCount||r.mode!=='running'||
      !t.inputs?.some(i=>i.taskKey===taskKey&&i.artifactKey===artifactKey))return null;
    const src=this.db.prepare("SELECT v.id AS attempt_id,t.id AS task_id FROM goal_tasks t JOIN goal_attempts v ON v.task_id=t.id AND v.number=t.attempt_count WHERE t.run_id=? AND t.task_key=? AND t.state='succeeded' AND v.stop_evidence IS NOT NULL").get(t.runId,taskKey);
    const parent=src?getTask(this.db,String(src.task_id)):null,attempt=src?getAttempt(this.db,String(src.attempt_id)):null;
    const row=parent&&attempt?committedGoalArtifacts(this.db,attempt,parent,'accepted')?.find(r=>r.artifact_key===artifactKey):null;
    return row?{id:String(row.id),content:String(row.content),digest:String(row.digest)}:null;
  }
}
