import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {ModelPin} from '../../contracts/model-types.js';
import {currentGoalHostIdentity,hostProcessGone,type GoalHostIdentity} from './goal-host-process-proof.js';

/** Shared connection quota covers planner, verifier, Main and every pinned Worker version. */
export class SqliteGoalModelSlots{
  private readonly owner=currentGoalHostIdentity();
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_aux_model_slots(id TEXT PRIMARY KEY,connection_id TEXT NOT NULL,connection_version INTEGER NOT NULL,
      owner_json TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('main','planner','verifier','evaluator')),created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_goal_aux_model ON goal_aux_model_slots(connection_id);`);
  }
  active(id:string,pin:ModelPin){return !!this.db.prepare('SELECT 1 FROM goal_aux_model_slots WHERE id=? AND connection_id=? AND connection_version=? AND owner_json=?').get(id,pin.connectionId,pin.version,JSON.stringify(this.owner));}
  available(pin:ModelPin){
    const r=this.db.prepare('SELECT * FROM goal_model_capacity WHERE connection_id=?').get(pin.connectionId);
    if(!r||r.connection_version!==pin.version||Number(r.capacity)<1)return false;
    const workers=Number(this.db.prepare(`SELECT count(*) n FROM goal_attempts a JOIN goal_worker_versions v ON v.worker_id=a.worker_id AND v.revision=a.worker_revision
      WHERE a.stop_evidence IS NULL AND json_extract(v.profile_json,'$.modelPin.connectionId')=?`).get(pin.connectionId)!.n);
    const aux=Number(this.db.prepare('SELECT count(*) n FROM goal_aux_model_slots WHERE connection_id=?').get(pin.connectionId)!.n);
    return workers+aux<Number(r.capacity);
  }
  reserve(pin:ModelPin,kind:'main'|'planner'|'verifier'|'evaluator',now:number){
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(!this.available(pin)){this.db.exec('ROLLBACK');return null;}
      const id=randomUUID();
      this.db.prepare('INSERT INTO goal_aux_model_slots VALUES(?,?,?,?,?,?)').run(id,pin.connectionId,pin.version,JSON.stringify(this.owner),kind,now);
      this.db.exec('COMMIT');
      return id;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  release(id:string){
    return this.db.prepare('DELETE FROM goal_aux_model_slots WHERE id=? AND owner_json=?').run(id,JSON.stringify(this.owner)).changes===1;
  }
  recover(canRelease:(id:string)=>boolean=()=>true){
    let count=0;
    for(const r of this.db.prepare('SELECT * FROM goal_aux_model_slots').all()){
      if(canRelease(String(r.id))&&hostProcessGone(JSON.parse(String(r.owner_json)) as GoalHostIdentity,this.owner))count+=Number(this.db.prepare('DELETE FROM goal_aux_model_slots WHERE id=?').run(String(r.id)).changes);
    }
    return count;
  }
}
