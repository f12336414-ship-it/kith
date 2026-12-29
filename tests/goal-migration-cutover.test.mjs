import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {activateGoalMigration,rollbackUnusedGoalMigration} from '../dist/adapters/storage/goal-migration-cutover.js';
import {rehearseLegacyGoals} from '../dist/adapters/storage/goal-legacy-rehearsal.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {selectWorkspaceRuntime} from '../dist/adapters/storage/sqlite-runtime-selection.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
function source(t){
  const root=mkdtempSync(join(tmpdir(),'kith-atomic-cutover-')),workspace=join(root,'workspace'),rehearsal=join(root,'rehearsal'),live=join(workspace,'kith.db');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(workspace,'config'),{recursive:true});writeFileSync(join(workspace,'config','settings.json'),'fixture-config');
  mkdirSync(join(workspace,'browser-profile'));writeFileSync(join(workspace,'browser-profile','fixture'),'profile');
  const old=new DatabaseSync(live);
  old.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE scheduler_control(id INTEGER PRIMARY KEY,state TEXT,stop_generation INTEGER,updated_at TEXT);INSERT INTO scheduler_control VALUES(1,'running',0,'2026-01-01');
    CREATE TABLE workstreams(slug TEXT PRIMARY KEY,title TEXT,status TEXT);INSERT INTO workstreams VALUES('csdn','CSDN','active');
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT);INSERT INTO tasks VALUES('t','old','done');
    CREATE TABLE external_actions(id TEXT PRIMARY KEY,status TEXT);INSERT INTO external_actions VALUES('a','confirmed');
    CREATE TABLE messages(id TEXT PRIMARY KEY,scope_id TEXT,role TEXT,content TEXT,created_at TEXT);INSERT INTO messages VALUES('m','main','user','original','2026-01-01T00:00:00Z');`);
  old.close();
  return {workspace,rehearsal,live};
}
test('audited atomic cutover preserves original workspace files and legacy backup, activates only paused Goals, and supports unused rollback',async t=>{
  const p=source(t),report=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask),input={workspace:p.workspace,rehearsal:p.rehearsal,expectedSnapshotSha256:report.legacySnapshotSha256,expectedCandidateLogicalSha256:report.candidateLogicalSha256,confirm:true};
  await assert.rejects(activateGoalMigration({...input,confirm:false}),/owner-approved/);
  const result=await activateGoalMigration(input);assert.equal(result.activated,true);assert.equal(result.pausedGoals,1);assert.equal(selectWorkspaceRuntime(p.workspace),'goal');
  assert.equal(readFileSync(join(p.workspace,'config','settings.json'),'utf8'),'fixture-config');
  assert.equal(readFileSync(join(p.workspace,'browser-profile','fixture'),'utf8'),'profile');
  const candidate=new DatabaseSync(p.live),port=new SqliteGoalKernel(candidate,reduceGoalTask);
  assert.equal(port.listGoals()[0].state,'paused');assert.equal(port.listRuns(10).length,0);
  assert.equal(candidate.prepare('SELECT reviewed_candidate_sha256 FROM goal_cutover_receipt').get().reviewed_candidate_sha256,report.candidateLogicalSha256);candidate.close();
  rmSync(p.rehearsal,{recursive:true}); // rollback uses the verified durable workspace backup, not the disposable rehearsal
  const rollback=await rollbackUnusedGoalMigration(input);assert.equal(rollback.restored,true);assert.equal(selectWorkspaceRuntime(p.workspace),'legacy');
  const legacy=new DatabaseSync(p.live,{readOnly:true});
  assert.equal(legacy.prepare('SELECT title FROM workstreams').get().title,'CSDN');legacy.close();
});
test('cutover refuses if any legacy data changed or uncertain action remains after rehearsal',async t=>{
  const p=source(t),report=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask),input={workspace:p.workspace,rehearsal:p.rehearsal,expectedSnapshotSha256:report.legacySnapshotSha256,expectedCandidateLogicalSha256:report.candidateLogicalSha256,confirm:true};
  const old=new DatabaseSync(p.live);
  old.prepare("UPDATE messages SET content='changed' WHERE id='m'").run();old.close();
  await assert.rejects(activateGoalMigration(input),/changed after rehearsal/);
  const unchanged=new DatabaseSync(p.live,{readOnly:true});assert.equal(unchanged.prepare('SELECT content FROM messages').get().content,'changed');unchanged.close();
});
test('owner seal detects content changes even when every Goal is still paused, counts match and legacy is intact',async t=>{
  const p=source(t),r=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask);
  const input={workspace:p.workspace,rehearsal:p.rehearsal,expectedSnapshotSha256:r.legacySnapshotSha256,confirm:true};
  await assert.rejects(activateGoalMigration(input),/owner-approved snapshot and candidate seal/);
  const candidate=new DatabaseSync(join(p.rehearsal,'kith.db'));
  candidate.prepare("UPDATE goal_chat_messages SET text='different historical transcript'").run();
  candidate.close();
  await assert.rejects(activateGoalMigration({...input,expectedCandidateLogicalSha256:r.candidateLogicalSha256}),/Candidate seal mismatch/);
  assert.equal(selectWorkspaceRuntime(p.workspace),'legacy');
});
test('cutover refuses a durably ingested scheduled occurrence with no Task, and a not-yet-dispatched Work action',async t=>{
  const p=source(t),sourceDb=new DatabaseSync(p.live);
  sourceDb.exec("CREATE TABLE event_inbox(id TEXT PRIMARY KEY,status TEXT,target_slug TEXT,task_id TEXT);INSERT INTO event_inbox VALUES('due','queued','csdn',NULL); CREATE TABLE workstream_actions(slug TEXT,action_key TEXT,payload_json TEXT);INSERT INTO workstream_actions VALUES('csdn','action','{}');");
  sourceDb.close();
  const r=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask);
  assert.equal(r.activeLegacyTasks,0);assert.equal(r.pendingEventInbox,1);assert.equal(r.pendingWorkstreamActions,1);
  await assert.rejects(activateGoalMigration({workspace:p.workspace,rehearsal:p.rehearsal,expectedSnapshotSha256:r.legacySnapshotSha256,expectedCandidateLogicalSha256:r.candidateLogicalSha256,confirm:true}),e=>/pendingEventInbox=1/.test(e.message)&&/pendingWorkstreamActions=1/.test(e.message));
  assert.equal(selectWorkspaceRuntime(p.workspace),'legacy');
  const live=new DatabaseSync(p.live,{readOnly:true});
  assert.equal(live.prepare("SELECT status FROM event_inbox").get().status,'queued');live.close();
});
function archiveFixture(p){
  mkdirSync(join(p.workspace,'archive'));
  mkdirSync(join(p.workspace,'artifacts','synthetic'),{recursive:true});
  const rel='artifacts/synthetic/long-message.md',full='原始长消息。'.repeat(1000)+' 结尾的唯一细节。';
  writeFileSync(join(p.workspace,rel),full);
  const hot=new DatabaseSync(p.live);
  hot.exec("CREATE TABLE indexed_archives(month TEXT PRIMARY KEY);INSERT INTO indexed_archives VALUES('2025-09'); CREATE TABLE archived_task_keys(scope_id TEXT,idempotency_key TEXT,month TEXT,task_id TEXT);INSERT INTO archived_task_keys VALUES('ws:csdn','unique-legacy-key','2025-09','cold-t');");hot.close();
  const location=join(p.workspace,'archive','2025-09.db'),cold=new DatabaseSync(location);
  cold.exec("CREATE TABLE messages(id TEXT PRIMARY KEY,scope_id TEXT,role TEXT,content TEXT,artifact_path TEXT,created_at TEXT);CREATE TABLE tasks(id TEXT PRIMARY KEY,scope_id TEXT,status TEXT,side_effect INTEGER,effect_started INTEGER,idempotency_key TEXT,receipt_json TEXT);");
  cold.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run('old-message','main','assistant',full.slice(0,1200)+'\n\n[Full output offloaded to '+rel+']',rel,'2025-09-01T01:00:00Z');
  cold.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?)').run('cold-t','ws:csdn','done',1,1,'unique-legacy-key','{"summary":"历史回执"}');cold.close();
  return {rel,full,location};
}
const activation=(p,r)=>({workspace:p.workspace,rehearsal:p.rehearsal,expectedSnapshotSha256:r.legacySnapshotSha256,expectedCandidateLogicalSha256:r.candidateLogicalSha256,confirm:true});
test('cold archives and offloaded Main text are verified, imported before the hot tail, and never replayed',async t=>{
  const {SqliteGoalLegacyHistory}=await import('../dist/adapters/storage/sqlite-goal-legacy-history.js');
  const p=source(t),a=archiveFixture(p),r=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask);
  assert.equal(r.verifiedArchives,1);assert.equal(r.verifiedOffloadedTexts,1);assert.equal(r.unresolvedHistorySources,0);
  assert.equal(r.archivedMessages,1);assert.equal(r.archivedTasks,1);assert.equal(r.importedMainMessages,2);
  await activateGoalMigration(activation(p,r));
  const db=new DatabaseSync(p.live,{readOnly:true});t.after(()=>db.close());
  const msgs=db.prepare('SELECT text FROM goal_chat_messages ORDER BY rowid').all();
  assert.equal(msgs[0].text,a.full);assert.equal(msgs[1].text,'original');
  const h=new SqliteGoalLegacyHistory(db,x=>x).goal(db.prepare('SELECT id FROM goals').get().id);
  assert.equal(h.historicalWriteTaskCount,1);assert.match(h.history.find(x=>x.id==='cold-t'&&x.table==='tasks').receiptPreview,/历史回执/);
  assert.equal(db.prepare('SELECT task_key FROM goal_legacy_task_effect_keys WHERE task_id=?').get('cold-t').task_key,'unique-legacy-key');
  assert.equal(db.prepare('SELECT count(*) n FROM goal_occurrences').get().n,0);
});
test('missing old month, changed archive or offloaded text, and undelivered receipt individually prevent cutover',async t=>{
  for(const reason of ['archive_missing','archive_changed','text_missing','text_changed','undelivered_receipt']){
    await t.test(reason,async x=>{
      const p=source(x),a=archiveFixture(p);
      if(reason==='archive_missing')rmSync(a.location);
      if(reason==='text_missing')rmSync(join(p.workspace,a.rel));
      if(reason==='undelivered_receipt'){const h=new DatabaseSync(p.live);h.exec("CREATE TABLE pending_task_deliveries(task_id TEXT PRIMARY KEY,raw_output TEXT);INSERT INTO pending_task_deliveries VALUES('t','synthetic undelivered result')");h.close();}
      const r=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask);
      if(reason==='archive_missing'||reason==='text_missing')assert.ok(r.unresolvedHistorySources>0);
      if(reason==='text_changed')writeFileSync(join(p.workspace,a.rel),a.full+' changed later');
      if(reason==='archive_changed'){const c=new DatabaseSync(a.location);c.exec("UPDATE tasks SET receipt_json='{}' WHERE id='cold-t'");c.close();}
      if(reason==='undelivered_receipt')assert.equal(r.undeliveredTaskReceipts,1);
      await assert.rejects(activateGoalMigration(activation(p,r)),/history still unresolved|archive content changed|offloaded text changed|undeliveredTaskReceipts=1/);
      assert.equal(selectWorkspaceRuntime(p.workspace),'legacy');
    });
  }
});
test('unused rollback refuses to hide new user messages even before any Goal ran',async t=>{
  const p=source(t),r=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask),input=activation(p,r);
  await activateGoalMigration(input);
  const live=new DatabaseSync(p.live);
  live.prepare("INSERT INTO goal_chat_messages VALUES('new-owner-message','user','after cutover',?)").run(Date.now());live.close();
  await assert.rejects(rollbackUnusedGoalMigration(input),/owner edits/);
  assert.equal(selectWorkspaceRuntime(p.workspace),'goal');
});
test('actual legacy Kith schema can rehearse and cut over, and a changed original Work document invalidates the review',async t=>{
  const {createSqliteStorage}=await import('../dist/adapters/storage/sqlite-database.js');
  const root=mkdtempSync(join(tmpdir(),'kith-production-schema-')),workspace=join(root,'workspace'),live=join(workspace,'kith.db');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const storage=createSqliteStorage(live,workspace);storage.close();
  const db=new DatabaseSync(live);db.exec("INSERT INTO workstreams(slug,title,updated_at) VALUES('csdn','原 Work','2026-12-29')");db.close();
  const projects=join(workspace,'memory','projects'),path=join(projects,'csdn.md');
  mkdirSync(projects,{recursive:true});writeFileSync(path,'原始完整目标，不发布。');
  let rehearsal=join(root,'first'),r=await rehearseLegacyGoals({legacyDb:live,destination:rehearsal},reduceGoalTask);
  assert.equal(r.pausedGoals,1);assert.equal(r.unresolvedHistorySources,0);
  writeFileSync(path,'已经变更的目标，只做资料整理。');
  await assert.rejects(activateGoalMigration(activation({workspace,rehearsal},r)),/project document unavailable or changed/);
  assert.equal(selectWorkspaceRuntime(workspace),'legacy');
  rehearsal=join(root,'second');r=await rehearseLegacyGoals({legacyDb:live,destination:rehearsal},reduceGoalTask);
  assert.equal((await activateGoalMigration(activation({workspace,rehearsal},r))).activated,true);
  const active=new DatabaseSync(live,{readOnly:true});
  assert.equal(active.prepare('SELECT source_text FROM goal_legacy_project_sources').get().source_text,'已经变更的目标，只做资料整理。');active.close();
});
test('legacy emergency-stop remains stopped on candidate activation; rollback cannot discard a new stop',async t=>{
  const {createSqliteStorage}=await import('../dist/adapters/storage/sqlite-database.js');
  for(const initial of ['stopped','running'])await t.test(initial,async x=>{
    const base=mkdtempSync(join(tmpdir(),'kith-cutover-stop-')),workspace=join(base,'workspace'),live=join(workspace,'kith.db'),rehearsal=join(base,'rehearsal');
    x.after(()=>rmSync(base,{recursive:true,force:true}));
    const storage=createSqliteStorage(live,workspace);
    if(initial==='stopped')storage.schedulerControl.stopAll('fixture-owner','explicit safety stop');
    storage.close();
    const r=await rehearseLegacyGoals({legacyDb:live,destination:rehearsal},reduceGoalTask),input=activation({workspace,rehearsal},r),result=await activateGoalMigration(input);
    const db=new DatabaseSync(live),port=new SqliteGoalKernel(db,reduceGoalTask);
    assert.equal(port.isStopped(),initial==='stopped');
    if(initial==='running'){
      port.emergencyStop(true,1);db.close();
      await assert.rejects(rollbackUnusedGoalMigration(input),/owner edits/);assert.equal(selectWorkspaceRuntime(workspace),'goal');
    }else{
      db.close();await rollbackUnusedGoalMigration(input);
      const restored=createSqliteStorage(live,workspace);
      assert.equal(restored.schedulerControl.getControlState().state,'stopped');restored.close();
    }
    assert.equal(result.runtimeStopped,initial==='stopped');
  });
});
test('failed/cancelled legacy tasks with possible side effects must retain exact keys; conflicting hot/cold effect flags block migration',async t=>{
  const {SqliteGoalLegacyHistory}=await import('../dist/adapters/storage/sqlite-goal-legacy-history.js');
  for(const conflict of [false,true])await t.test(String(conflict),async x=>{
    const p=source(x),a=archiveFixture(p),hot=new DatabaseSync(p.live);
    hot.exec("ALTER TABLE tasks ADD COLUMN side_effect INTEGER DEFAULT 0; ALTER TABLE tasks ADD COLUMN effect_started INTEGER DEFAULT 0; ALTER TABLE tasks ADD COLUMN scope_id TEXT DEFAULT 'ws:csdn'; ALTER TABLE tasks ADD COLUMN idempotency_key TEXT; ALTER TABLE tasks ADD COLUMN receipt_json TEXT;");
    hot.exec("INSERT INTO tasks(id,title,status,side_effect,effect_started,idempotency_key,receipt_json) VALUES('failed-only','failed','failed',0,1,'failure-after-effect','{}')");
    hot.exec("INSERT INTO tasks(id,title,status,side_effect,effect_started,idempotency_key,receipt_json) VALUES('cancelled-only','cancelled','cancelled',1,1,'cancel-after-effect','{}')");
    if(conflict){
      const cold=new DatabaseSync(a.location);cold.exec("ALTER TABLE tasks ADD COLUMN title TEXT;UPDATE tasks SET title='duplicated'");cold.close();
      hot.exec("INSERT INTO tasks(id,title,status,side_effect,effect_started,idempotency_key,receipt_json) VALUES('cold-t','duplicated','done',0,0,'unique-legacy-key','{\"summary\":\"历史回执\"}')");
    }
    hot.close();
    const r=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask),db=new DatabaseSync(join(p.rehearsal,'kith.db'),{readOnly:true});
    x.after(()=>db.close());
    const history=new SqliteGoalLegacyHistory(db,x=>x).goal(db.prepare('SELECT id FROM goals').get().id);
    const key=db.prepare("SELECT task_key,possible_write FROM goal_legacy_task_effect_keys WHERE task_id='failed-only'").get();
    assert.equal(key?.task_key,'failure-after-effect');assert.equal(key?.possible_write,1);
    assert.equal(db.prepare("SELECT original_state FROM goal_legacy_task_effect_keys WHERE task_id='cancelled-only'").get().original_state,'cancelled');
    if(conflict){assert.ok(r.unresolvedHistorySources>0);await assert.rejects(activateGoalMigration(activation(p,r)),/history still unresolved/);}
    else{assert.equal(history.historicalWriteTaskCount,3);assert.equal(r.unresolvedHistorySources,0);}
  });
});
