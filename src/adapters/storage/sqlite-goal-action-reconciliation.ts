import type {DatabaseSync} from 'node:sqlite';
import type {GoalUnknownAction,GoalActionReconciliationPort} from '../../contracts/goal-action-reconciliation.js';
import type {GoalEffectProof} from '../../contracts/goal-authority-types.js';
export class SqliteGoalActionReconciliation implements GoalActionReconciliationPort{
  constructor(private readonly db:DatabaseSync,private readonly settle:(action:GoalUnknownAction,proof:GoalEffectProof,now:number)=>boolean){
    db.exec(`CREATE TABLE IF NOT EXISTS goal_action_reconciliation(action_id TEXT PRIMARY KEY REFERENCES goal_action_intents(id),checks INTEGER NOT NULL,next_at INTEGER NOT NULL,last_reason TEXT);`);
  }
  dueUnknown(now:number,limit:number):GoalUnknownAction[]{
    return this.db.prepare(`SELECT i.id,i.task_id,i.operation_json,a.attempt_id,w.worker_id,w.worker_revision
      FROM goal_action_intents i JOIN goal_action_attempts a ON a.action_id=i.id JOIN goal_attempts w ON w.id=a.attempt_id
      JOIN goal_tasks t ON t.id=i.task_id JOIN goal_runs r ON r.id=t.run_id LEFT JOIN goal_action_reconciliation q ON q.action_id=i.id
      WHERE i.state='unknown' AND a.state='unknown' AND a.rowid=(SELECT max(rowid) FROM goal_action_attempts WHERE action_id=i.id) AND w.stop_evidence IS NOT NULL
      AND t.state='waiting' AND t.blocker='effect_unverified' AND r.mode IN('running','cancelling') AND r.state='active' AND (q.action_id IS NULL OR q.next_at<=? OR r.mode='cancelling')
      ORDER BY coalesce(q.next_at,0),i.rowid LIMIT ?`).all(now,Math.max(1,Math.min(16,limit))).filter(r=>r.operation_json).map(r=>({id:String(r.id),taskId:String(r.task_id),attemptId:String(r.attempt_id),workerId:String(r.worker_id),workerRevision:String(r.worker_revision),operation:JSON.parse(String(r.operation_json))}));
  }
  currentFence(action:GoalUnknownAction){
    const row=this.db.prepare(`SELECT i.operation_json,r.control_revision,auth.revision AS auth_revision,
      (SELECT coalesce(max(seq),0) FROM goal_events WHERE type='runtime.emergency_stop') AS stop_epoch
      FROM goal_action_intents i JOIN goal_action_attempts a ON a.action_id=i.id JOIN goal_attempts w ON w.id=a.attempt_id
      JOIN goal_tasks t ON t.id=i.task_id JOIN goal_runs r ON r.id=t.run_id
      LEFT JOIN goal_authorizations auth ON auth.id=json_extract(r.definition_json,'$.authorizationRef')
      WHERE i.id=? AND i.task_id=? AND a.attempt_id=? AND w.worker_id=? AND w.worker_revision=? AND i.state='unknown' AND a.state='unknown'
      AND a.rowid=(SELECT max(rowid) FROM goal_action_attempts WHERE action_id=i.id) AND w.stop_evidence IS NOT NULL
      AND t.state='waiting' AND t.blocker='effect_unverified' AND r.mode IN('running','cancelling') AND r.state='active'
      AND (SELECT stopped FROM goal_runtime_switch WHERE singleton=1)=0 AND auth.revision IS NOT NULL`).get(action.id,action.taskId,action.attemptId,action.workerId,action.workerRevision);
    return row?.operation_json===JSON.stringify(action.operation)?JSON.stringify([row.control_revision,row.auth_revision,row.stop_epoch]):null;
  }
  reconcileResult(action:GoalUnknownAction,proof:GoalEffectProof,now:number){
    if(proof.state==='confirmed'||proof.state==='failed_safe'){
      if(this.settle(action,proof,now))return true;
    }
    const r=this.db.prepare('SELECT checks FROM goal_action_reconciliation WHERE action_id=?').get(action.id),checks=Number(r?.checks??0)+1;
    this.db.prepare(`INSERT INTO goal_action_reconciliation VALUES(?,?,?,?) ON CONFLICT(action_id) DO UPDATE SET checks=excluded.checks,next_at=excluded.next_at,last_reason=excluded.last_reason`).run(action.id,checks,now+Math.min(1800000,10000*2**Math.min(checks,8)),proof.evidenceRef.slice(0,500));
    const cancelling=this.db.prepare("SELECT 1 FROM goal_tasks t JOIN goal_runs r ON r.id=t.run_id WHERE t.id=? AND r.mode='cancelling' AND r.state IN('active','verifying')").get(action.taskId);
    if(cancelling&&proof.state==='unknown'){
      if(this.settle(action,proof,now))return true;
    }
    return false;
  }
}
