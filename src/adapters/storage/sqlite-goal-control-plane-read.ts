import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {ModelPin} from '../../contracts/model-types.js';
import type {TaskRecord} from '../../contracts/types.js';

export interface GoalControlPlaneReader{
  activeModelConnections():TaskRecord[];
  stats():{dbSizeBytes:number;messageCount:number;taskCount:number;lessonCount:null};
  memoryEndpointBound():boolean;
  nativeExecutionVerified(imageId:string,volumeProfile:string,connectionId?:string):boolean;
  activeQuotaCooldowns?(now?:number):Array<{connectionId:string;model:string;detail:string;untilAt:number;updatedAt:number}>;
  clearQuotaCooldown?(connectionId:string,model?:string):void;
}

export function ensureAcpPromptSucceededColumns(db:DatabaseSync):void{
  for(const table of ['goal_aux_acp_resources','goal_acp_resources'] as const){
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))continue;
    if(!db.prepare(`PRAGMA table_info(${table})`).all().some(r=>r.name==='prompt_succeeded')){
      db.exec(`ALTER TABLE ${table} ADD COLUMN prompt_succeeded INTEGER NOT NULL DEFAULT 0 CHECK(prompt_succeeded IN(0,1))`);
    }
  }
}

export function markAuxAcpPromptSucceeded(db:DatabaseSync,slotId:string):void{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_aux_acp_resources'").get())return;
  db.prepare('UPDATE goal_aux_acp_resources SET prompt_succeeded=1 WHERE id=(SELECT id FROM goal_aux_acp_resources WHERE slot_id=? AND start_admitted=1 AND execution_stopped=0 ORDER BY rowid DESC LIMIT 1)').run(slotId);
}

export function markAttemptAcpPromptSucceeded(db:DatabaseSync,attemptId:string):void{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_acp_resources'").get())return;
  db.prepare("UPDATE goal_acp_resources SET prompt_succeeded=1 WHERE id=(SELECT id FROM goal_acp_resources WHERE attempt_id=? AND start_admitted=1 AND EXISTS(SELECT 1 FROM goal_execution_resources r WHERE r.id=goal_acp_resources.id AND r.execution_state='active') ORDER BY rowid DESC LIMIT 1)").run(attemptId);
}

function readActiveModelConnections(db:DatabaseSync):TaskRecord[]{
  const attempts=db.prepare(`SELECT a.task_id id,r.goal_id scope,json_extract(v.profile_json,'$.modelPin') pin,a.started_at at
    FROM goal_attempts a JOIN goal_worker_versions v ON v.worker_id=a.worker_id AND v.revision=a.worker_revision
    JOIN goal_tasks t ON t.id=a.task_id JOIN goal_runs r ON r.id=t.run_id WHERE a.stop_evidence IS NULL`).all();
  const aux=db.prepare('SELECT id,connection_id,connection_version,kind,created_at at FROM goal_aux_model_slots').all();
  // ModelService's compatibility input needs only task id/status/model pin; these are real live ledger rows.
  const row=(id:string,scopeId:string,pin:Partial<ModelPin>,at:number):TaskRecord=>{
    const timestamp=new Date(at).toISOString();
    return {id,scopeId,kind:'goal-model-slot',title:scopeId,status:'running',queueProfile:'fast',
      idempotencyKey:id,sideEffect:false,payloadJson:JSON.stringify({_model:pin}),createdAt:timestamp,updatedAt:timestamp};
  };
  return [...attempts.filter(a=>typeof a.pin==='string').map(a=>row(String(a.id),'goal:'+String(a.scope),JSON.parse(String(a.pin)),Number(a.at))),
    ...aux.map(a=>row(String(a.id),'aux:'+String(a.kind),{connectionId:String(a.connection_id),version:Number(a.connection_version)},Number(a.at)))];
}

function readStats(db:DatabaseSync,workspace:string){
  const filename=path.join(workspace,'kith.db');
  const count=(table:string)=>Number(db.prepare('SELECT count(*) n FROM '+table).get()?.n);
  return {dbSizeBytes:fs.statSync(filename).size,messageCount:count('goal_chat_messages'),taskCount:count('goal_tasks'),lessonCount:null};
}

function readMemoryEndpointBound(db:DatabaseSync):boolean{
  return !!db.prepare('SELECT 1 FROM goal_memory_binding WHERE singleton=1').get();
}

function readNativeExecutionVerified(db:DatabaseSync,imageId:string,volumeProfile:string,connectionId?:string):boolean{
  const hasTable=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const hasColumn=(table:string,col:string)=>hasTable(table)&&db.prepare(`PRAGMA table_info(${table})`).all().some(r=>r.name===col);
  if(hasTable('goal_provider_health')){
    const now=Date.now();
    const scoped=hasColumn('goal_provider_health','connection_id')&&hasColumn('goal_provider_health','image_id');
    const blocked=scoped
      ? (connectionId
          ? db.prepare('SELECT 1 FROM goal_provider_health WHERE retry_at>? AND (connection_id=? OR (connection_id IS NULL AND image_id=?)) LIMIT 1').get(now,connectionId,imageId)
          : db.prepare('SELECT 1 FROM goal_provider_health WHERE retry_at>? AND (image_id=? OR (image_id IS NULL AND connection_id IS NULL)) LIMIT 1').get(now,imageId))
      : db.prepare('SELECT 1 FROM goal_provider_health WHERE retry_at>? LIMIT 1').get(now);
    if(blocked)return false;
  }
  const auxOk=hasColumn('goal_aux_acp_resources','prompt_succeeded')&&
    !!db.prepare("SELECT 1 FROM goal_aux_acp_resources WHERE image_id=? AND json_extract(auth_volume_json,'$.profile')=? AND start_admitted=1 AND execution_stopped=1 AND cleaned=1 AND prompt_succeeded=1 LIMIT 1").get(imageId,volumeProfile);
  if(auxOk)return true;
  return hasColumn('goal_acp_resources','prompt_succeeded')&&
    !!db.prepare("SELECT 1 FROM goal_acp_resources WHERE image_id=? AND json_extract(auth_volume_json,'$.profile')=? AND start_admitted=1 AND cleaned=1 AND prompt_succeeded=1 LIMIT 1").get(imageId,volumeProfile);
}

function readActiveQuotaCooldowns(db:DatabaseSync,now=Date.now()){
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_model_quota_cooldowns'").get())return [];
  return db.prepare('SELECT * FROM goal_model_quota_cooldowns WHERE until_at>? ORDER BY until_at DESC').all(now).map(r=>({
    connectionId:String(r.connection_id),model:String(r.model),detail:String(r.detail),untilAt:Number(r.until_at),updatedAt:Number(r.updated_at),
  }));
}

function deleteQuotaCooldown(db:DatabaseSync,connectionId:string,model?:string):void{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_model_quota_cooldowns'").get())return;
  if(model!==undefined)db.prepare('DELETE FROM goal_model_quota_cooldowns WHERE connection_id=? AND model=?').run(connectionId,model);
  else db.prepare('DELETE FROM goal_model_quota_cooldowns WHERE connection_id=?').run(connectionId);
}

/** Reuse the live open Goal SQLite handle instead of reopening read-only connections per request. */
export function createGoalControlPlaneReader(db:DatabaseSync,workspace:string):GoalControlPlaneReader{
  return {
    activeModelConnections:()=>readActiveModelConnections(db),
    stats:()=>readStats(db,workspace),
    memoryEndpointBound:()=>readMemoryEndpointBound(db),
    nativeExecutionVerified:(imageId,volumeProfile,connectionId)=>{
      try{return readNativeExecutionVerified(db,imageId,volumeProfile,connectionId);}
      catch{return false;}
    },
    activeQuotaCooldowns:(now=Date.now())=>{
      try{return readActiveQuotaCooldowns(db,now);}
      catch{return [];}
    },
    clearQuotaCooldown:(connectionId,model)=>{
      try{deleteQuotaCooldown(db,connectionId,model);}
      catch{}
    },
  };
}

/** Read the authoritative Goal slot ledger, never open the retired task store/scheduler. */
export function activeGoalModelConnections(workspace:string):TaskRecord[]{
  const db=new DatabaseSync(path.join(workspace,'kith.db'),{readOnly:true});
  try{return readActiveModelConnections(db);}
  finally{db.close();}
}
export function goalControlPlaneStats(workspace:string){
  const db=new DatabaseSync(path.join(workspace,'kith.db'),{readOnly:true});
  try{return readStats(db,workspace);}
  finally{db.close();}
}

export function goalMemoryEndpointBound(workspace:string){
  const db=new DatabaseSync(path.join(workspace,'kith.db'),{readOnly:true});
  try{return readMemoryEndpointBound(db);}
  finally{db.close();}
}

/** True only when the exact current (imageId, volumeProfile) completed a real Docker-isolated run with zero active health blockers for that connection/image. */
export function goalNativeExecutionVerified(workspace:string,imageId:string,volumeProfile:string,connectionId?:string):boolean{
  const filename=path.join(workspace,'kith.db');
  if(!fs.existsSync(filename))return false;
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(filename,{readOnly:true});
    return readNativeExecutionVerified(db,imageId,volumeProfile,connectionId);
  }catch{return false;}
  finally{try{db?.close();}catch{}}
}
