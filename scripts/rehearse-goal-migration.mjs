import {rehearseLegacyGoals} from '../dist/adapters/storage/goal-legacy-rehearsal.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
const [legacyDb,destination,projectsDir]=process.argv.slice(2);
if(!legacyDb||!destination){console.error('Usage: node scripts/rehearse-goal-migration.mjs LEGACY_DB NEW_DESTINATION [PROJECTS_DIR]');process.exitCode=1;}
else{
  const result=await rehearseLegacyGoals({legacyDb,destination,projectsDir},reduceGoalTask);
  console.log(JSON.stringify({pausedGoals:result.pausedGoals,importedMainMessages:result.importedMainMessages,pendingExternalActions:result.pendingExternalActions,activeLegacyTasks:result.activeLegacyTasks,activated:false}));
}
