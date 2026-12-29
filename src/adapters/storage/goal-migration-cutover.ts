import {DatabaseSync,backup} from 'node:sqlite';
import {chmodSync,existsSync,lstatSync,mkdirSync,copyFileSync,constants,fsyncSync,openSync,closeSync,renameSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {acquireWorkspaceLease} from './sqlite-database.js';
import {fileSha256,legacyDatabaseFingerprint} from './goal-migration-fingerprint.js';
function regularFile(file:string){const s=lstatSync(file);if(!s.isFile()||s.isSymbolicLink())throw Error('Migration database must be a regular local file');}
function has(db:DatabaseSync,table:string){return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
function count(db:DatabaseSync,sql:string){return Number(db.prepare(sql).get()!.n);}
function syncFile(file:string){const fd=openSync(file,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}
function syncDirectory(dir:string){try{syncFile(dir);}catch{/* Windows does not fsync directory handles. */}}
function checkLegacyQuiet(db:DatabaseSync){
  if(count(db,"SELECT count(*) n FROM tasks WHERE status IN ('queued','running','waiting_approval','needs_human_check')"))throw Error('Legacy tasks must be settled before cutover');
  if(has(db,'external_actions')&&count(db,"SELECT count(*) n FROM external_actions WHERE status IN ('reserved','uncertain')"))throw Error('Uncertain legacy actions must be independently reconciled');
  if(has(db,'worker_runs')&&count(db,'SELECT count(*) n FROM worker_runs WHERE finished_at IS NULL'))throw Error('Legacy Worker execution not proven stopped');
}
async function stageDatabase(from:DatabaseSync,workspace:string){
  const stage=join(workspace,'.kith-goal-stage-'+randomUUID()+'.db');
  await backup(from,stage);
  chmodSync(stage,0o600);
  return stage;
}
function atomicReplace(stage:string,live:string){
  syncFile(stage);
  renameSync(stage,live);
  syncDirectory(dirname(live));
}
function checkpoint(db:DatabaseSync){
  const result=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  if(result&&Number(result.busy)!==0)throw Error('Database WAL still in use');
}
function ensureNoWal(live:string){
  if(existsSync(live+'-wal')||existsSync(live+'-shm'))throw Error('Database WAL/SHM remains; stop all runtimes and retry');
}
/** Atomic in-place database switch under the workspace lease; all browser profiles, secrets, configs and artifacts stay in place. */
export async function activateGoalMigration(input:{workspace:string;rehearsal:string;expectedSnapshotSha256:string;confirm:boolean}){
  if(!input.confirm||!/^[a-f0-9]{64}$/.test(input.expectedSnapshotSha256))throw Error('Exact owner-approved snapshot required');
  const workspace=resolve(input.workspace),rehearsal=resolve(input.rehearsal),live=join(workspace,'kith.db'),old=join(rehearsal,'legacy-backup.db'),candidate=join(rehearsal,'kith.db');
  if(workspace===rehearsal)throw Error('Rehearsal must be separate');
  regularFile(live);regularFile(old);
  regularFile(candidate);
  if(await fileSha256(old)!==input.expectedSnapshotSha256)throw Error('Legacy backup digest mismatch');
  const release=acquireWorkspaceLease(workspace);
  let source:DatabaseSync|undefined,backupDb:DatabaseSync|undefined,next:DatabaseSync|undefined,stage:string|undefined;
  try{
    source=new DatabaseSync(live);
    backupDb=new DatabaseSync(old,{readOnly:true});
    next=new DatabaseSync(candidate,{readOnly:true});
    if(!has(source,'tasks')||has(source,'goal_runtime_identity')||!has(next,'goal_legacy_manifest')||next.prepare('SELECT mode FROM goal_runtime_identity').get()?.mode!=='rehearsal')throw Error('Wrong database migration mode');
    checkLegacyQuiet(source);
    if(legacyDatabaseFingerprint(source)!==legacyDatabaseFingerprint(backupDb))throw Error('Legacy data changed after rehearsal; repeat rehearsal');
    const manifest=next.prepare('SELECT * FROM goal_legacy_manifest WHERE id=1').get();
    if(manifest?.source_hash!==input.expectedSnapshotSha256||count(next,"SELECT count(*) n FROM goals WHERE state<>'paused'")||count(next,'SELECT count(*) n FROM goal_attempts')||count(next,'SELECT count(*) n FROM goal_occurrences'))throw Error('Rehearsal changed or active');
    const summary=JSON.parse(String(manifest.summary_json));
    if(count(next,'SELECT count(*) n FROM goals')!==summary.pausedGoals||summary.pendingExternalActions||summary.activeLegacyTasks)throw Error('Rehearsal contains unresolved work or count mismatch');
    const backupDir=join(workspace,'migration-backups');
    mkdirSync(backupDir,{recursive:true,mode:0o700});
    if(lstatSync(backupDir).isSymbolicLink())throw Error('Migration backup directory may not be a symlink');
    const durableBackup=join(backupDir,'legacy-'+input.expectedSnapshotSha256+'.db');
    if(!existsSync(durableBackup)){copyFileSync(old,durableBackup,constants.COPYFILE_EXCL);chmodSync(durableBackup,0o600);
      syncFile(durableBackup);syncDirectory(backupDir);}
    regularFile(durableBackup);
    if(await fileSha256(durableBackup)!==input.expectedSnapshotSha256)throw Error('Durable local migration backup failed verification');
    stage=await stageDatabase(next,workspace);
    const staged=new DatabaseSync(stage);
    try{
      staged.exec("CREATE TABLE goal_cutover_receipt(id INTEGER PRIMARY KEY CHECK(id=1),legacy_snapshot_sha256 TEXT NOT NULL,activated_at INTEGER NOT NULL);");
      staged.prepare('INSERT INTO goal_cutover_receipt VALUES(1,?,?)').run(input.expectedSnapshotSha256,Date.now());
      staged.exec("UPDATE goal_runtime_identity SET mode='active' WHERE singleton=1; UPDATE goal_runtime_switch SET stopped=0 WHERE singleton=1;");
      checkpoint(staged);
    }finally{staged.close();}
    checkpoint(source);
    source.close();
    source=undefined;
    ensureNoWal(live);
    ensureNoWal(stage);
    atomicReplace(stage,live);
    stage=undefined;
    return {activated:true,pausedGoals:summary.pausedGoals,snapshotSha256:input.expectedSnapshotSha256,backup:durableBackup};
  }finally{source?.close();backupDb?.close();
    next?.close();if(stage)rmSync(stage,{force:true});
    release();}
}
/** Rollback is deliberately limited to a never-executed candidate; real effects require separate audit. */
export async function rollbackUnusedGoalMigration(input:{workspace:string;rehearsal:string;expectedSnapshotSha256:string;confirm:boolean}){
  if(!input.confirm)throw Error('Explicit rollback approval required');
  const workspace=resolve(input.workspace),live=join(workspace,'kith.db'),old=join(resolve(input.rehearsal),'legacy-backup.db');
  regularFile(live);regularFile(old);
  if(await fileSha256(old)!==input.expectedSnapshotSha256)throw Error('Backup digest mismatch');
  const release=acquireWorkspaceLease(workspace);
  let source:DatabaseSync|undefined,legacy:DatabaseSync|undefined,stage:string|undefined;
  try{
    source=new DatabaseSync(live);
    if(!has(source,'goal_cutover_receipt')||source.prepare('SELECT legacy_snapshot_sha256 FROM goal_cutover_receipt').get()?.legacy_snapshot_sha256!==input.expectedSnapshotSha256||count(source,'SELECT count(*) n FROM goal_attempts')||count(source,'SELECT count(*) n FROM goal_runs')||count(source,'SELECT count(*) n FROM goal_action_intents')||count(source,'SELECT count(*) n FROM goal_occurrences'))throw Error('Candidate has execution or unknown provenance; manual rollback audit required');
    legacy=new DatabaseSync(old,{readOnly:true});
    stage=await stageDatabase(legacy,workspace);
    const returnTo=join(workspace,'goal-unused-backup-'+randomUUID()+'.db');
    await backup(source,returnTo);
    chmodSync(returnTo,0o600);syncFile(returnTo);
    checkpoint(source);source.close();
    source=undefined;
    ensureNoWal(live);
    ensureNoWal(stage);
    atomicReplace(stage,live);
    stage=undefined;
    return {restored:true,candidateBackup:returnTo};
  }finally{source?.close();legacy?.close();
    if(stage)rmSync(stage,{force:true});release();}
}
