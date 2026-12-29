import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {nativeAuthMountTarget,type GoalAcpResource,type GoalAcpResourceJournal,type GoalExecutionOwner,type GoalNativeAuthVolume} from '../../contracts/goal-acp-sandbox.js';
import {currentGoalHostIdentity,hostProcessGone,type GoalHostIdentity} from './goal-host-process-proof.js';
const row=(r:Record<string,unknown>):GoalAcpResource=>({id:String(r.id),attemptId:String(r.owner_id),daemonId:String(r.daemon_id),name:String(r.name),imageId:String(r.image_id),
  authVolume:JSON.parse(String(r.volume_json)),containerId:r.container_id===null?null:String(r.container_id),startAdmitted:r.start_admitted===1,cleaned:r.cleaned===1});
/** Dedicated qualification resource journal, not a runtime Worker or model slot. */
export class SqliteGoalAgyQualificationResources implements GoalAcpResourceJournal{
  private readonly host=currentGoalHostIdentity();
  constructor(private readonly db:DatabaseSync,private readonly active:(owner:GoalExecutionOwner,now:number)=>boolean){
    db.exec(`CREATE TABLE IF NOT EXISTS agy_qualification_resources(
      id TEXT PRIMARY KEY,owner_id TEXT NOT NULL UNIQUE,host_json TEXT NOT NULL,daemon_id TEXT NOT NULL,name TEXT NOT NULL UNIQUE,image_id TEXT NOT NULL,
      volume_name TEXT NOT NULL,volume_json TEXT NOT NULL,container_id TEXT UNIQUE,start_admitted INTEGER NOT NULL DEFAULT 0,
      stopped INTEGER NOT NULL DEFAULT 0,cleaned INTEGER NOT NULL DEFAULT 0,evidence TEXT,
      CHECK(start_admitted IN(0,1) AND stopped IN(0,1) AND cleaned IN(0,1)),
      CHECK(start_admitted=0 OR container_id IS NOT NULL),CHECK(cleaned=0 OR stopped=1));
      CREATE UNIQUE INDEX IF NOT EXISTS agy_qualification_volume_lease ON agy_qualification_resources(daemon_id,volume_name) WHERE cleaned=0;`);
  }
  reserve(a:GoalExecutionOwner,daemonId:string,imageId:string,now:number,volume?:GoalNativeAuthVolume){
    if(!volume||nativeAuthMountTarget(volume)!=='/home/kith/native-auth'||volume.providerId!=='agy'&&volume.providerId!=='agy-qualification-probe'||!/^[a-f0-9]{64}$/.test(imageId)||
      !daemonId||daemonId.length>128||a.taskId!=='qualification:'+a.id||a.leaseToken!==a.id||!this.active(a,now)||this.host.platform==='unverified')return null;
    this.db.exec('BEGIN IMMEDIATE');
    try{
      if(!this.active(a,now)||this.db.prepare('SELECT 1 FROM agy_qualification_resources WHERE owner_id=? OR daemon_id=? AND volume_name=? AND cleaned=0').get(a.id,daemonId,volume.name)){
        this.db.exec('ROLLBACK');return null;
      }
      const id=randomUUID();
      this.db.prepare('INSERT INTO agy_qualification_resources(id,owner_id,host_json,daemon_id,name,image_id,volume_name,volume_json) VALUES(?,?,?,?,?,?,?,?)')
        .run(id,a.id,JSON.stringify(this.host),daemonId,'kith-agy-qualification-'+id,imageId,volume.name,JSON.stringify(volume));
      this.db.exec('COMMIT');
      return this.get(id);
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  bind(id:string,containerId:string){
    return /^[a-f0-9]{64}$/.test(containerId)&&this.db.prepare('UPDATE agy_qualification_resources SET container_id=? WHERE id=? AND container_id IS NULL AND stopped=0 AND start_admitted=0').run(containerId,id).changes===1;
  }
  admitStart(id:string,a:GoalExecutionOwner,now:number){
    return this.active(a,now)&&this.db.prepare('UPDATE agy_qualification_resources SET start_admitted=1 WHERE id=? AND owner_id=? AND host_json=? AND container_id IS NOT NULL AND stopped=0 AND start_admitted=0').run(id,a.id,JSON.stringify(this.host)).changes===1;
  }
  markStopped(id:string,evidence:string,cleaned:boolean){
    const r=this.get(id);
    if(!r||!evidence.trim()||evidence.length>500||r.startAdmitted&&!cleaned)return false;
    return this.db.prepare('UPDATE agy_qualification_resources SET stopped=1,cleaned=CASE WHEN ? THEN 1 ELSE cleaned END,evidence=? WHERE id=?').run(cleaned?1:0,evidence,id).changes===1;
  }
  get(id:string){
    const r=this.db.prepare('SELECT * FROM agy_qualification_resources WHERE id=?').get(id);
    return r?row(r):null;
  }
  outstanding(){return this.db.prepare('SELECT * FROM agy_qualification_resources WHERE cleaned=0 ORDER BY rowid').all().map(row);}
  recoveryCandidates(){
    return this.db.prepare('SELECT * FROM agy_qualification_resources WHERE cleaned=0 ORDER BY rowid LIMIT 16').all()
      .filter(r=>r.stopped===1||hostProcessGone(JSON.parse(String(r.host_json)) as GoalHostIdentity,this.host)).map(row);
  }
}
