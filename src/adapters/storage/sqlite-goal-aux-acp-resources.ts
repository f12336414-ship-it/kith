import {nativeVolumeOccupied} from './sqlite-goal-native-volume.js';
import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {nativeAuthMountTarget,type GoalAcpResource,type GoalAcpResourceJournal,type GoalExecutionOwner,type GoalNativeAuthVolume} from '../../contracts/goal-acp-sandbox.js';
import {currentGoalHostIdentity,hostProcessGone,type GoalHostIdentity} from './goal-host-process-proof.js';
function row(r:Record<string,unknown>):GoalAcpResource{return {id:String(r.id),attemptId:String(r.slot_id),daemonId:String(r.daemon_id),name:String(r.container_name),imageId:String(r.image_id),authVolume:r.auth_volume_json?JSON.parse(String(r.auth_volume_json)):null,containerId:r.container_id===null?null:String(r.container_id),startAdmitted:r.start_admitted===1,cleaned:r.cleaned===1};}
/** Auxiliary model calls have real resource tickets, not synthetic Worker Attempts. */
export class SqliteGoalAuxAcpResources implements GoalAcpResourceJournal{
  private readonly owner=currentGoalHostIdentity();
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_aux_acp_resources(id TEXT PRIMARY KEY,slot_id TEXT NOT NULL,owner_json TEXT NOT NULL,daemon_id TEXT NOT NULL,container_name TEXT UNIQUE NOT NULL,image_id TEXT NOT NULL,auth_volume_json TEXT,
      container_id TEXT UNIQUE,start_admitted INTEGER NOT NULL DEFAULT 0,cleaned INTEGER NOT NULL DEFAULT 0,execution_stopped INTEGER NOT NULL DEFAULT 0,evidence TEXT,CHECK(start_admitted=0 OR container_id IS NOT NULL));`);
  }
  private active(a:GoalExecutionOwner){
    return a.leaseToken===a.id&&a.taskId==='aux:'+a.id&&!!this.db.prepare('SELECT 1 FROM goal_aux_model_slots WHERE id=? AND owner_json=?').get(a.id,JSON.stringify(this.owner));
  }
  reserve(a:GoalExecutionOwner,daemonId:string,imageId:string,_now:number,volume?:GoalNativeAuthVolume){
    if(!this.active(a)||!/^[a-f0-9]{64}$/.test(imageId)||!daemonId||daemonId.length>128||
      volume&&!nativeAuthMountTarget(volume))return null;
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(nativeVolumeOccupied(this.db,daemonId,volume)||this.db.prepare('SELECT 1 FROM goal_aux_acp_resources WHERE slot_id=? AND execution_stopped=0').get(a.id)||Number(this.db.prepare('SELECT count(*) n FROM goal_aux_acp_resources WHERE cleaned=0').get()!.n)>=32){this.db.exec('ROLLBACK');return null;}
      const id=randomUUID();
      this.db.prepare('INSERT INTO goal_aux_acp_resources(id,slot_id,owner_json,daemon_id,container_name,image_id,auth_volume_json) VALUES(?,?,?,?,?,?,?)').run(id,a.id,JSON.stringify(this.owner),daemonId,'kith-goal-aux-'+id,imageId,volume?JSON.stringify(volume):null);
      this.db.exec('COMMIT');
      return this.get(id);
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  bind(id:string,containerId:string){return /^[a-f0-9]{64}$/.test(containerId)&&this.db.prepare('UPDATE goal_aux_acp_resources SET container_id=? WHERE id=? AND container_id IS NULL AND execution_stopped=0 AND start_admitted=0').run(containerId,id).changes===1;}
  admitStart(id:string,a:GoalExecutionOwner,_now:number){return this.active(a)&&this.db.prepare('UPDATE goal_aux_acp_resources SET start_admitted=1 WHERE id=? AND slot_id=? AND container_id IS NOT NULL AND start_admitted=0 AND execution_stopped=0').run(id,a.id).changes===1;}
  markStopped(id:string,evidence:string,cleaned:boolean){
    const r=this.get(id);
    if(!r||!cleaned&&r.startAdmitted||!evidence.trim())return false;
    return this.db.prepare('UPDATE goal_aux_acp_resources SET execution_stopped=1,cleaned=CASE WHEN ? THEN 1 ELSE cleaned END,evidence=? WHERE id=?').run(cleaned?1:0,evidence.slice(0,500),id).changes===1;
  }
  get(id:string){const r=this.db.prepare('SELECT * FROM goal_aux_acp_resources WHERE id=?').get(id);return r?row(r):null;}
  outstanding(){return this.db.prepare('SELECT * FROM goal_aux_acp_resources WHERE cleaned=0 ORDER BY rowid').all().map(row);}
  activeForSlot(id:string){return !!this.db.prepare('SELECT 1 FROM goal_aux_acp_resources WHERE slot_id=? AND execution_stopped=0').get(id);}
  recoverable(){
    return this.db.prepare('SELECT * FROM goal_aux_acp_resources WHERE cleaned=0 ORDER BY rowid LIMIT 16').all().filter(r=>r.execution_stopped===1||hostProcessGone(JSON.parse(String(r.owner_json)) as GoalHostIdentity,this.owner)).map(row);
  }
}
