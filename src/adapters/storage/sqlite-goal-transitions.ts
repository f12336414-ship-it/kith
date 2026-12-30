import type {DatabaseSync} from 'node:sqlite';
import type {GoalTaskEvent,GoalTaskReducer,GoalTaskSnapshot} from '../../contracts/goal-runtime-types.js';
import {getRun,listTasks} from './sqlite-goal-rows.js';
export class SqliteGoalTransitions{
  constructor(private readonly db:DatabaseSync,private readonly reduce:GoalTaskReducer){}
  event(at:number,runId:string|null,id:string,type:string,detail:unknown={}){
    this.db.prepare('INSERT INTO goal_events(at,run_id,subject_id,type,detail_json) VALUES(?,?,?,?,?)').run(at,runId,id,type,JSON.stringify(detail));
  }
  apply(t:GoalTaskSnapshot,e:GoalTaskEvent,now:number){
    const n=this.reduce(t,e);
    const changes=this.db.prepare(`UPDATE goal_tasks SET state=?,blocker=?,accepted_evidence=?,attempt_count=?,failed_attempts=?,
      recovery_count=?,recovery_mode=?,repair_feedback=?,repair_capabilities_json=?,repair_issues_json=?,progress_fingerprint=?,last_recovery_key=?
      WHERE id=? AND state=? AND attempt_count=?`)
      .run(
        n.state,
        n.blocker,
        n.acceptedEvidence,
        n.attemptCount,
        n.failedAttempts,
        n.recoveryCount??0,
        n.recoveryMode??null,
        n.repairFeedback??null,
        n.repairCapabilities?JSON.stringify(n.repairCapabilities):null,
        n.repairIssues?JSON.stringify(n.repairIssues):null,
        n.progressFingerprint??null,
        n.lastRecoveryKey??null,
        t.id,
        t.state,
        t.attemptCount,
      ).changes;
    if(changes!==1)throw Error('Concurrent task transition');
    this.event(now,t.runId,t.id,'task.'+e.type,{state:n.state,blocker:n.blocker});
    return n;
  }
  converge(runId:string,now:number){
    const run=getRun(this.db,runId);
    if(!run||!['active','verifying'].includes(run.state))return;
    for(;;){
      const tasks=listTasks(this.db,runId),byKey=new Map(tasks.map(t=>[t.key,t]));
      let changed=false;
      for(const t of tasks){
        if(t.state!=='waiting'||t.blocker!=='dependencies')continue;
        const deps=t.dependsOn.map(k=>byKey.get(k));
        if(deps.some(d=>!d||['failed','cancelled'].includes(d.state))){this.apply(t,{type:'dependency_failed'},now);changed=true;}
        else if(deps.every(d=>d?.state==='succeeded')){this.apply(t,{type:'dependencies_ready'},now);changed=true;}
      }
      if(!changed)break;
    }
    const tasks=listTasks(this.db,runId);
    if(tasks.some(t=>!['succeeded','failed','cancelled'].includes(t.state)))return;
    const state=run.mode==='cancelling'?'cancelled':tasks.every(t=>t.state==='succeeded')?'verifying':'failed';
    if(run.state!==state){
      this.db.prepare('UPDATE goal_runs SET state=? WHERE id=?').run(state,runId);
      this.event(now,runId,runId,'run.'+state);
      if(state==='failed'||state==='cancelled')this.finishOnce(run.goalId);
    }
  }
  finishOnce(goalId:string){
    this.db.prepare("UPDATE goals SET state='completed' WHERE id=? AND json_extract(definition_json,'$.kind')='once' AND state<>'archived'").run(goalId);
  }
}
