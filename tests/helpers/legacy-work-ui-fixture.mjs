import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

// Synthetic user-owned source, migrated through the shipped CLI; never use a
// developer's real workspace or a preconstructed Goal snapshot for this gate.
export function migrateSyntheticWorkHistory(workspace,root){
  const live=join(workspace,'kith.db'),candidate=join(root,'offline-review');
  const schema="CREATE TABLE messages(id TEXT PRIMARY KEY,scope_id TEXT,role TEXT,content TEXT,artifact_path TEXT,created_at TEXT);";
  const old=new DatabaseSync(live);
  old.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE scheduler_control(id INTEGER PRIMARY KEY,state TEXT,stop_generation INTEGER,updated_at TEXT);
    INSERT INTO scheduler_control VALUES(1,'stopped',7,'2026-01-01');
    CREATE TABLE workstreams(slug TEXT PRIMARY KEY,title TEXT,status TEXT,autonomy TEXT);
    INSERT INTO workstreams VALUES('csdn','CSDN archival desk','active','full'),('x','X archival desk','active','full');
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT,receipt_json TEXT,created_at TEXT,updated_at TEXT);
    INSERT INTO tasks VALUES('c1','old CSDN action','done','{"proof":"CSDN receipt 173"}','2025-02-03','2025-02-03');
    CREATE TABLE workstream_runs(workstream_slug TEXT,task_id TEXT,created_at TEXT);INSERT INTO workstream_runs VALUES('csdn','c1','2025-02-03');
    CREATE TABLE monitor_plans(id TEXT PRIMARY KEY,slug TEXT,name TEXT,kind TEXT,target TEXT,event_type TEXT,status TEXT,interval_sec INTEGER,schedule_local_time TEXT,schedule_time_zone TEXT,next_run_at TEXT);
    INSERT INTO monitor_plans VALUES('p1','csdn','daily reading','scheduled_task','read CSDN page','schedule.due','active',86400,'09:00','Asia/Shanghai','2025-02-03T01:00:00Z');
    CREATE TABLE event_subscriptions(id TEXT PRIMARY KEY,target_slug TEXT,enabled INTEGER,event_type TEXT);
    INSERT INTO event_subscriptions VALUES('x-event','x',1,'x.new.post'),('csdn-source','csdn',1,'csdn.feed.change'),('csdn-old','csdn',0,'csdn.retired');`+schema);
  const add=old.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)');
  add.run('chat','main','user','MAIN private history only',null,'2025-02-03T10:00:00Z');
  add.run('c','ws:csdn','assistant','CSDN work history 480',null,'2025-02-03T11:00:00Z');
  add.run('x','ws:x','assistant','X work history 249',null,'2025-02-03T12:00:00Z');
  old.close();
  mkdirSync(join(workspace,'archive'));
  const cold=new DatabaseSync(join(workspace,'archive','2025-01.db'));cold.exec(schema+'CREATE TABLE tasks(id TEXT PRIMARY KEY,status TEXT);');
  cold.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run('cold','ws:csdn','user','CSDN cold archive 613',null,'2025-01-01T11:00:00Z');cold.close();
  function cli(script,args){
    const r=spawnSync(process.execPath,['scripts/'+script,...args],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:join(root,'home')},timeout:20000});
    assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout);
  }
  const report=cli('rehearse-goal-migration.mjs',[live,candidate]);
  assert.equal(report.unresolvedHistorySources,0,JSON.stringify(report.historySourceIssues));assert.equal(report.verifiedArchives,1);assert.equal(report.pausedGoals,2);assert.equal(report.importedMainMessages,1);assert.equal(report.importedWorkMessages,3);
  assert.equal(report.legacySchedulerState,'stopped');assert.equal(report.legacyStopGeneration,7);
  const result=cli('activate-goal-migration.mjs',['activate',workspace,candidate,report.legacySnapshotSha256,report.candidateLogicalSha256,'--confirm-exact-snapshot']);
  assert.equal(result.activated,true);assert.equal(result.runtimeStopped,true);
  const backup=new DatabaseSync(result.backup,{readOnly:true});
  try{assert.equal(backup.prepare('SELECT count(*) n FROM workstreams').get().n,2);assert.equal(backup.prepare("SELECT content FROM messages WHERE id='x'").get().content,'X work history 249');}finally{backup.close();}
}
