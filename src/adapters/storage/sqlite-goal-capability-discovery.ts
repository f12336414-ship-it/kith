import type {DatabaseSync} from 'node:sqlite';
import type {GoalDiscoveryJournal,GoalDiscoveryKey,GoalDiscoveryRecord} from '../../contracts/goal-capability-discovery.js';

function read(r:Record<string,unknown>):GoalDiscoveryRecord{
  return {goalId:String(r.goal_id),goalRevision:Number(r.goal_revision),capability:String(r.capability),
    revision:Number(r.revision),generation:Number(r.generation),state:r.state as GoalDiscoveryRecord['state'],attempts:Number(r.attempts),
    attemptLimit:Number(r.attempt_limit),nextAt:Number(r.next_at),updatedAt:Number(r.updated_at),
    lastRetryableRef:r.last_retryable_ref===null?null:String(r.last_retryable_ref),receiptRef:r.receipt_ref===null?null:String(r.receipt_ref),proposal:r.proposal_json===null?null:JSON.parse(String(r.proposal_json))};
}
const wanted=`WITH wanted(goal_id,goal_revision,capability) AS (
    SELECT g.id,g.revision,c.value FROM goals g,json_each(g.definition_json,'$.requiredCapabilities') c
    WHERE g.state='active' AND c.type='text'
    UNION SELECT g.id,g.revision,c.value FROM goals g JOIN goal_runs r ON r.goal_id=g.id AND r.goal_revision=g.revision
    JOIN goal_tasks t ON t.run_id=r.id JOIN json_each(t.spec_json,'$.capabilities') c
    WHERE g.state='active' AND r.state='active' AND r.mode='running' AND c.type='text'
    AND (t.state='ready' OR (t.state='waiting' AND t.blocker='capability')))`;
export class SqliteGoalCapabilityDiscovery implements GoalDiscoveryJournal{
  constructor(private readonly db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_capability_discoveries (
      goal_id TEXT NOT NULL, goal_revision INTEGER NOT NULL CHECK(goal_revision>0), capability TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>0), generation INTEGER NOT NULL CHECK(generation>0), state TEXT NOT NULL CHECK(state IN ('resolved','cooldown','submitted','proposed','exhausted','stopped')),
      attempts INTEGER NOT NULL CHECK(attempts>=0 AND attempts<=attempt_limit), attempt_limit INTEGER NOT NULL CHECK(attempt_limit BETWEEN 1 AND 32),
      next_at INTEGER NOT NULL CHECK(next_at>=0), updated_at INTEGER NOT NULL CHECK(updated_at>=0), proposal_json TEXT, receipt_ref TEXT, last_retryable_ref TEXT,
      PRIMARY KEY(goal_id,goal_revision,capability))`);
  }
  get(k:GoalDiscoveryKey){
    const r=this.db.prepare('SELECT * FROM goal_capability_discoveries WHERE goal_id=? AND goal_revision=? AND capability=?').get(k.goalId,k.goalRevision,k.capability);
    return r?read(r):null;
  }
  list(goalId:string,goalRevision:number){
    return this.db.prepare('SELECT * FROM goal_capability_discoveries WHERE goal_id=? AND goal_revision=? ORDER BY capability').all(goalId,goalRevision).map(read);
  }
  /** Keyset pagination includes blocked Goals without executing the planner; completed unrelated runs cannot crowd out a live task. */
  demands(after:GoalDiscoveryKey|null,limit:number){
    const rows=this.db.prepare(wanted+`, rows AS (SELECT *,1 active FROM wanted UNION ALL
      SELECT d.goal_id,d.goal_revision,d.capability,0 active FROM goal_capability_discoveries d
      WHERE d.state NOT IN ('resolved','stopped') AND NOT EXISTS (SELECT 1 FROM wanted w WHERE
      (w.goal_id,w.goal_revision,w.capability)=(d.goal_id,d.goal_revision,d.capability)))
      SELECT * FROM rows WHERE (goal_id,goal_revision,capability)>(?,?,?)
      ORDER BY goal_id,goal_revision,capability LIMIT ?`).all(after?.goalId??'',after?.goalRevision??0,after?.capability??'',Math.max(1,Math.min(128,limit)));
    return rows.map(r=>({key:{goalId:String(r.goal_id),goalRevision:Number(r.goal_revision),capability:String(r.capability)},active:r.active===1}));
  }
  wanted(k:GoalDiscoveryKey){
    return !!this.db.prepare(wanted+' SELECT 1 FROM wanted WHERE goal_id=? AND goal_revision=? AND capability=?').get(k.goalId,k.goalRevision,k.capability);
  }
  save(r:GoalDiscoveryRecord,previousRevision:number){
    if(r.revision!==previousRevision+1)return false;
    const json=r.proposal===null?null:JSON.stringify(r.proposal);
    if(previousRevision===0)return this.db.prepare(`INSERT INTO goal_capability_discoveries
      (goal_id,goal_revision,capability,revision,generation,state,attempts,attempt_limit,next_at,updated_at,proposal_json,receipt_ref,last_retryable_ref)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(goal_id,goal_revision,capability) DO NOTHING`).run(
      r.goalId,r.goalRevision,r.capability,r.revision,r.generation,r.state,r.attempts,r.attemptLimit,r.nextAt,r.updatedAt,json,r.receiptRef,r.lastRetryableRef).changes===1;
    return this.db.prepare(`UPDATE goal_capability_discoveries SET revision=?,generation=?,state=?,attempts=?,next_at=?,updated_at=?,proposal_json=?,receipt_ref=?,last_retryable_ref=?
      WHERE goal_id=? AND goal_revision=? AND capability=? AND revision=? AND attempt_limit=?`).run(
      r.revision,r.generation,r.state,r.attempts,r.nextAt,r.updatedAt,json,r.receiptRef,r.lastRetryableRef,r.goalId,r.goalRevision,r.capability,previousRevision,r.attemptLimit).changes===1;
  }
}
