import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {GoalOccurrence,GoalTaskSpec} from '../../contracts/goal-runtime-types.js';
import type {GoalPlanClaim,GoalSchedulingPort,GoalVerificationClaim,VerificationDecision,VerificationHistoryEntry,VerificationVerdict} from '../../contracts/goal-scheduling-types.js';
import {nullable,occurrenceRow,safeTime} from './sqlite-goal-rows.js';
import {ensureGoalVerificationSchema,tableExists} from './sqlite-goal-schema.js';
export class SqliteGoalScheduling implements GoalSchedulingPort{
  constructor(private readonly db:DatabaseSync){
    db.exec('CREATE TABLE IF NOT EXISTS goal_trigger_cursors(goal_id TEXT NOT NULL,revision INTEGER NOT NULL,trigger_id TEXT NOT NULL,due_at INTEGER NOT NULL,PRIMARY KEY(goal_id,revision,trigger_id));');
    ensureGoalVerificationSchema(db);
  }
  private tx<T>(f:()=>T):T{
    this.db.exec('BEGIN IMMEDIATE');
    try{const r=f();this.db.exec('COMMIT');
      return r;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  cursor(g:string,r:number,t:string){const row=this.db.prepare('SELECT due_at FROM goal_trigger_cursors WHERE goal_id=? AND revision=? AND trigger_id=?').get(g,r,t);return row?Number(row.due_at):null;}
  advanceCursor(g:string,r:number,t:string,previous:number|null,next:number){
    safeTime(next);
    if(previous!==null&&next<=previous)return false;
    return previous===null?this.db.prepare('INSERT OR IGNORE INTO goal_trigger_cursors VALUES(?,?,?,?)').run(g,r,t,next).changes===1:
      this.db.prepare('UPDATE goal_trigger_cursors SET due_at=? WHERE goal_id=? AND revision=? AND trigger_id=? AND due_at=?').run(next,g,r,t,previous).changes===1;
  }
  private occurrencePrioritySql(defExpr:string,triggerIdExpr:string):string{
    return `CASE
      WHEN json_extract(${defExpr},'$.kind')='once'
        OR ${triggerIdExpr}='manual'
        OR EXISTS(
          SELECT 1 FROM json_each(COALESCE(json_extract(${defExpr},'$.triggerSpec'),'[]'))
          WHERE json_extract(value,'$.id')=${triggerIdExpr}
            AND json_extract(value,'$.kind')='manual'
        )
      THEN 1
      ELSE 2
    END`;
  }
  claimPlan(now:number,leaseMs:number):GoalPlanClaim|null{
    safeTime(now);
    const priority=this.occurrencePrioritySql('g.definition_json','o.trigger_id');
    return this.tx(()=>{
      const row=this.db.prepare(`SELECT o.* FROM goal_occurrences o JOIN goals g ON g.id=o.goal_id
        WHERE g.state='active' AND g.revision=o.goal_revision AND o.at<=? AND (o.state='queued' OR o.state='planning' AND o.lease_until<=?)
        AND NOT EXISTS(SELECT 1 FROM goal_runs r WHERE r.goal_id=o.goal_id AND r.state IN ('active','verifying'))
        ORDER BY ${priority},o.at,o.rowid LIMIT 1`).get(now,now);
      if(!row)return null;
      const token=randomUUID();
      this.db.prepare("UPDATE goal_occurrences SET state='planning',lease_token=?,lease_until=? WHERE goal_id=? AND trigger_key=?").run(token,now+leaseMs,String(row.goal_id),String(row.trigger_key));
      return {occurrence:occurrenceRow(row),token,tasks:row.plan_json?JSON.parse(String(row.plan_json)):null};
    });
  }
  settlePlan(c:GoalPlanClaim,tasks:readonly GoalTaskSpec[]|null,reason:string,now:number){
    safeTime(now);
    return this.db.prepare(`UPDATE goal_occurrences SET state=?,plan_json=?,reason=?,lease_token=NULL,lease_until=NULL
      WHERE goal_id=? AND trigger_key=? AND goal_revision=? AND state='planning' AND lease_token=? AND lease_until>?
      AND EXISTS(SELECT 1 FROM goals g WHERE g.id=goal_id AND g.revision=goal_revision AND g.state='active')`)
      .run(tasks?'queued':'blocked',tasks?JSON.stringify(tasks):null,reason,c.occurrence.goalId,c.occurrence.key,c.occurrence.goalRevision,c.token,now).changes===1;
  }
  blockedPlans(limit:number):readonly GoalOccurrence[]{return this.db.prepare("SELECT * FROM goal_occurrences WHERE state='blocked' ORDER BY at LIMIT ?").all(Math.max(1,Math.min(128,limit))).map(occurrenceRow);}
  wakePlan(g:string,k:string){return this.db.prepare("UPDATE goal_occurrences SET state='queued',reason=NULL WHERE goal_id=? AND trigger_key=? AND state='blocked'").run(g,k).changes===1;}
  wakeProviderWaits(now:number){
    safeTime(now);
    return this.tx(()=>{
      const plans=this.db.prepare(`UPDATE goal_occurrences SET state='queued',reason=NULL
        WHERE rowid IN(SELECT o.rowid FROM goal_occurrences o JOIN goals g ON g.id=o.goal_id
          WHERE o.state='blocked' AND o.reason='goal_provider_unavailable' AND g.state='active' AND g.revision=o.goal_revision ORDER BY o.at,o.rowid LIMIT 32)`).run().changes;
      const checks=this.db.prepare(`UPDATE goal_verifications SET state='retry_wait',next_at=?,updated_at=?
        WHERE rowid IN(SELECT v.rowid FROM goal_verifications v JOIN goal_runs r ON r.id=v.run_id
          WHERE v.state='blocked' AND v.reason='goal_provider_unavailable' AND r.mode='running' AND r.state IN('active','verifying')
          ORDER BY v.rowid LIMIT 32)`).run(now,now).changes;
      return Number(plans)+Number(checks);
    });
  }
  runnableTasks(limit:number){
    const p0Checks:string[]=[];
    if(tableExists(this.db,'goal_approvals')){
      p0Checks.push("EXISTS(SELECT 1 FROM goal_approvals a WHERE a.task_id=t.id AND a.state='approved' AND a.used_at IS NULL)");
    }
    if(tableExists(this.db,'goal_scope_requests')){
      p0Checks.push("EXISTS(SELECT 1 FROM goal_scope_requests s JOIN goal_attempts a ON a.id=s.attempt_id WHERE s.task_id=t.id AND s.state='approved' AND a.number=t.attempt_count)");
    }
    const basePriority=this.occurrencePrioritySql('r.definition_json',"COALESCE(o.trigger_id,'')");
    const priority=p0Checks.length?`CASE WHEN ${p0Checks.join(' OR ')} THEN 0 ELSE ${basePriority} END`:basePriority;
    return this.db.prepare(`SELECT task_id,run_id FROM (
      SELECT t.id task_id,t.run_id,r.created_at,${priority} priority,
        row_number() OVER(PARTITION BY t.run_id ORDER BY t.rowid) position
      FROM goal_tasks t
      JOIN goal_runs r ON r.id=t.run_id
      LEFT JOIN goal_occurrences o ON o.goal_id=r.goal_id AND o.trigger_key=r.trigger_key
      WHERE (t.state='ready' OR t.state='waiting' AND t.blocker IN ('authorization_missing','capability','provider'))
        AND r.state='active' AND r.mode='running')
      ORDER BY priority,position,created_at,run_id LIMIT ?`).all(Math.max(1,Math.min(128,limit))).map(r=>({taskId:String(r.task_id),runId:String(r.run_id)}));
  }
  claimVerification(subject:'task'|'run',now:number,leaseMs:number):GoalVerificationClaim|null{
    safeTime(now);
    const priority=this.occurrencePrioritySql('r.definition_json',"COALESCE(o.trigger_id,'')");
    return this.tx(()=>{
      const row=subject==='task'?this.db.prepare(`SELECT t.id subject_id,t.run_id,a.id attempt_id FROM goal_tasks t JOIN goal_runs r ON r.id=t.run_id
        JOIN goal_attempts a ON a.task_id=t.id AND a.number=t.attempt_count LEFT JOIN goal_occurrences o ON o.goal_id=r.goal_id AND o.trigger_key=r.trigger_key
        LEFT JOIN goal_verifications v ON v.subject='task' AND v.subject_id=t.id
        WHERE t.state='verifying' AND r.mode='running' AND a.stop_evidence IS NOT NULL AND (a.state='ended' OR a.effect_resolution='confirmed')
        AND (v.subject_id IS NULL OR v.state='checking' AND v.lease_until<=? OR v.state='retry_wait' AND v.next_at<=?) ORDER BY ${priority},t.rowid LIMIT 1`).get(now,now):
        this.db.prepare(`SELECT r.id subject_id,r.id run_id,NULL attempt_id FROM goal_runs r LEFT JOIN goal_occurrences o ON o.goal_id=r.goal_id AND o.trigger_key=r.trigger_key
        LEFT JOIN goal_verifications v ON v.subject='run' AND v.subject_id=r.id
        WHERE r.state='verifying' AND r.mode='running' AND (v.subject_id IS NULL OR v.state='checking' AND v.lease_until<=? OR v.state='retry_wait' AND v.next_at<=?) ORDER BY ${priority},r.rowid LIMIT 1`).get(now,now);
      if(!row)return null;
      const id=String(row.subject_id),runId=String(row.run_id),attemptId=row.attempt_id===null?null:String(row.attempt_id),token=randomUUID();
      this.db.prepare(`INSERT INTO goal_verifications(subject,subject_id,run_id,attempt_id,state,token,lease_until,next_at,reason,verdict,decision_json,updated_at)
        VALUES(?,?,?,?,'checking',?,?,NULL,NULL,NULL,NULL,?)
        ON CONFLICT(subject,subject_id) DO UPDATE SET attempt_id=excluded.attempt_id,state='checking',token=excluded.token,lease_until=excluded.lease_until,
          next_at=NULL,reason=NULL,verdict=NULL,decision_json=NULL,updated_at=excluded.updated_at`)
        .run(subject,id,runId,attemptId,token,now+leaseMs,now);
      return {subject,id,runId,attemptId,token};
    });
  }
  recordVerificationDecision(claim:GoalVerificationClaim,decision:VerificationDecision,now:number):boolean{
    safeTime(now);
    const rawReason=String(decision.summary??'').trim();
    const isCanonicalCode=/^[a-z][a-z0-9_]*$/.test(rawReason);
    const reason=(decision.verdict==='accepted'
      ?(rawReason||'verified')
      :(!rawReason?'acceptance_not_verified':isCanonicalCode||rawReason.startsWith('acceptance_not_verified')?rawReason:`acceptance_not_verified: ${rawReason}`)).slice(0,6000);
    const decisionJson=JSON.stringify(decision);
    const nextState=decision.verdict==='accepted'?'verified':'blocked';
    return this.tx(()=>{
      const updated=this.db.prepare(`UPDATE goal_verifications SET state=?,verdict=?,decision_json=?,reason=?,token=NULL,lease_until=NULL,updated_at=?
        WHERE subject=? AND subject_id=? AND state='checking' AND token=? AND lease_until>?`)
        .run(nextState,decision.verdict,decisionJson,reason,now,claim.subject,claim.id,claim.token,now).changes;
      if(updated!==1)return false;
      this.db.prepare(`INSERT INTO goal_verification_history(id,subject,subject_id,run_id,attempt_id,verdict,decision_json,reason,at)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(randomUUID(),claim.subject,claim.id,claim.runId,claim.attemptId,decision.verdict,decisionJson,reason,now);
      return true;
    });
  }
  settleVerification(c:GoalVerificationClaim,accepted:boolean,reason:string,now:number){
    safeTime(now);
    const verdict:VerificationVerdict=accepted?'accepted':(['verifier_unavailable','goal_provider_unavailable','goal_provider_quota_or_transient','verifier_timeout'].includes(reason)?'inconclusive':'rejected');
    const decision:VerificationDecision={verdict,issues:[],summary:reason};
    return this.tx(()=>{
      // The acceptance call is separately fenced by immutable current Attempt + physical stop.
      const updated=this.db.prepare(`UPDATE goal_verifications SET state=?,token=NULL,lease_until=NULL,reason=?,updated_at=?
        WHERE subject=? AND subject_id=? AND state='checking' AND token=? AND lease_until>?`)
        .run(accepted?'verified':'blocked',reason,now,c.subject,c.id,c.token,now).changes;
      if(updated!==1)return false;
      this.db.prepare(`INSERT INTO goal_verification_history(id,subject,subject_id,run_id,attempt_id,verdict,decision_json,reason,at)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(randomUUID(),c.subject,c.id,c.runId,c.attemptId,verdict,JSON.stringify(decision),reason,now);
      return true;
    });
  }
  verificationHistory(runId:string):readonly VerificationHistoryEntry[]{
    return this.db.prepare('SELECT * FROM goal_verification_history WHERE run_id=? ORDER BY at ASC,rowid ASC').all(runId).map(r=>({
      id:String(r.id),
      subject:r.subject as 'task'|'run',
      subjectId:String(r.subject_id),
      runId:String(r.run_id),
      attemptId:nullable(r.attempt_id),
      verdict:String(r.verdict) as VerificationVerdict,
      decision:JSON.parse(String(r.decision_json)) as VerificationDecision,
      reason:String(r.reason),
      at:Number(r.at),
    }));
  }
  verificationStatus(runId:string){
    return this.db.prepare('SELECT subject,subject_id,attempt_id,state,reason,verdict,decision_json FROM goal_verifications WHERE run_id=? ORDER BY subject,subject_id').all(runId).map(r=>{
      const base={subject:r.subject as 'task'|'run',id:String(r.subject_id),state:String(r.state),reason:nullable(r.reason)};
      if(r.verdict==null&&r.decision_json==null)return base;
      return {
        ...base,
        attemptId:nullable(r.attempt_id),
        ...(r.verdict==null?{}:{verdict:String(r.verdict) as VerificationVerdict}),
        ...(r.decision_json==null?{}:{decision:JSON.parse(String(r.decision_json)) as VerificationDecision}),
      };
    });
  }
  resetForRecoveryInTransaction(subject:'task'|'run',id:string,now:number):void{
    safeTime(now);
    if(!tableExists(this.db,'goal_verifications'))return;
    this.db.prepare('DELETE FROM goal_verifications WHERE subject=? AND subject_id=?').run(subject,id);
  }
  wakeVerification(s:'task'|'run',id:string,now:number){
    safeTime(now);
    return this.db.prepare("UPDATE goal_verifications SET state='retry_wait',next_at=?,updated_at=? WHERE subject=? AND subject_id=? AND state='blocked'").run(now,now,s,id).changes===1;
  }
}
