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
    CREATE TABLE workstreams(slug TEXT PRIMARY KEY,title TEXT,status TEXT);INSERT INTO workstreams VALUES('csdn','CSDN','active');
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT);INSERT INTO tasks VALUES('t','old','done');
    CREATE TABLE external_actions(id TEXT PRIMARY KEY,status TEXT);INSERT INTO external_actions VALUES('a','confirmed');
    CREATE TABLE messages(id TEXT PRIMARY KEY,scope_id TEXT,role TEXT,content TEXT,created_at TEXT);INSERT INTO messages VALUES('m','main','user','original','2026-01-01T00:00:00Z');`);
  old.close();
  return {workspace,rehearsal,live};
}
test('audited atomic cutover preserves original workspace files and legacy backup, activates only paused Goals, and supports unused rollback',async t=>{
  const p=source(t),report=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask),input={workspace:p.workspace,rehearsal:p.rehearsal,expectedSnapshotSha256:report.legacySnapshotSha256,confirm:true};
  await assert.rejects(activateGoalMigration({...input,confirm:false}),/owner-approved/);
  const result=await activateGoalMigration(input);assert.equal(result.activated,true);assert.equal(result.pausedGoals,1);assert.equal(selectWorkspaceRuntime(p.workspace),'goal');
  assert.equal(readFileSync(join(p.workspace,'config','settings.json'),'utf8'),'fixture-config');
  assert.equal(readFileSync(join(p.workspace,'browser-profile','fixture'),'utf8'),'profile');
  const candidate=new DatabaseSync(p.live),port=new SqliteGoalKernel(candidate,reduceGoalTask);
  assert.equal(port.listGoals()[0].state,'paused');assert.equal(port.listRuns(10).length,0);candidate.close();
  const rollback=await rollbackUnusedGoalMigration(input);assert.equal(rollback.restored,true);assert.equal(selectWorkspaceRuntime(p.workspace),'legacy');
  const legacy=new DatabaseSync(p.live,{readOnly:true});
  assert.equal(legacy.prepare('SELECT title FROM workstreams').get().title,'CSDN');legacy.close();
});
test('cutover refuses if any legacy data changed or uncertain action remains after rehearsal',async t=>{
  const p=source(t),report=await rehearseLegacyGoals({legacyDb:p.live,destination:p.rehearsal},reduceGoalTask),input={workspace:p.workspace,rehearsal:p.rehearsal,expectedSnapshotSha256:report.legacySnapshotSha256,confirm:true};
  const old=new DatabaseSync(p.live);
  old.prepare("UPDATE messages SET content='changed' WHERE id='m'").run();old.close();
  await assert.rejects(activateGoalMigration(input),/changed after rehearsal/);
  const unchanged=new DatabaseSync(p.live,{readOnly:true});assert.equal(unchanged.prepare('SELECT content FROM messages').get().content,'changed');unchanged.close();
});
