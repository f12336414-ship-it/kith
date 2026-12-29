import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import type {ModelPin} from '../../contracts/model-types.js';
import type {TaskRecord} from '../../contracts/types.js';

/** Read the authoritative Goal slot ledger, never open the retired task store/scheduler. */
export function activeGoalModelConnections(workspace:string):TaskRecord[]{
  const db=new DatabaseSync(path.join(workspace,'kith.db'),{readOnly:true});
  try{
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
  }finally{db.close();}
}
export function goalControlPlaneStats(workspace:string){
  const filename=path.join(workspace,'kith.db'),db=new DatabaseSync(filename,{readOnly:true});
  try{
    const count=(table:string)=>Number(db.prepare('SELECT count(*) n FROM '+table).get()?.n);
    return {dbSizeBytes:fs.statSync(filename).size,messageCount:count('goal_chat_messages'),taskCount:count('goal_tasks'),lessonCount:null};
  }finally{db.close();}
}

export function goalMemoryEndpointBound(workspace:string){
  const db=new DatabaseSync(path.join(workspace,'kith.db'),{readOnly:true});
  try{return !!db.prepare('SELECT 1 FROM goal_memory_binding WHERE singleton=1').get();}
  finally{db.close();}
}
