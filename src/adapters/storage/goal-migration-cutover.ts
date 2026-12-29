import {DatabaseSync,backup} from 'node:sqlite';
import {chmodSync,existsSync,lstatSync,mkdirSync,copyFileSync,constants,fsyncSync,openSync,closeSync,renameSync,rmSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {acquireWorkspaceLease} from './sqlite-database.js';
import {fileSha256,databaseContentFingerprint} from './goal-migration-fingerprint.js';
import {legacySchedulerControl,outstandingLegacyWork} from './goal-legacy-inventory.js';
import {checkExternalHistory} from './goal-legacy-sources.js';
function regularFile(file:string){const s=lstatSync(file);if(!s.isFile()||s.isSymbolicLink())throw Error('Migration database must be a regular local file');}
function has(db:DatabaseSync,table:string){return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);}
function count(db:DatabaseSync,sql:string){return Number(db.prepare(sql).get()!.n);}
// Background health/catalog refreshes may run without owner use. Consent, goals, schedules and conversation edits may not disappear on rollback.
const ownerTruth=new Set(['goals','goal_revisions','goal_pending_schedule_revisions','goal_chat_messages','goal_chat_requests','goal_authorizations','goal_authorization_versions','goal_runtime_switch']);
function syncFile(file:string){const fd=openSync(file,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}
function syncDirectory(dir:string){try{syncFile(dir);}catch{/* Windows does not fsync directory handles. */}}
function checkLegacyQuiet(db:DatabaseSync){
  const open=outstandingLegacyWork(db);
  const blockers=Object.entries(open).filter(([,n])=>n>0);
  if(blockers.length)throw Error('Unsettled legacy work must be independently reconciled before cutover: '+blockers.map(([k,n])=>k+'='+n).join(', '));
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
export async function activateGoalMigration(input:{workspace:string;rehearsal:string;expectedSnapshotSha256:string;expectedCandidateLogicalSha256:string;confirm:boolean}){
  if(!input.confirm||!/^[a-f0-9]{64}$/.test(input.expectedSnapshotSha256)||!/^[a-f0-9]{64}$/.test(input.expectedCandidateLogicalSha256))throw Error('Exact owner-approved snapshot and candidate seal required');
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
    source.exec('BEGIN IMMEDIATE');
    next.exec('BEGIN'); // pin exactly the snapshot being compared and copied
    if(!has(source,'tasks')||has(source,'goal_runtime_identity')||!has(next,'goal_legacy_manifest')||next.prepare('SELECT mode FROM goal_runtime_identity').get()?.mode!=='rehearsal')throw Error('Wrong database migration mode');
    checkLegacyQuiet(source);
    if(databaseContentFingerprint(source)!==databaseContentFingerprint(backupDb))throw Error('Legacy data changed after rehearsal; repeat rehearsal');
    if(databaseContentFingerprint(next)!==input.expectedCandidateLogicalSha256)throw Error('Candidate seal mismatch; repeat rehearsal and review');
    checkExternalHistory(next,workspace);
    const manifest=next.prepare('SELECT * FROM goal_legacy_manifest WHERE id=1').get();
    if(manifest?.source_hash!==input.expectedSnapshotSha256||count(next,"SELECT count(*) n FROM goals WHERE state<>'paused'")||count(next,'SELECT count(*) n FROM goal_attempts')||count(next,'SELECT count(*) n FROM goal_occurrences'))throw Error('Rehearsal changed or active');
    const summary=JSON.parse(String(manifest.summary_json)),control=legacySchedulerControl(source);
    if(control.state==='unknown'||control.state!==summary.legacySchedulerState||control.stopGeneration!==summary.legacyStopGeneration)throw Error('Legacy scheduler control not verified; repeat rehearsal with supported source schema');
    const runtimeStopped=control.state==='stopped';
    if(count(next,'SELECT count(*) n FROM goals')!==summary.pausedGoals||summary.orphanedLegacyTriggers||summary.pendingExternalActions||summary.activeLegacyTasks||
      summary.pendingEventInbox||summary.pendingWorkstreamActions||summary.openWorkerRuns)throw Error('Rehearsal contains unresolved work or count mismatch');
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
      if(databaseContentFingerprint(staged)!==input.expectedCandidateLogicalSha256)throw Error('Staged candidate seal mismatch');
      staged.exec("UPDATE goal_runtime_identity SET mode='active' WHERE singleton=1;");
      staged.prepare('UPDATE goal_runtime_switch SET stopped=? WHERE singleton=1').run(runtimeStopped?1:0);
      const ownerData=databaseContentFingerprint(staged,ownerTruth);
      staged.exec("CREATE TABLE goal_cutover_receipt(id INTEGER PRIMARY KEY CHECK(id=1),legacy_snapshot_sha256 TEXT NOT NULL,reviewed_candidate_sha256 TEXT NOT NULL,owner_data_sha256 TEXT NOT NULL,activated_at INTEGER NOT NULL,legacy_scheduler_state TEXT NOT NULL,legacy_stop_generation INTEGER NOT NULL);");
      staged.prepare('INSERT INTO goal_cutover_receipt VALUES(1,?,?,?,?,?,?)').run(input.expectedSnapshotSha256,input.expectedCandidateLogicalSha256,ownerData,Date.now(),control.state,control.stopGeneration!);
      checkpoint(staged);
    }finally{staged.close();}
    source.exec('COMMIT');
    checkpoint(source);
    source.close();
    source=undefined;
    ensureNoWal(live);
    ensureNoWal(stage);
    atomicReplace(stage,live);
    stage=undefined;
    return {activated:true,runtimeStopped,pausedGoals:summary.pausedGoals,snapshotSha256:input.expectedSnapshotSha256,candidateLogicalSha256:input.expectedCandidateLogicalSha256,backup:durableBackup};
  }finally{source?.close();backupDb?.close();
    next?.close();if(stage)rmSync(stage,{force:true});
    release();}
}
/** Rollback is deliberately limited to a never-executed candidate; real effects require separate audit. */
export async function rollbackUnusedGoalMigration(input:{workspace:string;rehearsal:string;expectedSnapshotSha256:string;confirm:boolean}){
  if(!input.confirm||!/^[a-f0-9]{64}$/.test(input.expectedSnapshotSha256))throw Error('Explicit rollback approval required');
  const workspace=resolve(input.workspace),live=join(workspace,'kith.db'),old=join(workspace,'migration-backups','legacy-'+input.expectedSnapshotSha256+'.db');
  regularFile(live);regularFile(old);
  const release=acquireWorkspaceLease(workspace);
  let source:DatabaseSync|undefined,copy:DatabaseSync|undefined,legacy:DatabaseSync|undefined,stage:string|undefined;
  try{
    ensureNoWal(old);
    if(await fileSha256(old)!==input.expectedSnapshotSha256)throw Error('Backup digest mismatch');
    source=new DatabaseSync(live);
    source.exec('BEGIN IMMEDIATE');
    const receipt=has(source,'goal_cutover_receipt')?source.prepare('SELECT * FROM goal_cutover_receipt WHERE id=1').get():null;
    if(receipt?.legacy_snapshot_sha256!==input.expectedSnapshotSha256||receipt.owner_data_sha256!==databaseContentFingerprint(source,ownerTruth)||
      count(source,"SELECT count(*) n FROM goal_events WHERE type IN ('runtime.emergency_stop','runtime.unlocked')")||
      ['goal_attempts','goal_runs','goal_action_intents','goal_occurrences','goal_event_deliveries','goal_aux_model_slots'].some(t=>has(source!,t)&&count(source!,'SELECT count(*) n FROM '+t))||
      ['goal_aux_acp_resources','goal_browser_resources','goal_acp_resources'].some(t=>has(source!,t)&&count(source!,'SELECT count(*) n FROM '+t+' WHERE cleaned=0')))throw Error('Candidate has owner edits, execution or uncertain resources; manual rollback audit required');
    legacy=new DatabaseSync(old,{readOnly:true});legacy.exec('BEGIN');
    const control=legacySchedulerControl(legacy);
    if(control.state!==receipt.legacy_scheduler_state||control.stopGeneration!==receipt.legacy_stop_generation||control.state==='unknown')throw Error('Legacy scheduler control does not match cutover receipt');
    stage=await stageDatabase(legacy,workspace);
    const restored=new DatabaseSync(stage);
    try{
      if(databaseContentFingerprint(restored)!==databaseContentFingerprint(legacy))throw Error('Staged legacy rollback differs from original');
      checkpoint(restored);
    }finally{restored.close();}
    const returnTo=join(workspace,'goal-unused-backup-'+randomUUID()+'.db');
    copy=new DatabaseSync(live,{readOnly:true});copy.exec('BEGIN');
    await backup(copy,returnTo);
    copy.close();copy=undefined;
    chmodSync(returnTo,0o600);syncFile(returnTo);
    syncDirectory(workspace);
    source.exec('COMMIT');
    checkpoint(source);source.close();
    source=undefined;
    ensureNoWal(live);
    ensureNoWal(stage);
    atomicReplace(stage,live);
    stage=undefined;
    return {restored:true,candidateBackup:returnTo};
  }finally{source?.close();legacy?.close();
    copy?.close();
    if(stage)rmSync(stage,{force:true});release();}
}
