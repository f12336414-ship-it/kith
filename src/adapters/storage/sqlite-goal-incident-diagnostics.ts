import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {DEFAULT_GOAL_DIAGNOSTIC_POLICY,type GoalDiagnosticClaim,type GoalDiagnosticDecision,type GoalDiagnosticObservation,type GoalDiagnosticPolicy,type GoalDiagnosticReason,type GoalDiagnosticRecord,type GoalDiagnosticState,type GoalIncidentDiagnosticPort} from '../../contracts/goal-incident-diagnostics.js';
import type {GoalIncident,GoalReproduction} from '../../contracts/goal-incident.js';
import type {SqliteGoalIncidents} from './sqlite-goal-incidents.js';
import {currentGoalHostIdentity,hostProcessGone,type GoalHostIdentity} from './goal-host-process-proof.js';

function row(r:Record<string,unknown>):GoalDiagnosticRecord{
  return {incidentId:String(r.incident_id),state:r.state as GoalDiagnosticState,checks:Number(r.checks),maxChecks:Number(r.max_checks),createdAt:Number(r.created_at),deadline:Number(r.deadline),nextAt:Number(r.next_at),lastReason:r.last_reason as GoalDiagnosticReason,updatedAt:Number(r.updated_at)};
}
const terminal=(i:GoalIncident|null)=>!i||i.state==='resolved'||i.state==='closed_unresolved';
const time=(now:number)=>{if(!Number.isSafeInteger(now)||now<0||now>Number.MAX_SAFE_INTEGER-86400000)throw Error('Invalid diagnostics timestamp');};
function validatePolicy(p:GoalDiagnosticPolicy){
  for(const [value,min,max] of [[p.maxChecks,1,8],[p.maxAgeMs,1,86400000],[p.probeTimeoutMs,1,30000],[p.cooldownMs,1,3600000],[p.backoffMs,1,3600000]])
    if(!Number.isSafeInteger(value)||value<min||value>max)throw Error('Invalid diagnostic budget');
}
/** Durable single-flight ownership and check accounting; this adapter never invokes a tool. */
export class SqliteGoalIncidentDiagnostics implements GoalIncidentDiagnosticPort{
  private readonly policy:GoalDiagnosticPolicy;
  constructor(private readonly db:DatabaseSync,private readonly incidents:SqliteGoalIncidents,private readonly sanitize:(s:string)=>string,private readonly decide:(i:GoalIncident,o:GoalDiagnosticObservation)=>GoalDiagnosticDecision,
    policy:GoalDiagnosticPolicy=DEFAULT_GOAL_DIAGNOSTIC_POLICY,private readonly owner=currentGoalHostIdentity(),private readonly gone:(previous:GoalHostIdentity,current:GoalHostIdentity)=>boolean=hostProcessGone){
    validatePolicy(policy);
    this.policy={...policy};
    db.exec(`CREATE TABLE IF NOT EXISTS goal_incident_diagnostics(
      incident_id TEXT PRIMARY KEY REFERENCES goal_incidents(id),state TEXT NOT NULL CHECK(state IN ('queued','running','backoff','complete','exhausted')),
      checks INTEGER NOT NULL CHECK(checks>=0),max_checks INTEGER NOT NULL CHECK(max_checks BETWEEN 1 AND 8),created_at INTEGER NOT NULL,deadline INTEGER NOT NULL,
      next_at INTEGER NOT NULL,last_reason TEXT NOT NULL,updated_at INTEGER NOT NULL,
      owner_json TEXT,token TEXT,incident_version INTEGER,incident_count INTEGER,
      CHECK(state<>'running' OR (owner_json IS NOT NULL AND token IS NOT NULL AND incident_version IS NOT NULL AND incident_count IS NOT NULL)));
      CREATE UNIQUE INDEX IF NOT EXISTS goal_diagnostic_single_flight ON goal_incident_diagnostics(state) WHERE state='running';
      CREATE INDEX IF NOT EXISTS goal_diagnostic_due ON goal_incident_diagnostics(state,next_at);
      CREATE TABLE IF NOT EXISTS goal_diagnostic_checks(
        incident_id TEXT NOT NULL REFERENCES goal_incident_diagnostics(incident_id),number INTEGER NOT NULL,started_at INTEGER NOT NULL,
        incident_version INTEGER NOT NULL,incident_count INTEGER NOT NULL,finished_at INTEGER,reason TEXT NOT NULL,observation_json TEXT,
        PRIMARY KEY(incident_id,number));
      CREATE TABLE IF NOT EXISTS goal_diagnostic_clock(id INTEGER PRIMARY KEY CHECK(id=1),next_at INTEGER NOT NULL);
      INSERT OR IGNORE INTO goal_diagnostic_clock VALUES(1,0);`);
  }
  private tx<T>(f:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const result=f();
      this.db.exec('COMMIT');
      return result;
    }
    catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  get(id:string){
    const r=this.db.prepare('SELECT * FROM goal_incident_diagnostics WHERE incident_id=?').get(id);
    return r?row(r):null;
  }
  recent(limit=40){return this.db.prepare('SELECT * FROM goal_incident_diagnostics ORDER BY updated_at DESC LIMIT ?').all(Math.max(1,Math.min(100,limit))).map(row);}
  history(id:string){
    return this.db.prepare('SELECT number,started_at,finished_at,reason,observation_json FROM goal_diagnostic_checks WHERE incident_id=? ORDER BY number').all(id).map(r=>({
      number:Number(r.number),startedAt:Number(r.started_at),finishedAt:r.finished_at===null?null:Number(r.finished_at),
      reason:String(r.reason),observation:r.observation_json?JSON.parse(String(r.observation_json)):null}));
  }
  /** Coalesces by the canonical Incident ID; recurrence cannot refresh this row's budget. */
  private sync(now:number){
    const pending=Number(this.db.prepare("SELECT count(*) n FROM goal_incident_diagnostics WHERE state IN ('queued','running','backoff')").get()!.n);
    this.db.prepare(`INSERT OR IGNORE INTO goal_incident_diagnostics(incident_id,state,checks,max_checks,created_at,deadline,next_at,last_reason,updated_at)
      SELECT i.id,'queued',0,?,?,?,?,?,? FROM goal_incidents i
      WHERE i.state NOT IN ('resolved','closed_unresolved') AND NOT EXISTS(SELECT 1 FROM goal_incident_diagnostics d WHERE d.incident_id=i.id)
      ORDER BY i.rowid LIMIT ?`).run(this.policy.maxChecks,now,now+this.policy.maxAgeMs,now,'scheduled',now,Math.max(0,Math.min(32,128-pending)));
    this.db.prepare(`UPDATE goal_incident_diagnostics SET state='complete',last_reason='incident_closed',updated_at=?
      WHERE state IN ('queued','backoff','exhausted') AND incident_id IN (SELECT id FROM goal_incidents WHERE state IN ('resolved','closed_unresolved'))`).run(now);
    for(const r of this.db.prepare("SELECT * FROM goal_incident_diagnostics WHERE state IN ('queued','backoff') AND (checks>=max_checks OR deadline<=?) LIMIT 32").all(now)){
      const d=row(r);
      this.db.prepare("UPDATE goal_incident_diagnostics SET state='exhausted',last_reason='budget_exhausted',updated_at=? WHERE incident_id=?").run(now,d.incidentId);
      this.block(d.incidentId,now);
    }
  }
  private block(id:string,now:number){
    const i=this.incidents.get(id);
    if(i&&!terminal(i)&&i.state!=='blocked')this.incidents.transition(id,i.version,'blocked',now);
  }
  private advanceClock(now:number){
    this.db.prepare('UPDATE goal_diagnostic_clock SET next_at=max(next_at,?) WHERE id=1').run(now+this.policy.cooldownMs);
  }
  private finish(r:Record<string,unknown>,reason:GoalDiagnosticReason,observation:string|null,now:number,complete=false){
    const d=row(r),exhausted=d.checks>=d.maxChecks||now>=d.deadline,closed=complete||terminal(this.incidents.get(d.incidentId));
    const state=closed?'complete':exhausted?'exhausted':'backoff';
    const nextAt=state==='backoff'?Math.min(d.deadline,now+Math.min(3600000,this.policy.backoffMs*2**Math.min(d.checks-1,7))):now;
    this.db.prepare('UPDATE goal_diagnostic_checks SET finished_at=?,reason=?,observation_json=? WHERE incident_id=? AND number=? AND finished_at IS NULL').run(now,reason,observation,d.incidentId,d.checks);
    this.db.prepare('UPDATE goal_incident_diagnostics SET state=?,next_at=?,last_reason=?,updated_at=?,owner_json=NULL,token=NULL,incident_version=NULL,incident_count=NULL WHERE incident_id=? AND token=?')
      .run(state,nextAt,state==='exhausted'?'budget_exhausted':reason,now,d.incidentId,String(r.token));
    if(state==='exhausted')this.block(d.incidentId,now);
    this.advanceClock(now);
  }
  claim(now:number):GoalDiagnosticClaim|null{
    time(now);
    return this.tx(()=>{
      this.sync(now);
      const running=this.db.prepare("SELECT * FROM goal_incident_diagnostics WHERE state='running'").get();
      if(running){
        // Never use a wall-clock lease as proof a noncooperative host probe has stopped.
        if(!this.gone(JSON.parse(String(running.owner_json)) as GoalHostIdentity,this.owner))return null;
        this.finish(running,'executor_gone',null,now);
        return null;
      }
      if(Number(this.db.prepare('SELECT next_at FROM goal_diagnostic_clock WHERE id=1').get()!.next_at)>now)return null;
      const due=this.db.prepare("SELECT * FROM goal_incident_diagnostics WHERE state IN ('queued','backoff') AND next_at<=? AND deadline>? AND checks<max_checks ORDER BY next_at,created_at,incident_id LIMIT 1").get(now,now);
      if(!due)return null;
      const d=row(due);
      let incident=this.incidents.get(d.incidentId);
      if(!incident||terminal(incident))return null;
      if(['observed','blocked','mitigated','verifying'].includes(incident.state)&&!incident.reproduction){
        if(!this.incidents.transition(incident.id,incident.version,'investigating',now))return null;
        incident=this.incidents.get(incident.id)!;
      }
      const token=randomUUID(),number=d.checks+1;
      this.db.prepare("UPDATE goal_incident_diagnostics SET state='running',checks=?,last_reason='claimed',updated_at=?,token=?,owner_json=?,incident_version=?,incident_count=? WHERE incident_id=?")
        .run(number,now,token,JSON.stringify(this.owner),incident.version,incident.count,incident.id);
      this.db.prepare("INSERT INTO goal_diagnostic_checks(incident_id,number,started_at,incident_version,incident_count,reason) VALUES(?,?,?,?,?,'claimed')").run(incident.id,number,now,incident.version,incident.count);
      return {incident,token,checkNumber:number,timeoutMs:Math.max(1,Math.min(this.policy.probeTimeoutMs,d.deadline-now))};
    });
  }
  settle(c:GoalDiagnosticClaim,o:GoalDiagnosticObservation,now:number){
    time(now);
    return this.tx(()=>{
      const r=this.db.prepare("SELECT * FROM goal_incident_diagnostics WHERE incident_id=? AND state='running' AND token=? AND owner_json=?").get(c.incident.id,c.token,JSON.stringify(this.owner));
      if(!r||Number(r.checks)!==c.checkNumber)return false;
      let i=this.incidents.get(c.incident.id);
      if(!i||terminal(i)){this.finish(r,'incident_closed',null,now,true);return false;}
      if(i.version!==r.incident_version||i.count!==r.incident_count){
        this.finish(r,'incident_changed',null,now);
        return false;
      }
      // A late result after its admitted budget cannot confirm a cause or fix.
      const check=this.db.prepare('SELECT started_at FROM goal_diagnostic_checks WHERE incident_id=? AND number=?').get(i.id,c.checkNumber);
      const late=!check||now>=Number(check.started_at)+Math.min(this.policy.probeTimeoutMs,Number(r.deadline)-Number(check.started_at));
      if(late){this.finish(r,'probe_timeout',null,now);return false;}
      const safe=this.safeObservation(o),decision=this.decide(i,safe);
      let reason=decision.reason,complete=false;
      if(decision.proof){
        const p=decision.proof,proof={layer:p.layer,reproduction:p.reproduction,resolutionRef:p.resolutionRef};
        if(p.action==='reproduce'&&i.state!=='investigating'){
          this.incidents.transition(i.id,i.version,'investigating',now);
          i=this.incidents.get(i.id)!;
        }
        if(p.action==='resolve'&&i.state==='blocked'){
          this.incidents.transition(i.id,i.version,'mitigated',now);
          i=this.incidents.get(i.id)!;
        }
        if(this.incidents.transition(i.id,i.version,p.action==='reproduce'?'reproduced':'resolved',now,proof))complete=p.action==='resolve';
        else reason='fixture_inconclusive';
      }
      this.finish(r,reason,JSON.stringify(safe),now,complete);
      return true;
    });
  }
  /** Store only closed-shape bounded data; no raw stack, headers, tokens, request body or arbitrary tool output. */
  private safeObservation(o:GoalDiagnosticObservation):GoalDiagnosticObservation{
    const field=(s:unknown,max=2000)=>typeof s==='string'?this.sanitize(s.slice(0,max*2)).slice(0,max):'';
    if(!o||typeof o!=='object')return {kind:'unavailable',reason:'probe_failed'};
    if(o.kind==='mcp_metadata'&&['available','degraded','offline'].includes(o.health))
      return {kind:o.kind,serviceId:field(o.serviceId,240),version:field(o.version,240),health:o.health,schemaDigest:field(o.schemaDigest,64),evidenceRef:field(o.evidenceRef)};
    if(o.kind==='environment_stop'&&typeof o.stopped==='boolean')
      return {kind:o.kind,attemptId:field(o.attemptId,240),stopped:o.stopped,evidenceRef:field(o.evidenceRef)};
    if(o.kind==='fixture'&&o.reproduction&&['model','mcp','skill','environment','harness'].includes(o.layer)){
      const x=o.reproduction,proof:GoalReproduction={fixture:field(x.fixture),version:field(x.version),expected:field(x.expected),actual:field(x.actual),evidenceRef:field(x.evidenceRef),independentlyVerified:x.independentlyVerified===true};
      // Redaction and truncation may collapse distinct raw values; such evidence is not exact.
      if(!Object.entries(proof).every(([k,v])=>v===x[k as keyof GoalReproduction]))proof.independentlyVerified=false;
      return {kind:o.kind,incidentId:field(o.incidentId,240),faultCode:field(o.faultCode,240),binding:o.binding?{id:field(o.binding.id,240),version:field(o.binding.version,240)}:undefined,layer:o.layer,reproduction:proof};
    }
    const reason=o.kind==='unavailable'&&['no_reviewed_probe','probe_failed','probe_timeout','probe_cancelled'].includes(o.reason)?o.reason:'probe_failed';
    return {kind:'unavailable',reason};
  }
}
