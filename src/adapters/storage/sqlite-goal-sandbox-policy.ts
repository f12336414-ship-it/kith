import {isNativeExecutionKind} from '../../contracts/goal-native-provider.js';
import type {DatabaseSync} from 'node:sqlite';
import type {GoalSandboxRequirement} from '../../contracts/goal-sandbox-backend.js';

export type GoalSandboxLane='chat'|'task';
type Minimum=GoalSandboxRequirement|'conflict';
type Source='legacy_history'|'initial'|'escalated'|'owner';
export interface GoalSandboxLanePolicy{lane:GoalSandboxLane;requirement:Minimum;revision:number;ownerRevision:number;source:Source;updatedAt:number}
/** Only a trusted, explicit owner policy command may produce this revision. Ordinary model/settings changes must not supply one. */
export interface GoalSandboxOwnerPolicyRevision{expectedRevision:number;ownerRevision:number;requirement:GoalSandboxRequirement}
const lanes:readonly GoalSandboxLane[]=['chat','task'];
const isRequirement=(x:unknown):x is GoalSandboxRequirement=>x==='controlled_api'||x==='local_isolated'||x==='isolated_environment';
function has(db:DatabaseSync,table:string){return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
function asPolicy(r:Record<string,unknown>):GoalSandboxLanePolicy{
  return {lane:r.lane as GoalSandboxLane,requirement:r.requirement as Minimum,revision:Number(r.revision),ownerRevision:Number(r.owner_revision),source:r.source as Source,updatedAt:Number(r.updated_at)};
}
function minimum(requirements:Set<Minimum>):Minimum|null{
  if(requirements.has('conflict')||requirements.has('local_isolated')&&requirements.has('isolated_environment'))return 'conflict';
  return requirements.has('local_isolated')?'local_isolated':requirements.has('isolated_environment')?'isolated_environment':null;
}
function readRequirement(value:unknown,worker:boolean):Minimum|null{
  try{
    const r=JSON.parse(String(value)) as Record<string,unknown>;
    if(!r||typeof r!=='object'||Array.isArray(r))return 'conflict';
    if(worker&&r.executionKind==='native-acp'){
      const profile=r.sandboxProfile as {backendId?:unknown;profileId?:unknown}|undefined;
      if(!profile||typeof profile.backendId!=='string'||!/^[a-z][a-z0-9_.-]{0,63}$/.test(profile.backendId)||typeof profile.profileId!=='string'||!/^[a-f0-9]{64}$/.test(profile.profileId)||
        !isRequirement(r.sandboxRequirement)||r.sandboxRequirement==='controlled_api')return 'conflict';
    }
    if(r.sandboxRequirement!==undefined){
      if(!isRequirement(r.sandboxRequirement))return 'conflict';
      if(worker&&r.sandboxRequirement==='controlled_api'&&(r.executionImageId||r.sandboxProfile||r.executionKind==='acp-api'||isNativeExecutionKind(r.executionKind)))return 'conflict';
      return r.sandboxRequirement;
    }
    // Older Goal Workers did not store a requirement but did pin the Docker execution kind/image.
    if(worker&&(r.executionKind==='acp-api'||isNativeExecutionKind(r.executionKind)||typeof r.executionImageId==='string'&&!!r.executionImageId))
      return r.sandboxProfile&&typeof r.sandboxProfile==='object'&&(r.sandboxProfile as {backendId?:string}).backendId!=='docker'?'conflict':'isolated_environment';
    return worker&&r.sandboxProfile?'conflict':null;
  }catch{return 'conflict';}
}
function collect(db:DatabaseSync,sql:string,out:Set<Minimum>,worker=false){
  for(const r of db.prepare(sql).iterate()){
    const required=readRequirement(r.policy_json,worker);
    if(required&&required!=='controlled_api')out.add(required);
  }
}
/** Existing active Runs keep their stronger historical placement even after a new owner lane default is approved. */
function activeMinimum(db:DatabaseSync,lane:GoalSandboxLane):Minimum|null{
  const required=new Set<Minimum>();
  if(lane==='task'){
    if(has(db,'goal_runs'))collect(db,"SELECT definition_json policy_json FROM goal_runs WHERE state IN ('active','verifying')",required);
    if(has(db,'goal_runs')&&has(db,'goal_tasks'))collect(db,"SELECT t.spec_json policy_json FROM goal_tasks t JOIN goal_runs r ON r.id=t.run_id WHERE r.state IN ('active','verifying')",required);
    if(['goal_attempts','goal_worker_versions','goal_tasks','goal_runs'].every(table=>has(db,table)))collect(db,`SELECT DISTINCT w.profile_json policy_json FROM goal_attempts a JOIN goal_worker_versions w ON w.worker_id=a.worker_id AND w.revision=a.worker_revision
      JOIN goal_tasks t ON t.id=a.task_id JOIN goal_runs r ON r.id=t.run_id WHERE r.state IN ('active','verifying')`,required,true);
  }else if(has(db,'goal_aux_model_slots')){
    if(has(db,'goal_aux_acp_resources')&&db.prepare("SELECT 1 FROM goal_aux_acp_resources r JOIN goal_aux_model_slots s ON s.id=r.slot_id WHERE s.kind='main' LIMIT 1").get())required.add('isolated_environment');
    if(has(db,'goal_sandbox_owner_routes'))for(const r of db.prepare("SELECT DISTINCT r.backend_id FROM goal_sandbox_owner_routes r JOIN goal_aux_model_slots s ON s.id=r.owner_id WHERE r.owner_scope='auxiliary' AND r.state='active' AND s.kind='main'").iterate()){
      required.add(r.backend_id==='docker'?'isolated_environment':'conflict');
    }
  }
  return minimum(required);
}
function historicalMinimum(db:DatabaseSync,lane:GoalSandboxLane):Minimum|null{
  const found=new Set<Minimum>(),active=activeMinimum(db,lane);
  if(active)found.add(active);
  if(lane==='task'){
    if(has(db,'goal_worker_versions'))collect(db,'SELECT profile_json policy_json FROM goal_worker_versions',found,true);
    if(has(db,'goal_workers'))collect(db,'SELECT profile_json policy_json FROM goal_workers',found,true);
  }
  return minimum(found);
}
/** Durable, conservative lane policy. Missing environment configuration is not an owner decision to weaken isolation. */
export class SqliteGoalSandboxPolicy{
  constructor(private readonly db:DatabaseSync,private readonly now=Date.now){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_sandbox_lane_policy(lane TEXT PRIMARY KEY CHECK(lane IN('chat','task')),requirement TEXT NOT NULL CHECK(requirement IN('controlled_api','local_isolated','isolated_environment','conflict')),
      revision INTEGER NOT NULL CHECK(revision>0),owner_revision INTEGER NOT NULL CHECK(owner_revision>=0),source TEXT NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS goal_sandbox_lane_policy_history(lane TEXT NOT NULL,requirement TEXT NOT NULL,revision INTEGER NOT NULL,owner_revision INTEGER NOT NULL,source TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(lane,revision));`);
    this.tx(()=>{
      for(const lane of lanes){
        if(this.get(lane))continue;
        const historical=historicalMinimum(db,lane);
        if(historical)this.write(lane,historical,1,0,'legacy_history');
      }
    });
  }
  private tx<T>(work:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=work();this.db.exec('COMMIT');
      return result;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  get(lane:GoalSandboxLane){
    const row=this.db.prepare('SELECT * FROM goal_sandbox_lane_policy WHERE lane=?').get(lane);
    return row?asPolicy(row):null;
  }
  private write(lane:GoalSandboxLane,requirement:Minimum,revision:number,ownerRevision:number,source:Source){
    const now=this.now();
    if(!Number.isSafeInteger(now)||now<0)throw Error('Invalid sandbox policy clock');
    this.db.prepare('INSERT INTO goal_sandbox_lane_policy_history VALUES(?,?,?,?,?,?)').run(lane,requirement,revision,ownerRevision,source,now);
    this.db.prepare(`INSERT INTO goal_sandbox_lane_policy VALUES(?,?,?,?,?,?) ON CONFLICT(lane) DO UPDATE SET
      requirement=excluded.requirement,revision=excluded.revision,owner_revision=excluded.owner_revision,source=excluded.source,updated_at=excluded.updated_at`).run(lane,requirement,revision,ownerRevision,source,now);
    return true;
  }
  accept(lane:GoalSandboxLane,requirement:GoalSandboxRequirement,explicit?:GoalSandboxOwnerPolicyRevision){
    if(!lanes.includes(lane)||!isRequirement(requirement))return false;
    const active=activeMinimum(this.db,lane);
    if(active&&active!==requirement)return false;
    const current=this.get(lane);
    // Scheduler health checks should not take write locks to reaffirm an unchanged policy.
    if(!explicit&&current?.requirement===requirement)return true;
    return this.tx(()=>{
      const active=activeMinimum(this.db,lane);
      if(active&&active!==requirement)return false;
      const prior=this.get(lane),revision=prior?.revision??0,ownerRevision=prior?.ownerRevision??0;
      if(explicit){
        if(explicit.requirement!==requirement||!Number.isSafeInteger(explicit.expectedRevision)||explicit.expectedRevision<0||!Number.isSafeInteger(explicit.ownerRevision)||explicit.ownerRevision<1)return false;
        // Repeating the exact already-committed explicit decision is idempotent, not a second policy change.
        if(prior?.source==='owner'&&prior.requirement===requirement&&explicit.expectedRevision===revision-1&&explicit.ownerRevision===ownerRevision)return true;
        if(explicit.expectedRevision!==revision||explicit.ownerRevision<=ownerRevision)return false;
        return this.write(lane,requirement,revision+1,explicit.ownerRevision,'owner');
      }
      if(!prior)return this.write(lane,requirement,1,0,'initial');
      if(prior.requirement===requirement)return true;
      // Local and independent container isolation are incomparable: each permits placements the other forbids.
      if(prior.requirement!=='controlled_api')return false;
      return this.write(lane,requirement,revision+1,ownerRevision,'escalated');
    });
  }
}
