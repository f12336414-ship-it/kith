import type {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import type {GoalTriggerSpec} from '../../contracts/goal-runtime-types.js';
type Row=Record<string,unknown>;
type Mapping={state:'mapped'|'inactive'|'untranslated';reason:string;trigger?:GoalTriggerSpec};
const text=(value:unknown)=>typeof value==='string'?value:'';
export const LEGACY_INVENTORY_SCHEMA=`
CREATE TABLE goal_legacy_trigger_mappings(source_table TEXT NOT NULL,source_id TEXT NOT NULL,goal_id TEXT,disposition TEXT NOT NULL CHECK(disposition IN('mapped','inactive','untranslated')),reason TEXT NOT NULL,trigger_id TEXT,details_json TEXT NOT NULL,PRIMARY KEY(source_table,source_id));
CREATE INDEX goal_legacy_trigger_coverage ON goal_legacy_trigger_mappings(goal_id,disposition);
CREATE TABLE goal_legacy_links(source_table TEXT NOT NULL,source_id TEXT NOT NULL,goal_id TEXT NOT NULL,PRIMARY KEY(source_table,source_id,goal_id),FOREIGN KEY(source_table,source_id) REFERENCES goal_legacy_index(source_table,source_id),FOREIGN KEY(goal_id) REFERENCES goals(id));
CREATE INDEX goal_legacy_links_by_goal ON goal_legacy_links(goal_id,source_table,source_id);
CREATE TABLE goal_legacy_confirmed_effects(source_id TEXT PRIMARY KEY,platform TEXT,account TEXT,action_type TEXT,content_hash TEXT,target_key TEXT,external_id TEXT,external_url TEXT,scope_id TEXT,task_id TEXT);
`;
export function mapLegacyPlan(p:Row,owner:{autonomy:unknown}|null,available:boolean):Mapping{
  if(p.status==='disabled'||p.status==='paused')return {state:'inactive',reason:'originally_inactive'};
  if(!owner)return {state:'untranslated',reason:'owner_missing'};
  if(p.status!=='active')return {state:'untranslated',reason:'original_status_requires_review'};
  if(p.kind!=='scheduled_task')return {state:'untranslated',reason:'monitor_adapter_not_verified'};
  if(owner.autonomy==='manual')return {state:'untranslated',reason:'owner_was_manual_only'};
  if(!available)return {state:'untranslated',reason:'goal_trigger_limit'};
  const objective=text(p.target),start=Date.parse(text(p.next_run_at));
  if(!objective.trim()||objective.length>6000||!Number.isSafeInteger(start)||start<0)return {state:'untranslated',reason:'invalid_target_or_due_time'};
  const id='legacy-plan:'+createHash('sha256').update(String(p.id)).digest('hex').slice(0,32);
  const scheduleTimeZone=text(p.schedule_time_zone),scheduleLocalTime=text(p.schedule_local_time);
  if(scheduleLocalTime||scheduleTimeZone){
    if(!scheduleTimeZone||!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(scheduleLocalTime))return {state:'untranslated',reason:'invalid_local_schedule'};
    try{new Intl.DateTimeFormat('en-US',{timeZone:scheduleTimeZone});}catch{return {state:'untranslated',reason:'invalid_time_zone'};}
    return {state:'mapped',reason:'daily',trigger:{id,kind:'daily',startAt:start,scheduleTimeZone,scheduleLocalTime,overlap:'queue',objective}};
  }
  const seconds=Number(p.interval_sec);
  if(!Number.isSafeInteger(seconds)||seconds<60||seconds>2592000)return {state:'untranslated',reason:'unsupported_interval'};
  return {state:'mapped',reason:'interval',trigger:{id,kind:'interval',startAt:start,intervalMs:seconds*1000,overlap:'queue',objective}};
}
export function mapLegacySubscription(p:Row,owner:boolean):Mapping{
  if(p.enabled!==undefined&&p.enabled!==null&&Number(p.enabled)===0)return {state:'inactive',reason:'originally_disabled'};
  return {state:'untranslated',reason:owner?'event_source_filter_and_cursor_unverified':'owner_missing'};
}
/** Preserve the owner's real scheduler state, not the rehearsal's intentionally stopped switch. */
export function legacySchedulerControl(db:DatabaseSync):{state:'running'|'stopped'|'unknown';stopGeneration:number|null}{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduler_control'").get())return {state:'unknown',stopGeneration:null};
  if(Number(db.prepare("SELECT count(*) n FROM pragma_table_info('scheduler_control') WHERE name IN ('id','state','stop_generation')").get()!.n)!==3)return {state:'unknown',stopGeneration:null};
  const row=db.prepare('SELECT state,stop_generation FROM scheduler_control WHERE id=1').get();
  if((row?.state!=='running'&&row?.state!=='stopped')||!Number.isSafeInteger(row.stop_generation)||Number(row.stop_generation)<0)return {state:'unknown',stopGeneration:null};
  return {state:row.state,stopGeneration:Number(row.stop_generation)};
}
export function recordLegacyMapping(db:DatabaseSync,table:string,row:Row,goal:string|null,m:Mapping){
  const fields=table==='event_subscriptions'?['source','event_type','platform_key','platform','match_pattern','priority','enabled']:table==='monitor_plans'?['name','kind','platform','target','event_type','interval_sec','schedule_local_time','schedule_time_zone','next_run_at','priority','status']:['monitor','wait_for','wait_reason','wake_when'];
  const details=Object.fromEntries(fields.map(k=>[k,row[k]??null]));
  db.prepare('INSERT INTO goal_legacy_trigger_mappings VALUES(?,?,?,?,?,?,?)').run(table,String(row.id),goal,m.state,m.reason,m.trigger?.id??null,JSON.stringify(details));
}
/** An empty task queue is not proof of quiescence: the legacy scheduler durably ingests before dispatch. */
export function outstandingLegacyWork(db:DatabaseSync){
  const count=(table:string,where:string)=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
    ?Number(db.prepare('SELECT COUNT(*) n FROM '+table+' WHERE '+where).get()!.n):0;
  const column=(table:string,key:string)=>!!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table,key);
  return {activeLegacyTasks:count('tasks',"status IN ('queued','running','waiting_approval','needs_human_check')"),
    pendingExternalActions:count('external_actions',"status IN ('reserved','uncertain')"),
    openWorkerRuns:count('worker_runs','finished_at IS NULL'),
    pendingEventInbox:count('event_inbox',"status IS NULL OR status NOT IN ('verified','deduplicated','failed')"),
    pendingWorkstreamActions:count('workstream_actions','payload_json IS NOT NULL'),
    undeliveredTaskReceipts:count('pending_task_deliveries','1'),
    unappliedWorkReceipts:column('workstream_runs','applied')?count('workstream_runs','applied=0'):0,
    pendingNotices:count('notice_deliveries','1'),
    pendingDiscoveryDeliveries:count('discovery_deliveries',"status IN ('pending','reserved')"+(column('discovery_deliveries','decision_status')?" OR decision_status IN ('awaiting_review','script_ready')":'')),
    unresolvedMemoryOutbox:count('memory_outbox',"status IS NULL OR status<>'acked'")};
}
export function recordLegacyEffect(db:DatabaseSync,row:Row){
  const exact=(k:string)=>typeof row[k]==='string'?row[k] as string:null;
  db.prepare('INSERT INTO goal_legacy_confirmed_effects VALUES(?,?,?,?,?,?,?,?,?,?)').run(String(row.id),exact('platform'),exact('account'),exact('action_type'),exact('content_hash'),exact('target_key'),exact('external_id'),exact('external_url'),exact('scope_id'),exact('task_id'));
}
