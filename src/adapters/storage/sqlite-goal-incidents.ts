import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import type {GoalFaultEvidence,GoalIncident,GoalIncidentState,GoalReproduction,GoalFaultLayer} from '../../contracts/goal-incident.js';
function row(r:Record<string,unknown>):GoalIncident{return {id:String(r.id),version:Number(r.version),state:r.state as GoalIncidentState,suspectedLayer:r.suspected_layer as GoalFaultLayer,confirmedLayer:r.confirmed_layer as GoalFaultLayer|null,evidence:JSON.parse(String(r.evidence_json)),count:Number(r.count),reproduction:r.reproduction_json?JSON.parse(String(r.reproduction_json)):null,resolutionRef:r.resolution_ref===null?null:String(r.resolution_ref),updatedAt:Number(r.updated_at)};}
export class SqliteGoalIncidents{
  constructor(private readonly db:DatabaseSync,private readonly sanitize:(s:string)=>string,private readonly canMove:(from:GoalIncidentState,to:GoalIncidentState)=>boolean){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_incidents(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,task_id TEXT NOT NULL,version INTEGER NOT NULL,state TEXT NOT NULL,suspected_layer TEXT NOT NULL,confirmed_layer TEXT,evidence_json TEXT NOT NULL,count INTEGER NOT NULL,reproduction_json TEXT,resolution_ref TEXT,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS goal_incidents_task ON goal_incidents(task_id,updated_at DESC);
      CREATE TABLE IF NOT EXISTS goal_incident_impacts(incident_id TEXT NOT NULL REFERENCES goal_incidents(id),task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,count INTEGER NOT NULL,last_evidence_json TEXT NOT NULL,last_at INTEGER NOT NULL,PRIMARY KEY(incident_id,task_id,attempt_id));`);
    if(!db.prepare('PRAGMA table_info(goal_incidents)').all().some(r=>r.name==='fingerprint'))db.exec('ALTER TABLE goal_incidents ADD COLUMN fingerprint TEXT; UPDATE goal_incidents SET fingerprint=id WHERE fingerprint IS NULL;');
    db.exec('CREATE INDEX IF NOT EXISTS idx_goal_incident_fingerprint ON goal_incidents(fingerprint,updated_at DESC);');
  }
  report(e:GoalFaultEvidence){
    if(!e.code||!e.attemptId||!e.taskId||!Number.isSafeInteger(e.at))throw Error('Invalid incident evidence');
    const safe={...e,detail:this.sanitize(e.detail).slice(0,1000)};
    const fingerprint=createHash('sha256').update(JSON.stringify(e.binding&&['mcp','skill'].includes(e.layer)?[e.layer,e.code,e.binding]:[e.attemptId,e.layer,e.code,e.binding??null])).digest('hex');
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const open=this.db.prepare("SELECT id FROM goal_incidents WHERE fingerprint=? AND state NOT IN('resolved','closed_unresolved') ORDER BY updated_at DESC LIMIT 1").get(fingerprint);
      const id=open?String(open.id):createHash('sha256').update(JSON.stringify([fingerprint,e.attemptId,e.at])).digest('hex');
      if(!open&&this.db.prepare('SELECT 1 FROM goal_incidents WHERE id=?').get(id)){this.db.exec('COMMIT');return this.get(id)!;}
      if(open)this.db.prepare('UPDATE goal_incidents SET count=count+1,updated_at=max(updated_at,?) WHERE id=?').run(e.at,id);
      else this.db.prepare("INSERT INTO goal_incidents(id,attempt_id,task_id,version,state,suspected_layer,confirmed_layer,evidence_json,count,reproduction_json,resolution_ref,updated_at,fingerprint) VALUES(?,?,?,1,'observed',?,NULL,?,1,NULL,NULL,?,?)").run(id,e.attemptId,e.taskId,e.layer,JSON.stringify(safe),e.at,fingerprint);
      this.db.prepare(`INSERT INTO goal_incident_impacts VALUES(?,?,?,1,?,?) ON CONFLICT(incident_id,task_id,attempt_id)
        DO UPDATE SET count=count+1,last_evidence_json=excluded.last_evidence_json,last_at=max(last_at,excluded.last_at)`).run(id,e.taskId,e.attemptId,JSON.stringify(safe),e.at);
      this.db.exec('COMMIT');return this.get(id)!;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  get(id:string){
    const r=this.db.prepare('SELECT * FROM goal_incidents WHERE id=?').get(id);
    return r?{...row(r),affectedTaskIds:[...new Set([String(r.task_id),...this.db.prepare('SELECT DISTINCT task_id FROM goal_incident_impacts WHERE incident_id=?').all(id).map(i=>String(i.task_id))])]}:null;
  }
  list(taskId:string){return this.db.prepare('SELECT id FROM goal_incidents WHERE task_id=? OR id IN (SELECT incident_id FROM goal_incident_impacts WHERE task_id=?) ORDER BY updated_at DESC LIMIT 20').all(taskId,taskId).map(r=>this.get(String(r.id))!);}
  recent(limit=50){return this.db.prepare('SELECT id FROM goal_incidents ORDER BY updated_at DESC LIMIT ?').all(Math.max(1,Math.min(100,limit))).map(r=>this.get(String(r.id))!);}
  transition(id:string,version:number,state:GoalIncidentState,now:number,proof?:{layer:GoalFaultLayer;reproduction:GoalReproduction;resolutionRef?:string},unresolvedReason?:string){
    const previous=this.get(id);
    if(!previous||previous.version!==version||!this.canMove(previous.state,state))return false;
    if(state==='reproduced'&&(!proof?.reproduction.independentlyVerified||!proof.reproduction.fixture.trim()||!proof.reproduction.version.trim()||!proof.reproduction.expected.trim()||!proof.reproduction.actual.trim()||!proof.reproduction.evidenceRef.trim()))return false;
    if(state==='resolved'&&(!proof?.resolutionRef?.trim()||!proof.reproduction.independentlyVerified))return false;
    if(state==='closed_unresolved'&&!unresolvedReason?.trim())return false;
    const p=proof?JSON.stringify(Object.fromEntries(Object.entries(proof.reproduction).map(([k,v])=>[k,typeof v==='string'?this.sanitize(v).slice(0,2000):v]))):null;
    return this.db.prepare("UPDATE goal_incidents SET version=version+1,state=?,confirmed_layer=coalesce(?,confirmed_layer),reproduction_json=coalesce(?,reproduction_json),resolution_ref=coalesce(?,resolution_ref),updated_at=? WHERE id=? AND version=?")
      .run(state,state==='reproduced'||state==='resolved'?proof!.layer:null,state==='reproduced'||state==='resolved'?p:null,state==='closed_unresolved'?this.sanitize(unresolvedReason!).slice(0,1000):proof?.resolutionRef?this.sanitize(proof.resolutionRef):null,now,id,version).changes===1;
  }
  frameworkIssueDraft(id:string){
    const i=this.get(id),r=i?.reproduction;
    if(!i||i.confirmedLayer!=='harness'||!r?.independentlyVerified||i.state==='resolved')return null;
    return {title:'Reproducible Goal Harness defect: '+i.evidence.code,body:['Version: '+r.version,'Minimal reproduction: '+r.fixture,'Expected: '+r.expected,'Actual: '+r.actual,'Independent evidence: '+r.evidenceRef].join('\n\n')};
  }
}
