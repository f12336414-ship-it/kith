import type {DatabaseSync} from 'node:sqlite';
import type {GoalWorkerRegistration,GoalWorkerState} from '../../contracts/goal-capability-types.js';
import type {GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
import {getRun} from './sqlite-goal-rows.js';
type Limits={activeSlots:number;temporaryGlobal:number;temporaryPerRun:number};
export class SqliteGoalWorkerRegistry{
  constructor(private readonly db:DatabaseSync,private readonly limits:Limits){
    if(Object.values(limits).some(n=>!Number.isSafeInteger(n)||n<1||n>32))throw Error('Invalid Worker capacity limits');
    db.prepare('INSERT OR IGNORE INTO goal_worker_limits VALUES(1,?,?,?)').run(limits.activeSlots,limits.temporaryGlobal,limits.temporaryPerRun);
    const r=db.prepare('SELECT * FROM goal_worker_limits').get();
    if(!r||r.active_slots!==limits.activeSlots||r.temp_global!==limits.temporaryGlobal||r.temp_per_run!==limits.temporaryPerRun)throw Error('Worker limits differ from persisted configuration');
  }
  occupied(id?:string):number{
    return Number(id===undefined?this.db.prepare('SELECT COUNT(*) n FROM goal_attempts WHERE stop_evidence IS NULL').get()!.n:this.db.prepare('SELECT COUNT(*) n FROM goal_attempts WHERE worker_id=? AND stop_evidence IS NULL').get(id)!.n);
  }
  list(){
    return this.db.prepare('SELECT * FROM goal_workers ORDER BY id').all().map(r=>({registration:JSON.parse(String(r.profile_json)) as GoalWorkerRegistration,state:r.state as GoalWorkerState,occupied:this.occupied(String(r.id))}));
  }
  register(w:GoalWorkerRegistration,now:number,expected:string|null):boolean{
    const old=this.db.prepare('SELECT * FROM goal_workers WHERE id=?').get(w.id);
    if(old&&(old.state!=='eligible'||old.revision!==expected||old.revision===w.revision)||!old&&expected!==null)return false;
    const previous=old?JSON.parse(String(old.profile_json)) as GoalWorkerRegistration:null;
    if(previous&&(previous.lifecycle!==w.lifecycle||previous.runId!==w.runId||w.maxConcurrency<this.occupied(w.id)))return false;
    if(w.lifecycle==='temporary'){
      if(w.expiresAt!<=now||getRun(this.db,w.runId!)?.state!=='active')return false;
      if(!old){
        const temp=this.list().filter(r=>r.state!=='reclaimed'&&r.registration.lifecycle==='temporary');
        if(temp.length>=this.limits.temporaryGlobal||temp.filter(r=>r.registration.runId===w.runId).length>=this.limits.temporaryPerRun)return false;
      }
    }
    if(this.db.prepare('SELECT 1 FROM goal_worker_versions WHERE worker_id=? AND revision=?').get(w.id,w.revision))return false;
    const json=JSON.stringify(w);
    if(old)this.db.prepare('UPDATE goal_workers SET revision=?,profile_json=? WHERE id=?').run(w.revision,json,w.id);
    else this.db.prepare("INSERT INTO goal_workers VALUES(?,?,?,'eligible',NULL)").run(w.id,w.revision,json);
    this.db.prepare('INSERT INTO goal_worker_versions VALUES(?,?,?)').run(w.id,w.revision,json);
    return true;
  }
  syncModelCapacity(revision:number,active:readonly {connectionId:string;connectionVersion:number;capacity:number}[]):boolean{
    if(!Number.isSafeInteger(revision)||revision<0||active.length>128||new Set(active.map(x=>x.connectionId)).size!==active.length||active.some(x=>!x.connectionId.trim()||!Number.isSafeInteger(x.connectionVersion)||x.connectionVersion<1||!Number.isSafeInteger(x.capacity)||x.capacity<1||x.capacity>7))return false;
    const ordered=[...active].sort((a,b)=>a.connectionId.localeCompare(b.connectionId)).map(x=>({connectionId:x.connectionId,connectionVersion:x.connectionVersion,capacity:x.capacity}));
    const snapshot=JSON.stringify(ordered),before=this.db.prepare('SELECT * FROM goal_model_capacity_catalog').get();
    if(before&&Number(before.revision)>=revision)return before.revision===revision&&before.snapshot_json===snapshot;
    this.db.prepare('UPDATE goal_model_capacity SET capacity=0').run();
    for(const x of ordered)this.db.prepare('INSERT INTO goal_model_capacity VALUES(?,?,?) ON CONFLICT(connection_id) DO UPDATE SET connection_version=excluded.connection_version,capacity=excluded.capacity').run(x.connectionId,x.connectionVersion,x.capacity);
    this.db.prepare('INSERT INTO goal_model_capacity_catalog VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,snapshot_json=excluded.snapshot_json').run(revision,snapshot);
    return true;
  }
  private modelAvailable(w:GoalWorkerRegistration){
    if(!w.modelPin)return true;
    const r=this.db.prepare('SELECT * FROM goal_model_capacity WHERE connection_id=?').get(w.modelPin.connectionId);
    if(!r)return !this.db.prepare('SELECT 1 FROM goal_model_capacity_catalog').get();
    if(r.connection_version!==w.modelPin.version||Number(r.capacity)<1)return false;
    const n=Number(this.db.prepare(`SELECT COUNT(*) n FROM goal_attempts a JOIN goal_worker_versions v ON v.worker_id=a.worker_id AND v.revision=a.worker_revision
      WHERE a.stop_evidence IS NULL AND json_extract(v.profile_json,'$.modelPin.connectionId')=?`).get(w.modelPin.connectionId)!.n);
    const aux=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='goal_aux_model_slots'").get()?Number(this.db.prepare('SELECT count(*) n FROM goal_aux_model_slots WHERE connection_id=?').get(w.modelPin.connectionId)!.n):0;
    return n+aux<Number(r.capacity);
  }
  private workerLocks(w:GoalWorkerRegistration):readonly string[]{
    if(w.resourceLocks?.length)return w.resourceLocks;
    if(!w.readOnly&&w.capabilities.bindings.mcp.length)return w.capabilities.bindings.mcp.map(m=>'binding:'+m.id);
    return [];
  }
  private heldWriteLocks():Set<string>{
    const held=new Set<string>();
    const rows=this.db.prepare(`SELECT v.profile_json,t.spec_json FROM goal_attempts a
      JOIN goal_worker_versions v ON v.worker_id=a.worker_id AND v.revision=a.worker_revision
      JOIN goal_tasks t ON t.id=a.task_id
      WHERE a.stop_evidence IS NULL`).all();
    for(const row of rows){
      const spec=JSON.parse(String(row.spec_json)) as {effectRisk?:string};
      if(spec.effectRisk==='read_only')continue;
      const w=JSON.parse(String(row.profile_json)) as GoalWorkerRegistration;
      for(const lock of this.workerLocks(w))held.add(lock);
    }
    return held;
  }
  select(t:GoalTaskSnapshot,now:number,eligible?:readonly {id:string;revision:string}[]):GoalWorkerRegistration|null{
    if(this.occupied()>=this.limits.activeSlots)return null;
    const held=t.effectRisk!=='read_only'?this.heldWriteLocks():null;
    const candidates=this.list().filter(r=>r.state==='eligible'&&r.occupied<r.registration.maxConcurrency).filter(({registration:w})=>
      (!eligible||eligible.some(e=>e.id===w.id&&e.revision===w.revision))&&(w.lifecycle==='permanent'||w.runId===t.runId&&w.expiresAt!>now)&&(!w.readOnly||t.effectRisk==='read_only')&&
      (!held||!this.workerLocks(w).some(lock=>held.has(lock)))&&
      t.capabilities.every(c=>w.capabilities.available.includes(c))&&this.modelAvailable(w));
    candidates.sort((a,b)=>a.occupied/a.registration.maxConcurrency-b.occupied/b.registration.maxConcurrency||Number(a.registration.lifecycle==='temporary')-Number(b.registration.lifecycle==='temporary')||a.registration.id.localeCompare(b.registration.id));
    return candidates[0]?.registration??null;
  }
  retire(id:string,revision:string):boolean{return this.db.prepare("UPDATE goal_workers SET state='draining' WHERE id=? AND revision=? AND state='eligible'").run(id,revision).changes===1;}
  reconcile(now:number):number{
    let changed=0;
    for(const {registration:w,state:initial,occupied} of this.list()){
      let state=initial;
      if(state==='eligible'&&w.lifecycle==='temporary'&&(w.expiresAt!<=now||!['active','verifying'].includes(getRun(this.db,w.runId!)?.state??''))){
        if(this.retire(w.id,w.revision)){changed++;state='draining';}
      }
      if(state!=='draining'&&state!=='quarantined')continue;
      if(!occupied){
        changed+=Number(this.db.prepare("UPDATE goal_workers SET state='reclaimed',cleanup_evidence='worker_attempts_stopped' WHERE id=? AND state IN ('draining','quarantined')").run(w.id).changes);
      }else if(state==='draining'&&this.db.prepare("SELECT 1 FROM goal_attempts WHERE worker_id=? AND state<>'running' AND stop_evidence IS NULL").get(w.id)){
        changed+=Number(this.db.prepare("UPDATE goal_workers SET state='quarantined' WHERE id=? AND state='draining'").run(w.id).changes);
      }
    }
    return changed;
  }
}
