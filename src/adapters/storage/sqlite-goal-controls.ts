import type {DatabaseSync} from 'node:sqlite';
import {getGoal,getRun,listAttempts,listTasks,safeTime} from './sqlite-goal-rows.js';
import {tableExists} from './sqlite-goal-schema.js';
import type {SqliteGoalAttempts} from './sqlite-goal-attempts.js';
import type {SqliteGoalTransitions} from './sqlite-goal-transitions.js';
export class SqliteGoalControls{
  constructor(private readonly db:DatabaseSync,private readonly transitions:SqliteGoalTransitions,private readonly execution:SqliteGoalAttempts,private readonly stopped:()=>boolean){}
  run(id:string,mode:'running'|'paused'|'cancelling',revision:number,now:number){
    safeTime(now);
    const run=getRun(this.db,id);
    if(!run||!['active','verifying'].includes(run.state)||run.controlRevision!==revision||mode==='running'&&this.stopped()||!['running','paused','cancelling'].includes(mode))return false;
    if(run.mode==='cancelling'){
      if(mode!=='cancelling')return false;
      let cancelledAny=false;
      for(const task of listTasks(this.db,id)){
        const a=listAttempts(this.db,task.id).at(-1);
        if(a&&!a.stopEvidence){
          if(a.state==='running')this.execution.interrupt(a.id,a.leaseToken,now,true);
          continue;
        }
        if(['ready','waiting','verifying'].includes(task.state)&&task.blocker!=='execution_stopping'){
          this.transitions.apply(task,{type:'cancelled',allowUnverifiedEffect:task.blocker==='effect_unverified'},now);
          cancelledAny=true;
        }
      }
      if(!cancelledAny)return false;
      this.db.prepare('UPDATE goal_runs SET control_revision=control_revision+1 WHERE id=?').run(id);
      this.transitions.event(now,id,id,'run.control',{mode:'cancelling',forcedUnverified:true});
      this.transitions.converge(id,now);
      return true;
    }
    this.db.prepare('UPDATE goal_runs SET mode=?,control_revision=control_revision+1 WHERE id=?').run(mode,id);
    this.transitions.event(now,id,id,'run.control',{mode});
    if(mode!=='running'){
      for(const task of listTasks(this.db,id)){
        const a=listAttempts(this.db,task.id).at(-1);
        if(a&&!a.stopEvidence){if(a.state==='running')this.execution.interrupt(a.id,a.leaseToken,now,true);}
        else if(mode==='cancelling'&&['ready','waiting','verifying'].includes(task.state)&&!['effect_unverified','execution_stopping'].includes(task.blocker??''))this.transitions.apply(task,{type:'cancelled'},now);
      }
      if(mode==='cancelling'&&tableExists(this.db,'goal_action_reconciliation')){
        this.db.prepare('UPDATE goal_action_reconciliation SET next_at=? WHERE action_id IN (SELECT i.id FROM goal_action_intents i JOIN goal_tasks t ON t.id=i.task_id WHERE t.run_id=?)').run(now,id);
      }
      this.transitions.converge(id,now);
    }
    return true;
  }
  archive(id:string,revision:number,now:number){
    safeTime(now);
    const goal=getGoal(this.db,id);
    if(!goal||goal.revision!==revision||goal.state==='archived')return false;
    this.db.prepare("UPDATE goals SET state='archived' WHERE id=?").run(id);
    this.db.prepare('DELETE FROM goal_pending_schedule_revisions WHERE goal_id=?').run(id);
    this.db.prepare("UPDATE goal_occurrences SET state='skipped',reason='goal_archived',lease_token=NULL,lease_until=NULL WHERE goal_id=? AND state IN ('queued','planning','blocked')").run(id);
    for(const row of this.db.prepare("SELECT id,control_revision,mode FROM goal_runs WHERE goal_id=? AND state IN ('active','verifying')").all(id)){
      if(row.mode!=='cancelling'&&!this.run(String(row.id),'cancelling',Number(row.control_revision),now))throw Error('Goal archive Run cancellation conflict');
    }
    this.transitions.event(now,null,id,'goal.archived');
    return true;
  }
}
