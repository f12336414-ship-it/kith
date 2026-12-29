import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {ModelPin} from '../../contracts/model-types.js';
import type {TaskRecord} from '../../contracts/types.js';

export interface GoalControlPlaneReader{
  activeModelConnections():TaskRecord[];
  stats():{dbSizeBytes:number;messageCount:number;taskCount:number;lessonCount:null};
  memoryEndpointBound():boolean;
  nativeExecutionVerified(imageId:string,volumeProfile:string):boolean;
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

function readNativeExecutionVerified(db:DatabaseSync,imageId:string,volumeProfile:string):boolean{
  const hasTable=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if(hasTable('goal_provider_health')&&db.prepare('SELECT 1 FROM goal_provider_health WHERE retry_at>? LIMIT 1').get(Date.now()))return false;
  const auxOk=hasTable('goal_aux_acp_resources')&&hasTable('goal_chat_requests')&&
    !!db.prepare("SELECT 1 FROM goal_aux_acp_resources WHERE image_id=? AND json_extract(auth_volume_json,'$.profile')=? AND start_admitted=1 AND execution_stopped=1 AND cleaned=1 LIMIT 1").get(imageId,volumeProfile)&&
    !!db.prepare("SELECT 1 FROM goal_chat_requests WHERE state='completed' LIMIT 1").get();
  if(auxOk)return true;
  return hasTable('goal_acp_resources')&&hasTable('goal_attempts')&&
    !!db.prepare("SELECT 1 FROM goal_acp_resources WHERE image_id=? AND json_extract(auth_volume_json,'$.profile')=? AND start_admitted=1 AND cleaned=1 LIMIT 1").get(imageId,volumeProfile)&&
    !!db.prepare('SELECT 1 FROM goal_attempts WHERE stop_evidence IS NOT NULL LIMIT 1').get();
}

/** Reuse the live open Goal SQLite handle instead of reopening read-only connections per request. */
export function createGoalControlPlaneReader(db:DatabaseSync,workspace:string):GoalControlPlaneReader{
  return {
    activeModelConnections:()=>readActiveModelConnections(db),
    stats:()=>readStats(db,workspace),
    memoryEndpointBound:()=>readMemoryEndpointBound(db),
    nativeExecutionVerified:(imageId,volumeProfile)=>{
      try{return readNativeExecutionVerified(db,imageId,volumeProfile);}
      catch{return false;}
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

/** True only when the exact current (imageId, volumeProfile) completed a real Docker-isolated run with zero active health blockers. */
export function goalNativeExecutionVerified(workspace:string,imageId:string,volumeProfile:string):boolean{
  const filename=path.join(workspace,'kith.db');
  if(!fs.existsSync(filename))return false;
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(filename,{readOnly:true});
    return readNativeExecutionVerified(db,imageId,volumeProfile);
  }catch{return false;}
  finally{try{db?.close();}catch{}}
}
