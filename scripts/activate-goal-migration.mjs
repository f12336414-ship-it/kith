import {activateGoalMigration,rollbackUnusedGoalMigration} from '../dist/adapters/storage/goal-migration-cutover.js';
const [action,workspace,rehearsal,expectedSnapshotSha256,...remaining]=process.argv.slice(2);
const [expectedCandidateLogicalSha256,confirmation]=action==='activate'?remaining:[undefined,...remaining];
if(!['activate','rollback'].includes(action)||!workspace||!rehearsal||!expectedSnapshotSha256||confirmation!=='--confirm-exact-snapshot'||remaining.length!==(action==='activate'?2:1)){
  console.error('Usage: activate WORKSPACE REHEARSAL SNAPSHOT_SHA256 REVIEWED_CANDIDATE_SHA256 --confirm-exact-snapshot | rollback WORKSPACE REHEARSAL SNAPSHOT_SHA256 --confirm-exact-snapshot');
  process.exitCode=1;
}else{
  const input={workspace,rehearsal,expectedSnapshotSha256,confirm:true};
  const result=await (action==='activate'?activateGoalMigration({...input,expectedCandidateLogicalSha256}):rollbackUnusedGoalMigration(input));
  console.log(JSON.stringify(result));
}
