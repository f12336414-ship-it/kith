import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {SqliteGoalSandboxPolicy} from '../dist/adapters/storage/sqlite-goal-sandbox-policy.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';

function workspace(t){
  const dir=mkdtempSync(join(tmpdir(),'kith-sandbox-policy-')),path=join(dir,'candidate.db');
  let db;
  const reopen=()=>{db?.close();db=new DatabaseSync(path);return db;};
  t.after(()=>{db?.close();rmSync(dir,{recursive:true,force:true});});
  return reopen;
}
test('lane minimum cannot be silently downgraded when the configured Docker image vanishes across restart',t=>{
  const reopen=workspace(t);
  let policy=new SqliteGoalSandboxPolicy(reopen(),()=>1);
  assert.equal(policy.accept('task','controlled_api'),true);
  assert.equal(policy.accept('chat','controlled_api'),true);
  policy=new SqliteGoalSandboxPolicy(reopen(),()=>2);
  assert.equal(policy.accept('task','isolated_environment'),true);
  const elevated=policy.get('task');
  policy=new SqliteGoalSandboxPolicy(reopen(),()=>3);
  assert.equal(policy.accept('task','controlled_api'),false);
  assert.deepEqual(policy.get('task'),elevated);
  assert.equal(policy.accept('task','isolated_environment'),true);
  assert.equal(policy.accept('chat','controlled_api'),true,'task isolation must not impersonate a separate chat policy');
});
test('local versus independent container is not a monotonic trust change; exact owner revision authorizes only a deliberate change',t=>{
  const reopen=workspace(t);
  let db=reopen(),policy=new SqliteGoalSandboxPolicy(db,()=>1);
  assert.ok(policy.accept('task','local_isolated'));
  assert.equal(policy.accept('task','isolated_environment'),false);
  assert.equal(policy.accept('task','controlled_api',{expectedRevision:0,ownerRevision:1,requirement:'controlled_api'}),false);
  assert.equal(policy.accept('task','controlled_api',{expectedRevision:1,ownerRevision:1,requirement:'isolated_environment'}),false);
  const approve={expectedRevision:1,ownerRevision:1,requirement:'isolated_environment'};
  assert.ok(policy.accept('task','isolated_environment',approve));
  db=reopen();policy=new SqliteGoalSandboxPolicy(db,()=>2);
  assert.ok(policy.accept('task','isolated_environment',approve),'owner revision replay is idempotent');
  assert.equal(policy.accept('task','local_isolated'),false);
  assert.equal(policy.accept('task','controlled_api',{expectedRevision:2,ownerRevision:1,requirement:'controlled_api'}),false);
  assert.ok(policy.accept('task','controlled_api',{expectedRevision:2,ownerRevision:2,requirement:'controlled_api'}));
  assert.equal(db.prepare("SELECT count(*) n FROM goal_sandbox_lane_policy_history WHERE lane='task'").get().n,3);
});
const compute={id:'compute',version:'v1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
const legacyRegistration={id:'w',revision:'v1',modelPin:{connectionId:'fixture',version:1,model:'fixture',source:'worker'},executionKind:'acp-api',executionImageId:'b'.repeat(64),
  lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,capabilities:{bindings:{skills:[{id:compute.id,version:compute.version}],mcp:[]},available:['goal.compute'],unavailable:[]}};
function oldWorker(db){
  // Reconstructed actual previous schema: immutable Worker version predates the sandboxProfile/requirement fields.
  const json=JSON.stringify(legacyRegistration);
  db.prepare("INSERT INTO goal_workers VALUES(?,? ,?,'eligible',NULL)").run(legacyRegistration.id,legacyRegistration.revision,json);
  db.prepare('INSERT INTO goal_worker_versions VALUES(?,?,?)').run(legacyRegistration.id,legacyRegistration.revision,json);
}
test('an actual pre-policy Goal database with old ACP Worker versions bootstraps the isolated requirement',t=>{
  const reopen=workspace(t),db=reopen();
  new SqliteGoalKernel(db,reduceGoalTask);oldWorker(db);
  const next=reopen(),policy=new SqliteGoalSandboxPolicy(next);
  assert.equal(policy.get('task').source,'legacy_history');
  assert.equal(policy.get('task').requirement,'isolated_environment');
  assert.equal(policy.accept('task','controlled_api'),false);
  assert.equal(policy.accept('task','local_isolated'),false);
  assert.equal(policy.accept('task','isolated_environment'),true);
});
test('even an explicit lane default revision cannot weaken an existing Run carrying isolated historical work',t=>{
  const reopen=workspace(t),db=reopen(),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  oldWorker(db);
  kernel.createGoal({id:'g',kind:'once',title:'fixture',objective:'fixture',acceptance:['proof'],constraints:[],authorizationRef:null,triggerSpec:null,requiredCapabilities:['goal.compute']});
  const run=kernel.trigger('g','once',[{key:'t',objective:'fixture',acceptance:['proof'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const task=port.listTasks(run.id)[0],first=port.claim(task.id,2,100);
  assert.ok(first);port.interrupt(first.attempt.id,first.attempt.leaseToken,3,true);port.confirmStopped(first.attempt.id,'fixture stopped',4);
  const next=reopen(),policy=new SqliteGoalSandboxPolicy(next);
  assert.equal(policy.get('task').requirement,'isolated_environment');
  const exactOwner={expectedRevision:1,ownerRevision:1,requirement:'controlled_api'};
  assert.equal(policy.accept('task','controlled_api',exactOwner),false,'the existing Run must retain the already-used isolation floor');
  assert.equal(policy.accept('task','isolated_environment'),true);
  const recovered=new SqliteGoalKernel(next,reduceGoalTask);
  assert.ok(recovered.controlRun(run.id,'cancelling',recovered.getRun(run.id).controlRevision,5));
  assert.equal(recovered.getRun(run.id).state,'cancelled');
  assert.equal(policy.accept('task','controlled_api',exactOwner),true,'once the existing Run is settled, the authorized new default may apply');
});
test('explicit historical Run/Task minima survive even before any Worker attempt',t=>{
  const reopen=workspace(t),db=reopen(),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  kernel.createGoal({id:'g',kind:'once',title:'fixture',objective:'fixture',acceptance:['proof'],constraints:[],authorizationRef:null,triggerSpec:null,requiredCapabilities:['goal.compute']});
  const run=kernel.trigger('g','once',[{key:'t',objective:'fixture',acceptance:['proof'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],1);
  db.prepare("UPDATE goal_runs SET definition_json=json_set(definition_json,'$.sandboxRequirement','local_isolated') WHERE id=?").run(run.id);
  db.prepare("UPDATE goal_tasks SET spec_json=json_set(spec_json,'$.sandboxRequirement','isolated_environment') WHERE run_id=?").run(run.id);
  const policy=new SqliteGoalSandboxPolicy(reopen());
  assert.equal(policy.get('task').requirement,'conflict');
  for(const required of ['controlled_api','local_isolated','isolated_environment'])assert.equal(policy.accept('task',required),false);
});
