import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import type {GoalFaultEvidence,GoalIncident,GoalIncidentState,GoalReproduction,GoalFaultLayer} from '../../contracts/goal-incident.js';
function row(r:Record<string,unknown>):GoalIncident{return {id:String(r.id),version:Number(r.version),state:r.state as GoalIncidentState,suspectedLayer:r.suspected_layer as GoalFaultLayer,confirmedLayer:r.confirmed_layer as GoalFaultLayer|null,evidence:JSON.parse(String(r.evidence_json)),count:Number(r.count),reproduction:r.reproduction_json?JSON.parse(String(r.reproduction_json)):null,resolutionRef:r.resolution_ref===null?null:String(r.resolution_ref)};}
export class SqliteGoalIncidents{
  constructor(private readonly db:DatabaseSync,private readonly sanitize:(s:string)=>string,private readonly canMove:(from:GoalIncidentState,to:GoalIncidentState)=>boolean){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_incidents(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,task_id TEXT NOT NULL,version INTEGER NOT NULL,state TEXT NOT NULL,suspected_layer TEXT NOT NULL,confirmed_layer TEXT,evidence_json TEXT NOT NULL,count INTEGER NOT NULL,reproduction_json TEXT,resolution_ref TEXT,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS goal_incidents_task ON goal_incidents(task_id,updated_at DESC);`);
  }
  report(e:GoalFaultEvidence){
    if(!e.code||!e.attemptId||!e.taskId||!Number.isSafeInteger(e.at))throw Error('Invalid incident evidence');
    const safe={...e,detail:this.sanitize(e.detail).slice(0,1000)},id=createHash('sha256').update(JSON.stringify([e.attemptId,e.layer,e.code,e.binding??null])).digest('hex');
    this.db.prepare(`INSERT INTO goal_incidents VALUES(?,?,?,1,'observed',?,NULL,?,1,NULL,NULL,?)
      ON CONFLICT(id) DO UPDATE SET count=count+1,updated_at=excluded.updated_at WHERE state<>'resolved'`).run(id,e.attemptId,e.taskId,e.layer,JSON.stringify(safe),e.at);
    return this.get(id)!;
  }
  get(id:string){const r=this.db.prepare('SELECT * FROM goal_incidents WHERE id=?').get(id);return r?row(r):null;}
  list(taskId:string){return this.db.prepare('SELECT * FROM goal_incidents WHERE task_id=? ORDER BY updated_at DESC LIMIT 20').all(taskId).map(row);}
  transition(id:string,version:number,state:GoalIncidentState,now:number,proof?:{layer:GoalFaultLayer;reproduction:GoalReproduction;resolutionRef?:string}){
    const previous=this.get(id);
    if(!previous||previous.version!==version||!this.canMove(previous.state,state))return false;
    if(state==='reproduced'&&(!proof?.reproduction.independentlyVerified||!proof.reproduction.fixture.trim()||!proof.reproduction.version.trim()||!proof.reproduction.expected.trim()||!proof.reproduction.actual.trim()||!proof.reproduction.evidenceRef.trim()))return false;
    if(state==='resolved'&&(!proof?.resolutionRef?.trim()||!proof.reproduction.independentlyVerified))return false;
    const p=proof?JSON.stringify(Object.fromEntries(Object.entries(proof.reproduction).map(([k,v])=>[k,typeof v==='string'?this.sanitize(v).slice(0,2000):v]))):null;
    return this.db.prepare("UPDATE goal_incidents SET version=version+1,state=?,confirmed_layer=coalesce(?,confirmed_layer),reproduction_json=coalesce(?,reproduction_json),resolution_ref=coalesce(?,resolution_ref),updated_at=? WHERE id=? AND version=?")
      .run(state,state==='reproduced'||state==='resolved'?proof!.layer:null,state==='reproduced'||state==='resolved'?p:null,proof?.resolutionRef?this.sanitize(proof.resolutionRef):null,now,id,version).changes===1;
  }
  frameworkIssueDraft(id:string){
    const i=this.get(id),r=i?.reproduction;
    if(!i||i.confirmedLayer!=='harness'||!r?.independentlyVerified||i.state==='resolved')return null;
    return {title:'Reproducible Goal Harness defect: '+i.evidence.code,body:['Version: '+r.version,'Minimal reproduction: '+r.fixture,'Expected: '+r.expected,'Actual: '+r.actual,'Independent evidence: '+r.evidenceRef].join('\n\n')};
  }
}
