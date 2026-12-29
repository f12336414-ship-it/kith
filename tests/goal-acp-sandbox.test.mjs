import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalAcpResources} from '../dist/adapters/storage/sqlite-goal-acp-resources.js';
import {GoalAcpDockerSandbox} from '../dist/adapters/sandbox/goal-acp-docker-sandbox.js';
import {AcpEngine} from '../dist/adapters/engines/acp/acp-engine.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
const image='a'.repeat(64),container='b'.repeat(64);
function setup(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  new SqliteGoalResources(db);
  const journal=new SqliteGoalAcpResources(db,()=>!port.isStopped());
  kernel.createGoal({id:'g',kind:'once',title:'g',objective:'g',acceptance:['proof'],constraints:[],authorizationRef:null,triggerSpec:null});
  kernel.registerWorker({id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,
    bindings:{skills:[{id:'s',version:'1'}],mcp:[]}},{skills:[{id:'s',version:'1',enabled:true,provides:['compute'],requiresMcp:[]}],mcp:[]},0);
  const run=kernel.trigger('g','once',[{key:'task',objective:'goal',acceptance:['proof'],capabilities:['compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:2}],1);
  const task=port.listTasks(run.id)[0],attempt=port.claim(task.id,2,100000).attempt;
  return {db,port,journal,attempt,task};
}
test('ACP resource admission, immutable container binding, lease fencing and stop proof',t=>{
  const {port,journal,attempt}=setup(t);
  const r=journal.reserve(attempt,'daemon',image,3);
  assert.ok(r);assert.equal(journal.reserve(attempt,'daemon',image,3),null);
  assert.equal(journal.bind(r.id,container),true);assert.equal(journal.bind(r.id,'c'.repeat(64)),false);
  assert.equal(journal.admitStart(r.id,attempt,4),true);
  assert.equal(journal.markStopped(r.id,'unproven',false),false);
  port.interrupt(attempt.id,attempt.leaseToken,5);
  assert.equal(port.confirmStopped(attempt.id,'premature',5),false);
  assert.equal(journal.admitStart(r.id,attempt,6),false);
  assert.equal(journal.markStopped(r.id,'verified exact absence',true),true);
  assert.equal(port.confirmStopped(attempt.id,'verified exact absence',7),true);
});
test('lost create is fenced from ever starting, late container cleanup remains durable',async t=>{
  const {port,journal,attempt}=setup(t);
  let exists=false,identity='daemon',removed=0;
  const cli={daemon:async()=>identity,checkImage:async()=>{},create:async()=>{throw Error('lost create');},find:async()=>exists?container:null,owned:async()=>true,absent:async()=>!exists,
    command:async()=>{removed++;exists=false;}};
  const sandbox=new GoalAcpDockerSandbox(journal,cli,()=>3);
  await assert.rejects(sandbox.factory(attempt,image).open({lane:'task',taskId:attempt.taskId,cwd:'/ignored',mcpServers:[],onPermission:async()=>({outcome:'cancelled'})}),/lost create/);
  const r=journal.outstanding()[0];
  assert.ok(r);assert.equal(r.startAdmitted,false);
  assert.equal(journal.bind(r.id,container),false);
  port.interrupt(attempt.id,attempt.leaseToken,5);
  assert.equal(port.confirmStopped(attempt.id,'never started',6),true);
  exists=true;identity='other';
  assert.equal(await sandbox.reclaim(r),false);assert.equal(removed,0);
  identity='daemon';assert.equal(await sandbox.reclaim(r),true);assert.equal(removed,1);
  assert.equal(journal.outstanding().length,0);
});
test('real Docker ACP handshake and prompt, isolation proof, confirmed teardown',{skip:!process.env.KITH_GOAL_ACP_FIXTURE_IMAGE},async t=>{
  const {port,journal,attempt,task}=setup(t);
  const sandbox=new GoalAcpDockerSandbox(journal,undefined,()=>3);
  let modelCalls=0,mcpCalls=0;
  const transport=sandbox.factory(attempt,process.env.KITH_GOAL_ACP_FIXTURE_IMAGE.replace(/^sha256:/,''),{active:()=>true,model:async input=>{modelCalls++;assert.equal(input.messages[0].content,'fixture');return {text:'host-model'};},mcp:async input=>{mcpCalls++;assert.equal(input.name,'fixture.read');return {text:'host-tool'};}});
  const engine=new AcpEngine({preset:'custom'},undefined,undefined,15000,undefined,undefined,transport);
  t.after(async()=>engine.dispose());
  const session=await engine.createSession({lane:'task',taskId:task.id,cwd:'/ignored',mcpServers:[],onPermission:async()=>({outcome:'cancelled'})});
  const result=JSON.parse((await session.prompt('isolate')).text);
  assert.equal(modelCalls,1);assert.equal(mcpCalls,1);assert.deepEqual(result.model,{text:'host-model'});assert.deepEqual(result.tool,{text:'host-tool'});
  assert.equal(result.uid,65532);assert.equal(result.readonly,true);
  assert.deepEqual(result.network,['lo']);assert.equal(result.hostMount,false);assert.equal(result.credential,false);assert.match(result.caps,/^0+$/);
  assert.equal(port.observe(attempt.id,attempt.leaseToken,'evidence',4),true);
  assert.equal(port.confirmStopped(attempt.id,'premature',5),false);
  await session.close();
  assert.equal(journal.outstanding().length,0);
  assert.equal(port.confirmStopped(attempt.id,'verified sandbox stop',6),true);
});
