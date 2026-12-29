import {activateGoalMigration,rollbackUnusedGoalMigration} from '../dist/adapters/storage/goal-migration-cutover.js';
const [action,workspace,rehearsal,expectedSnapshotSha256,confirmation]=process.argv.slice(2);
if(!['activate','rollback'].includes(action)||!workspace||!rehearsal||!expectedSnapshotSha256||confirmation!=='--confirm-exact-snapshot'){
  console.error('Usage: node scripts/activate-goal-migration.mjs activate|rollback WORKSPACE REHEARSAL SNAPSHOT_SHA256 --confirm-exact-snapshot');
  process.exitCode=1;
}else{
  const input={workspace,rehearsal,expectedSnapshotSha256,confirm:true};
  const result=await (action==='activate'?activateGoalMigration(input):rollbackUnusedGoalMigration(input));
  console.log(JSON.stringify(result));
}
