import {DatabaseSync,backup} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {chmodSync,createReadStream,mkdirSync,realpathSync,lstatSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve,sep} from 'node:path';
import {openGoalDatabase} from './sqlite-goal-database.js';
import {SqliteGoalKernel} from './sqlite-goal-kernel.js';
import {SqliteGoalChat} from './sqlite-goal-chat.js';
import {databaseContentFingerprint} from './goal-migration-fingerprint.js';
import {LEGACY_INVENTORY_SCHEMA,mapLegacyPlan,mapLegacySubscription,legacySchedulerControl,outstandingLegacyWork,recordLegacyEffect,recordLegacyMapping} from './goal-legacy-inventory.js';
import {LEGACY_SOURCES_SCHEMA,historicalMessageText,readArchivedHistory,recordLegacyTaskKey,verifyReceiptArtifact} from './goal-legacy-sources.js';
import {workstreamScopeId} from '../../contracts/context-types.js';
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
function projectSource(dir:string|undefined,slug:string,workspaceRoot?:string){
  if(!dir||!validSlug.test(slug))return null;
  try{
    if(lstatSync(dir).isSymbolicLink()||workspaceRoot&&!realpathSync(dir).startsWith(workspaceRoot+sep))return null;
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
      CREATE TABLE goal_legacy_work_messages(message_id TEXT PRIMARY KEY,goal_id TEXT NOT NULL REFERENCES goals(id),role TEXT NOT NULL CHECK(role IN ('user','assistant')),created_at TEXT,created_at_ms INTEGER,body_text TEXT NOT NULL,source_month TEXT);
      CREATE INDEX goal_legacy_work_message_scope ON goal_legacy_work_messages(goal_id,created_at_ms);
      CREATE TABLE goal_legacy_work_config(goal_id TEXT PRIMARY KEY,metadata_json TEXT NOT NULL);
      CREATE TABLE goal_legacy_project_sources(goal_id TEXT PRIMARY KEY REFERENCES goals(id),source_sha256 TEXT NOT NULL,source_text TEXT NOT NULL);
      CREATE TABLE goal_legacy_manifest(id INTEGER PRIMARY KEY CHECK(id=1),source_hash TEXT NOT NULL,summary_json TEXT NOT NULL);`);
    db.exec(LEGACY_INVENTORY_SCHEMA+LEGACY_SOURCES_SCHEMA);
    const counts=inspect(legacy),mapped=new Map<string,string>(),warnings:string[]=[];
    mkdirSync(join(destination,'legacy-projects'),{mode:0o700});
    function save(table:string,id:string,owner:string|null|Set<string>,state:unknown,title:unknown){
      const owners=owner instanceof Set?[...owner]:owner?[owner]:[];
      db.prepare('INSERT INTO goal_legacy_index VALUES(?,?,?,?,?)').run(table,id,owners[0]??null,bounded(state,128),bounded(title,200));
      for(const goalId of owners)db.prepare('INSERT INTO goal_legacy_links VALUES(?,?,?)').run(table,id,goalId);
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
      if(body!==null){
        db.prepare('INSERT INTO goal_legacy_project_sources VALUES(?,?,?)').run(goalId,digest(body),body);
        writeFileSync(join(destination,'legacy-projects',digest(id)+'.md'),body,{mode:0o600,flag:'wx'});
      }
      mapped.set(table+':'+id,goalId);
      return goalId;
    }
    const plans=Array.from(rows(legacy,'monitor_plans')),bySlug=new Map<string,typeof plans>();
    for(const plan of plans){
      const slug=String(plan.slug),group=bySlug.get(slug)??[];
      group.push(plan);bySlug.set(slug,group);
    }
    const taskGoals=new Map<string,Set<string>>(),scopeCounts=new Map<string,number>();
    for(const ws of rows(legacy,'workstreams')){
      const scope=workstreamScopeId(String(ws.slug));
      if(scope!=='main')scopeCounts.set(scope,(scopeCounts.get(scope)??0)+1);
    }
    function bindTask(id:string,goalId:string){
      const goals=taskGoals.get(id)??new Set<string>();
      goals.add(goalId);taskGoals.set(id,goals);
    }
    for(const row of rows(legacy,'workstreams')){
      const slug=String(row.slug),body=projectSource(input.projectsDir??join(dirname(source),'memory','projects'),slug,input.projectsDir?undefined:dirname(source)),mine=bySlug.get(slug)??[];
      if(body===null)warnings.push('Workstream project document unavailable: '+slug);
      const triggers:GoalTriggerSpec[]=[{id:'manual',kind:'manual',overlap:'skip'}];
      const resolutions=mine.map(p=>{
        const result=mapLegacyPlan(p,{autonomy:row.autonomy},triggers.length<16);
        if(result.trigger)triggers.push(result.trigger);
        return {p,result};
      });
      const goalId=create('workstreams',slug,String(row.title),body??String(row.title),body,row.status,triggers);
      for(const {p,result} of resolutions)recordLegacyMapping(db,'monitor_plans',p,goalId,result);
      if(row.monitor||['signal','time','monitor','circuit_open','capability'].includes(String(row.wait_for)))recordLegacyMapping(db,'workstream_guard',{...row,id:slug},goalId,{state:'untranslated',reason:'legacy_wait_or_embedded_monitor_requires_review'});
      const objectiveEvidence=body!==null?(body.trim().length>0&&body.trim().length<=6000?'project_snapshot':'requires_bounded_review'):triggers.length>1?'exact_scheduled_objectives':'missing';
      const metadata={objectiveEvidence,legacyWorkId:bounded(row.work_id,200),originalBodyRevision:bounded(row.body_revision,200),waitFor:bounded(row.wait_for,128),waitReason:bounded(row.wait_reason,600),cadence:bounded(row.cadence,400),autonomy:bounded(row.autonomy,40),platforms:bounded(row.platforms_json,2000),browserProfile:bounded(row.browser_profile,200),skillIds:bounded(row.skill_ids_json,2000),plans:mine.slice(0,32).map(p=>({id:bounded(p.id,128),name:bounded(p.name,200),kind:bounded(p.kind,128),target:bounded(p.target,6000),status:bounded(p.status,40),eventType:bounded(p.event_type,128),intervalSec:Number(p.interval_sec??0),scheduleLocalTime:p.schedule_local_time??null,scheduleTimeZone:p.schedule_time_zone??null,nextRunAt:p.next_run_at??null}))};
      db.prepare('INSERT INTO goal_legacy_work_config VALUES(?,?)').run(goalId,JSON.stringify(metadata));
    }
    for(const p of plans)if(!mapped.has('workstreams:'+String(p.slug)))recordLegacyMapping(db,'monitor_plans',p,null,mapLegacyPlan(p,null,false));
    for(const s of rows(legacy,'event_subscriptions')){
      const goalId=mapped.get('workstreams:'+String(s.target_slug))??null;
      recordLegacyMapping(db,'event_subscriptions',s,goalId,mapLegacySubscription(s,!!goalId));
    }
    if(has(legacy,'seen_signals')&&legacy.prepare("SELECT 1 FROM pragma_table_info('seen_signals') WHERE name='wake_when'").get()){
      for(const w of legacy.prepare('SELECT signal_key,wake_when FROM seen_signals WHERE wake_when IS NOT NULL').iterate()){
        const key=String(w.signal_key),goal=key.startsWith('topic:ws:')?mapped.get('workstreams:'+key.slice(9))??null:null;
        recordLegacyMapping(db,'seen_signals',{...w,id:key},goal,{state:'untranslated',reason:goal?'legacy_one_time_wakeup_requires_review':'wakeup_owner_unmapped'});
      }
    }
    for(const row of rows(legacy,'missions'))create('missions',String(row.id),String(row.title),String(row.goal),null,row.status);
    db.exec('BEGIN IMMEDIATE');
    for(const row of rows(legacy,'workstream_runs')){
      const goalId=mapped.get('workstreams:'+String(row.workstream_slug))??null;
      if(goalId&&row.task_id!==undefined)bindTask(String(row.task_id),goalId);
      save('workstream_runs',String(row.workstream_slug)+':'+String(row.task_id),goalId,row.created_at,'历史执行');
    }
    for(const row of rows(legacy,'mission_nodes')){
      const goalId=mapped.get('missions:'+String(row.mission_id))??null;
      if(goalId&&row.task_id)bindTask(String(row.task_id),goalId);
      if(row.id!==undefined)save('mission_nodes',String(row.id),goalId,row.status,row.title);
    }
    let importedMessages=0,archivedTasks=0,archivedMessages=0,importedWorkMessages=0;
    function saveMessage(row:Record<string,unknown>,month:string|null=null){
      const id=String(row.id),scope=String(row.scope_id??'main'),at=Date.parse(String(row.created_at));
      if(scope==='main'&&['user','assistant'].includes(String(row.role))&&Number.isFinite(at)&&at>=0&&typeof row.content==='string'){
        db.prepare('INSERT INTO goal_chat_messages VALUES(?,?,?,?)').run('legacy:'+digest(id),String(row.role),historicalMessageText(db,dirname(source),row),at);
        importedMessages++;
      }
      // Do not guess owners from a normalized/case-folded alias; a duplicate canonical scope is ambiguous.
      const goalId=scope.startsWith('ws:')&&scopeCounts.get(scope)===1?mapped.get('workstreams:'+scope.slice(3))??null:null;
      if(goalId&&['user','assistant'].includes(String(row.role))&&typeof row.content==='string'){
        const rawTime=typeof row.created_at==='string'?row.created_at:null,body=historicalMessageText(db,dirname(source),row);
        db.prepare('INSERT INTO goal_legacy_work_messages VALUES(?,?,?,?,?,?,?)').run(id,goalId,String(row.role),rawTime,Number.isSafeInteger(at)&&at>=0?at:null,body,month);
        importedWorkMessages++;
      }
      save('messages',id,goalId,scope,row.role);
    }
    function saveHistory(table:string,row:Record<string,unknown>,month:string|null=null){
        if(row.id===undefined)return;
        const taskId=String(table==='tasks'?row.id:row.task_id??row.source_task_id??''),owners=taskGoals.get(taskId)??new Set<string>();
        const slug=row.target_slug??row.slug??(typeof row.scope_id==='string'&&row.scope_id.startsWith('ws:')?row.scope_id.slice(3):undefined);
        const work=slug?mapped.get('workstreams:'+String(slug)):undefined;
        if(work&&taskId)bindTask(taskId,work);
        const links=new Set(owners);
        if(work)links.add(work);
        save(table,String(row.id),links,row.status??row.state,row.title??row.name);
        if(table==='external_actions'&&row.status==='confirmed')recordLegacyEffect(db,row);
        if(table==='tasks'){recordLegacyTaskKey(db,row,month);verifyReceiptArtifact(db,dirname(source),row);}
        if(table==='tasks'&&typeof row.receipt_json==='string'&&row.receipt_json.trim())db.prepare('INSERT INTO goal_legacy_task_receipts VALUES(?,?,?,?)').run(String(row.id),bounded(row.receipt_json,12000),bounded(row.created_at,64),bounded(row.updated_at,64));
    }
    // Cold months precede the hot tail; retaining row order matters to Main context recovery.
    await readArchivedHistory(db,legacy,dirname(source),destination,(table,row,month)=>{
      if(table==='messages'){saveMessage(row,month);archivedMessages++;}
      else{saveHistory('tasks',row,month);archivedTasks++;}
    });
    for(const row of rows(legacy,'messages'))saveMessage(row);
    for(const table of ['tasks','approvals','external_actions','worker_profiles','worker_runs','monitor_plans','event_subscriptions','event_inbox','memory_outbox','lessons'] as const)for(const row of rows(legacy,table))saveHistory(table,row);
    const legacyControl=legacySchedulerControl(legacy);
    const summary={legacySnapshotSha256:sourceHash,legacyCounts:counts,pausedGoals:mapped.size,importedMainMessages:importedMessages,importedWorkMessages,warnings,
      legacySchedulerState:legacyControl.state,legacyStopGeneration:legacyControl.stopGeneration,
      archivedMessages,archivedTasks,verifiedArchives:Number(db.prepare("SELECT count(*) n FROM goal_legacy_external_sources WHERE kind='archive'").get()!.n),
      verifiedOffloadedTexts:Number(db.prepare("SELECT count(*) n FROM goal_legacy_external_sources WHERE kind='artifact'").get()!.n),
      unresolvedHistorySources:Number(db.prepare('SELECT count(*) n FROM goal_legacy_source_issues').get()!.n),
      historySourceIssues:db.prepare('SELECT kind,source_key,reason FROM goal_legacy_source_issues ORDER BY kind,source_key LIMIT 32').all(),
      ...outstandingLegacyWork(legacy),
      untranslatedLegacyTriggers:Number(db.prepare("SELECT count(*) n FROM goal_legacy_trigger_mappings WHERE disposition='untranslated'").get()!.n),
      orphanedLegacyTriggers:Number(db.prepare("SELECT count(*) n FROM goal_legacy_trigger_mappings WHERE goal_id IS NULL AND disposition='untranslated'").get()!.n),
      activated:false,sourceUntouched:true};
    db.prepare('INSERT INTO goal_legacy_manifest VALUES(1,?,?)').run(sourceHash,JSON.stringify(summary));
    db.exec('COMMIT');
    if(kernel.listGoals().some(g=>g.state!=='paused')||db.prepare('SELECT 1 FROM goal_attempts').get()||db.prepare('SELECT 1 FROM goal_occurrences').get())throw Error('Migration rehearsal unexpectedly executable');
    // The seal is external. No self-referential field is omitted from the candidate database hash.
    const report={...summary,candidateLogicalSha256:databaseContentFingerprint(db)};
    writeFileSync(join(destination,'migration-report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
    return report;
  }finally{legacy.close();db.close();}
}
