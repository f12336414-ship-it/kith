import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {capabilityInGoalScope,scopeGoalForTrigger,type GoalDefinition,type GoalTaskSpec} from '../../contracts/goal-runtime-types.js';
import {getGoal,getRun,goalRow,occurrenceRow,runRow,safeTime} from './sqlite-goal-rows.js';
import type {SqliteGoalTransitions} from './sqlite-goal-transitions.js';
export class SqliteGoalPlans{
  constructor(private readonly db:DatabaseSync,private readonly transitions:SqliteGoalTransitions){
    db.exec('CREATE TABLE IF NOT EXISTS goal_pending_schedule_revisions(goal_id TEXT PRIMARY KEY REFERENCES goals(id),expected_revision INTEGER NOT NULL,definition_json TEXT NOT NULL,requested_at INTEGER NOT NULL)');
  }
  create(g:GoalDefinition){
    const definition=JSON.stringify(g);
    this.db.prepare("INSERT INTO goals VALUES(?,1,?,'active')").run(g.id,definition);
    this.db.prepare('INSERT INTO goal_revisions VALUES(?,1,?)').run(g.id,definition);
  }
  revise(g:GoalDefinition,version:number):number|null{
    const prior=getGoal(this.db,g.id);
    if(!prior||prior.revision!==version||!['active','paused'].includes(prior.state)||prior.definition.kind!==g.kind)return null;
    const n=version+1,definition=JSON.stringify(g);
    this.db.prepare('INSERT INTO goal_revisions VALUES(?,?,?)').run(g.id,n,definition);
    this.db.prepare('UPDATE goals SET revision=?,definition_json=? WHERE id=?').run(n,definition,g.id);
    this.db.prepare("UPDATE goal_occurrences SET state='skipped',reason='goal_revised',lease_token=NULL,lease_until=NULL WHERE goal_id=? AND state IN ('queued','planning','blocked')").run(g.id);
    return n;
  }
  requestSchedule(g:GoalDefinition,revision:number,now:number){
    safeTime(now);
    const prior=getGoal(this.db,g.id);
    if(!prior||prior.revision!==revision||prior.definition.kind!=='recurring'||!['active','paused'].includes(prior.state))return false;
    const {triggerSpec:_,...other}=g,{triggerSpec:__,...old}=prior.definition;
    if(JSON.stringify(other)!==JSON.stringify(old))return false;
    this.db.prepare(`INSERT INTO goal_pending_schedule_revisions VALUES(?,?,?,?)
      ON CONFLICT(goal_id) DO UPDATE SET expected_revision=excluded.expected_revision,definition_json=excluded.definition_json,requested_at=excluded.requested_at`).run(g.id,revision,JSON.stringify(g),now);
    this.transitions.event(now,null,g.id,'goal.schedule_revision_requested');
    return true;
  }
  pendingSchedule(id:string){
    const row=this.db.prepare('SELECT * FROM goal_pending_schedule_revisions WHERE goal_id=?').get(id);
    return row?{revision:Number(row.expected_revision),definition:JSON.parse(String(row.definition_json)) as GoalDefinition,at:Number(row.requested_at)}:null;
  }
  schedulesReady(){
    return this.db.prepare(`SELECT goal_id FROM goal_pending_schedule_revisions p WHERE NOT EXISTS(
      SELECT 1 FROM goal_runs r WHERE r.goal_id=p.goal_id AND r.state IN('active','verifying')) ORDER BY requested_at LIMIT 32`).all().map(r=>String(r.goal_id));
  }
  clearSchedule(id:string){this.db.prepare('DELETE FROM goal_pending_schedule_revisions WHERE goal_id=?').run(id);}
  pause(id:string,paused:boolean,revision:number,now:number){
    safeTime(now);
    const r=getGoal(this.db,id);
    if(!r||r.revision!==revision||!['active','paused'].includes(r.state))return false;
    this.db.prepare('UPDATE goals SET state=? WHERE id=?').run(paused?'paused':'active',id);
    this.transitions.event(now,null,id,paused?'goal.paused':'goal.resumed');
    if(!paused&&r.definition.kind==='once'){
      const hasOcc=!!this.db.prepare("SELECT 1 FROM goal_occurrences WHERE goal_id=? AND state<>'skipped'").get(id);
      const hasRun=!!this.db.prepare('SELECT 1 FROM goal_runs WHERE goal_id=?').get(id);
      if(!hasOcc&&!hasRun)this.enqueue(id,'initial','manual',now);
    }
    return true;
  }
  list(){return this.db.prepare('SELECT * FROM goals ORDER BY rowid DESC').all().map(goalRow);}
  enqueue(id:string,key:string,triggerId:string,at:number){
    safeTime(at);
    if(!key.trim()||key.length>256||!triggerId.trim()||triggerId.length>128)throw Error('Invalid occurrence');
    const existing=this.db.prepare('SELECT * FROM goal_occurrences WHERE goal_id=? AND trigger_key=?').get(id,key);
    if(existing)return occurrenceRow(existing);
    const goal=getGoal(this.db,id);
    if(!goal||goal.state!=='active')return null;
    const trigger=goal.definition.triggerSpec?.find(t=>t.id===triggerId);
    if(goal.definition.kind==='once'&&triggerId!=='manual'||goal.definition.kind==='recurring'&&!trigger)return null;
    if(goal.definition.kind==='once'&&this.db.prepare("SELECT 1 FROM goal_occurrences WHERE goal_id=? AND state<>'skipped'").get(id))return null;
    const STALE_PLAN_REASONS="('goal_plan_failed','goal_plan_timeout','goal_plan_output_invalid','goal_plan_requires_input','goal_provider_quota_or_transient')";
    if(goal.definition.kind==='recurring'&&trigger?.overlap==='skip'){
      const hasActiveRun=!!this.db.prepare("SELECT 1 FROM goal_runs WHERE goal_id=? AND state IN ('active','verifying')").get(id);
      const hasPendingOrWait=!!this.db.prepare(`SELECT 1 FROM goal_occurrences WHERE goal_id=? AND (state IN ('queued','planning') OR (state='blocked' AND (reason IS NULL OR reason NOT IN ${STALE_PLAN_REASONS})))`).get(id);
      if(!hasActiveRun&&!hasPendingOrWait){
        this.db.prepare(`UPDATE goal_occurrences SET state='skipped',reason=reason||':superseded',lease_token=NULL,lease_until=NULL WHERE goal_id=? AND state='blocked' AND reason IN ${STALE_PLAN_REASONS}`).run(id);
      }
    }
    const busy=trigger?.overlap==='skip'&&(this.db.prepare("SELECT 1 FROM goal_runs WHERE goal_id=? AND state IN ('active','verifying')").get(id)||this.db.prepare("SELECT 1 FROM goal_occurrences WHERE goal_id=? AND state IN ('queued','planning','blocked')").get(id));
    this.db.prepare('INSERT INTO goal_occurrences(goal_id,goal_revision,trigger_key,trigger_id,at,state,reason) VALUES(?,?,?,?,?,?,?)').run(id,goal.revision,key,triggerId,at,busy?'skipped':'queued',busy?'overlap':null);
    this.transitions.event(at,null,id,busy?'occurrence.skipped':'occurrence.queued',{key});
    return occurrenceRow(this.db.prepare('SELECT * FROM goal_occurrences WHERE goal_id=? AND trigger_key=?').get(id,key)!);
  }
  occurrences(limit:number){return this.db.prepare("SELECT * FROM goal_occurrences WHERE state IN ('queued','planning','blocked') ORDER BY at,rowid LIMIT ?").all(Math.max(1,Math.min(200,limit))).map(occurrenceRow);}
  start(id:string,key:string,tasks:readonly GoalTaskSpec[],now:number){
    safeTime(now);
    const previous=this.db.prepare('SELECT * FROM goal_runs WHERE goal_id=? AND trigger_key=?').get(id,key);
    if(previous)return runRow(previous);
    const goal=getGoal(this.db,id);
    if(!goal||goal.state!=='active')throw Error('Goal not active');
    if(goal.definition.kind==='once'&&this.db.prepare('SELECT 1 FROM goal_runs WHERE goal_id=?').get(id))throw Error('One-time Goal already has a run');
    let occurrence=this.db.prepare('SELECT * FROM goal_occurrences WHERE goal_id=? AND trigger_key=?').get(id,key);
    if(!occurrence){
      const triggerId=goal.definition.kind==='once'?'manual':goal.definition.triggerSpec?.find(t=>t.kind==='manual')?.id??goal.definition.triggerSpec?.[0]?.id;
      if(!triggerId||!this.enqueue(id,key,triggerId,now))throw Error('Occurrence not admitted');
      occurrence=this.db.prepare('SELECT * FROM goal_occurrences WHERE goal_id=? AND trigger_key=?').get(id,key);
    }
    if(!occurrence||occurrence.goal_revision!==goal.revision||!['queued','planning','blocked'].includes(String(occurrence.state)))throw Error('Stale or skipped occurrence');
    const definition=scopeGoalForTrigger(goal.definition,String(occurrence.trigger_id));
    if(tasks.some(t=>t.capabilities.some(c=>!capabilityInGoalScope(definition,c))))throw Error('Run plan exceeds trigger capability scope');
    if(definition.requiredCapabilities?.some(c=>!tasks.some(t=>t.capabilities.includes(c))))throw Error('Run plan lacks trigger capability');
    const runId=randomUUID();
    this.db.prepare("INSERT INTO goal_runs VALUES(?,?,?,?,?,'active','running',1,NULL,?)").run(runId,id,goal.revision,key,JSON.stringify(definition),now);
    for(const task of tasks)this.db.prepare('INSERT INTO goal_tasks(id,run_id,task_key,spec_json,state,blocker) VALUES(?,?,?,?,?,?)')
      .run(randomUUID(),runId,task.key,JSON.stringify(task),task.dependsOn.length?'waiting':'ready',task.dependsOn.length?'dependencies':null);
    this.db.prepare("UPDATE goal_occurrences SET state='dispatched',reason=NULL,lease_token=NULL,lease_until=NULL WHERE goal_id=? AND trigger_key=?").run(id,key);
    this.transitions.event(now,runId,runId,'run.created',{key});
    return getRun(this.db,runId)!;
  }
}
