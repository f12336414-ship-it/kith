// Read-only distribution/lock review. This intentionally does not install or import MXC.
import {readFileSync,statSync} from 'node:fs';
import {GOAL_MXC_PIN,GoalMxcQualification,verifyGoalMxcDistribution,reviewGoalMxcLock} from '../dist/adapters/sandbox/goal-mxc-qualification.js';
const args=process.argv.slice(2);
function option(name){
  const index=args.indexOf(name);
  if(index<0)return null;
  if(!args[index+1]||args[index+1].startsWith('--')||args.lastIndexOf(name)!==index)throw Error('Invalid qualification argument');
  return args[index+1];
}
for(let i=0;i<args.length;i+=2)if(!['--archive','--lock'].includes(args[i]))throw Error('Usage: probe-goal-mxc.mjs [--archive PINNED_TGZ] [--lock NPM_LOCK]');
function file(name,max){
  const p=option(name);
  if(!p)return null;
  const stat=statSync(p);
  if(!stat.isFile()||stat.size>max)throw Error('Invalid qualification input file');
  return readFileSync(p);
}
const archive=file('--archive',GOAL_MXC_PIN.archiveBytes),lock=file('--lock',2097152);
const archiveProof=archive?verifyGoalMxcDistribution(archive):undefined,lockProof=lock?reviewGoalMxcLock(lock):undefined;
console.log(JSON.stringify(new GoalMxcQualification().report(archiveProof??undefined,lockProof??undefined),null,2));
if(archive&&!archiveProof||lock&&!lockProof)process.exitCode=2;
