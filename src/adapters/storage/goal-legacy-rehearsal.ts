import {DatabaseSync,backup} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {chmodSync,createReadStream,mkdirSync,realpathSync,lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {openGoalDatabase} from './sqlite-goal-database.js';
import {SqliteGoalKernel} from './sqlite-goal-kernel.js';
import {SqliteGoalChat} from './sqlite-goal-chat.js';
import type {GoalDefinition,GoalTaskReducer,GoalTriggerSpec} from '../../contracts/goal-runtime-types.js';

const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const bounded=(s:unknown,n:number)=>String(s??'').trim().slice(0,n);
const validSlug=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const tables=['workstreams','workstream_runs','missions','mission_nodes','tasks','approvals','external_actions','worker_profiles','worker_runs','messages','monitor_plans','event_subscriptions','event_inbox','memory_outbox','lessons'] as const;
function has(db:DatabaseSync,table:string){return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
function rows(db:DatabaseSync,table:typeof tables[number]){return has(db,table)?db.prepare('SELECT * FROM '+table+' ORDER BY rowid').iterate():[];}
async function fileHash(file:string){const hash=createHash('sha256');
  for await(const x of createReadStream(file))hash.update(x);
  return hash.digest('hex');}
function inspect(db:DatabaseSync){return Object.fromEntries(tables.map(t=>[t,has(db,t)?Number(db.prepare('SELECT count(*) n FROM '+t).get()!.n):0]));}
function projectSource(dir:string|undefined,slug:string){
  if(!dir||!validSlug.test(slug))return null;
  try{
    const path=join(dir,slug+'.md'),stat=lstatSync(path);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>2*1024*1024)return null;
    return readFileSync(path,'utf8');
  }catch{return null;}
}
/** Rehearsal creates a brand-new directory, immutable legacy backup and a paused candidate. No source writes, no live execution. */
export async function rehearseLegacyGoals(input:{legacyDb:string;destination:string;projectsDir?:string},reducer:GoalTaskReducer){
  const source=realpathSync(input.legacyDb),destination=resolve(input.destination);
  mkdirSync(destination,{mode:0o700});
  const sourceDb=new DatabaseSync(source,{readOnly:true}),snapshot=join(destination,'legacy-backup.db'),candidate=join(destination,'kith.db');
  try{
    if(!has(sourceDb,'workstreams')||!has(sourceDb,'tasks'))throw Error('Not a supported legacy Kith database');
    await backup(sourceDb,snapshot);
  }finally{sourceDb.close();}
  chmodSync(snapshot,0o600);
  const sourceHash=await fileHash(snapshot),legacy=new DatabaseSync(snapshot,{readOnly:true}),db=openGoalDatabase(candidate);
  chmodSync(candidate,0o600);
  try{
    const kernel=new SqliteGoalKernel(db,reducer);
    db.exec("UPDATE goal_runtime_identity SET mode='rehearsal' WHERE singleton=1; UPDATE goal_runtime_switch SET stopped=1 WHERE singleton=1;");
    new SqliteGoalChat(db);
    db.exec(`CREATE TABLE goal_legacy_index(source_table TEXT NOT NULL,source_id TEXT NOT NULL,goal_id TEXT,original_state TEXT,title TEXT,PRIMARY KEY(source_table,source_id));
      CREATE TABLE goal_legacy_task_receipts(task_id TEXT PRIMARY KEY,receipt_preview TEXT NOT NULL,created_at TEXT,updated_at TEXT);
      CREATE TABLE goal_legacy_work_config(goal_id TEXT PRIMARY KEY,metadata_json TEXT NOT NULL);
      CREATE TABLE goal_legacy_manifest(id INTEGER PRIMARY KEY CHECK(id=1),source_hash TEXT NOT NULL,summary_json TEXT NOT NULL);`);
    const counts=inspect(legacy),mapped=new Map<string,string>(),warnings:string[]=[];
    mkdirSync(join(destination,'legacy-projects'),{mode:0o700});
    function save(table:string,id:string,goalId:string|null,state:unknown,title:unknown){
      db.prepare('INSERT INTO goal_legacy_index VALUES(?,?,?,?,?)').run(table,id,goalId,bounded(state,128),bounded(title,200));
    }
    function create(table:'workstreams'|'missions',id:string,title:string,objective:string,body:string|null,original:unknown,triggers?:readonly GoalTriggerSpec[]){
      const goalId='legacy:'+digest(table+':'+id),definition:GoalDefinition={id:goalId,kind:table==='workstreams'?'recurring':'once',title:bounded(title,200)||id.slice(0,200),objective:bounded(objective,6000)||'原始目标需核实',
        acceptance:['原目标及验收条件需核实；历史记录不视为新执行证明'],constraints:['迁移后默认暂停；不得自动重放或沿用旧授权。'],
        requiredCapabilities:['capability.unresolved'],authorizationRef:'legacy-review:'+goalId,triggerSpec:table==='workstreams'?(triggers??[{id:'manual',kind:'manual',overlap:'skip'}]):null};
      db.exec('BEGIN IMMEDIATE');
      try{
        db.prepare("INSERT INTO goals VALUES(?,1,?,'paused')").run(goalId,JSON.stringify(definition));
        db.prepare('INSERT INTO goal_revisions VALUES(?,1,?)').run(goalId,JSON.stringify(definition));
        save(table,id,goalId,original,title);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
      if(body!==null)writeFileSync(join(destination,'legacy-projects',digest(id)+'.md'),body,{mode:0o600,flag:'wx'});
      mapped.set(table+':'+id,goalId);
      return goalId;
    }
    const plans=Array.from(rows(legacy,'monitor_plans'));
    const taskGoals=new Map<string,string>();
    for(const row of rows(legacy,'workstreams')){
      const slug=String(row.slug),body=projectSource(input.projectsDir,slug),mine=plans.filter(p=>p.slug===slug);
      if(body===null)warnings.push('Workstream project document unavailable: '+slug);
      const triggers:GoalTriggerSpec[]=[{id:'manual',kind:'manual',overlap:'skip'}];
      for(const p of mine.filter(p=>p.kind==='scheduled_task'&&p.status==='active').slice(0,15)){
        const id='legacy-plan:'+digest(String(p.id)).slice(0,32),start=Date.parse(String(p.next_run_at)),objective=bounded(p.target,6000);
        if(!objective||!Number.isSafeInteger(start)||start<0)continue;
        const zone=String(p.schedule_time_zone??''),local=String(p.schedule_local_time??'');
        if(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(local)&&zone){
          try{new Intl.DateTimeFormat('en-US',{timeZone:zone});triggers.push({id,kind:'daily',startAt:start,scheduleTimeZone:zone,scheduleLocalTime:local,overlap:'skip',objective});}catch{}
        }else if(Number.isSafeInteger(Number(p.interval_sec))&&Number(p.interval_sec)>=60&&Number(p.interval_sec)<=2592000)triggers.push({id,kind:'interval',startAt:start,intervalMs:Number(p.interval_sec)*1000,overlap:'skip',objective});
      }
      const goalId=create('workstreams',slug,String(row.title),body??String(row.title),body,row.status,triggers);
      const metadata={cadence:bounded(row.cadence,400),autonomy:bounded(row.autonomy,40),platforms:bounded(row.platforms_json,2000),browserProfile:bounded(row.browser_profile,200),skillIds:bounded(row.skill_ids_json,2000),plans:mine.slice(0,32).map(p=>({id:bounded(p.id,128),name:bounded(p.name,200),kind:bounded(p.kind,128),target:bounded(p.target,6000),status:bounded(p.status,40),eventType:bounded(p.event_type,128),intervalSec:Number(p.interval_sec??0),scheduleLocalTime:p.schedule_local_time??null,scheduleTimeZone:p.schedule_time_zone??null,nextRunAt:p.next_run_at??null}))};
      db.prepare('INSERT INTO goal_legacy_work_config VALUES(?,?)').run(goalId,JSON.stringify(metadata));
    }
    for(const row of rows(legacy,'missions'))create('missions',String(row.id),String(row.title),String(row.goal),null,row.status);
    for(const row of rows(legacy,'workstream_runs')){
      const goalId=mapped.get('workstreams:'+String(row.workstream_slug))??null;
      if(goalId&&row.task_id!==undefined)taskGoals.set(String(row.task_id),goalId);
      save('workstream_runs',String(row.workstream_slug)+':'+String(row.task_id),goalId,row.created_at,'历史执行');
    }
    for(const row of rows(legacy,'mission_nodes')){
      const goalId=mapped.get('missions:'+String(row.mission_id))??null;
      if(goalId&&row.task_id)taskGoals.set(String(row.task_id),goalId);
      if(row.id!==undefined)save('mission_nodes',String(row.id),goalId,row.status,row.title);
    }
    let importedMessages=0;
    for(const row of rows(legacy,'messages')){
      const id=String(row.id),scope=String(row.scope_id??'main'),at=Date.parse(String(row.created_at));
      if(scope==='main'&&['user','assistant'].includes(String(row.role))&&Number.isFinite(at)&&at>=0&&typeof row.content==='string'){
        db.prepare('INSERT INTO goal_chat_messages VALUES(?,?,?,?)').run('legacy:'+digest(id),String(row.role),row.content,at);
        importedMessages++;
      }
      save('messages',id,null,scope,row.role);
    }
    for(const table of ['tasks','approvals','external_actions','worker_profiles','worker_runs','monitor_plans','event_subscriptions','event_inbox','memory_outbox','lessons'] as const){
      for(const row of rows(legacy,table)){
        if(row.id===undefined)continue;
        const goalId=table==='tasks'?taskGoals.get(String(row.id))??null:table==='monitor_plans'?mapped.get('workstreams:'+String(row.slug))??null:taskGoals.get(String(row.task_id))??mapped.get('workstreams:'+String(row.target_slug??row.slug))??null;
        save(table,String(row.id),goalId,row.status??row.state,row.title??row.name);
        if(table==='tasks'&&typeof row.receipt_json==='string'&&row.receipt_json.trim())db.prepare('INSERT INTO goal_legacy_task_receipts VALUES(?,?,?,?)').run(String(row.id),bounded(row.receipt_json,12000),bounded(row.created_at,64),bounded(row.updated_at,64));
      }
    }
    const summary={legacySnapshotSha256:sourceHash,legacyCounts:counts,pausedGoals:mapped.size,importedMainMessages:importedMessages,warnings,
      pendingExternalActions:has(legacy,'external_actions')?Number(legacy.prepare("SELECT count(*) n FROM external_actions WHERE status IN ('reserved','uncertain')").get()!.n):0,
      activeLegacyTasks:Number(legacy.prepare("SELECT count(*) n FROM tasks WHERE status IN ('queued','running','waiting_approval','needs_human_check')").get()!.n),
      activated:false,sourceUntouched:true};
    db.prepare('INSERT INTO goal_legacy_manifest VALUES(1,?,?)').run(sourceHash,JSON.stringify(summary));
    if(kernel.listGoals().some(g=>g.state!=='paused')||db.prepare('SELECT 1 FROM goal_attempts').get()||db.prepare('SELECT 1 FROM goal_occurrences').get())throw Error('Migration rehearsal unexpectedly executable');
    writeFileSync(join(destination,'migration-report.json'),JSON.stringify(summary,null,2)+'\n',{mode:0o600,flag:'wx'});
    return summary;
  }finally{legacy.close();db.close();}
}
