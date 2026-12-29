import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {GoalLegacyReview} from '../dist/runtime/goal-legacy-review.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
import {scopeGoalForTrigger} from '../dist/contracts/goal-runtime-types.js';

const read='fixture.read',other='fixture.other',write='fixture.write';
const targetA='https://one.invalid/a',targetB='https://two.invalid/b';
const target=(capability,target,targetMatch='exact')=>({capability,target,targetMatch});
const scopeA={objective:'read A',acceptance:['proof A'],requiredCapabilities:[read],authorizationTargets:[target(read,targetA)]};
const scopeB={objective:'write B',acceptance:['proof B'],requiredCapabilities:[write],authorizationTargets:[target(write,targetB)]};
const trigger=(id,scope)=>({id,kind:'interval',startAt:1,intervalMs:60000,overlap:'queue',objective:scope.objective,scope});
const makeGoal=()=>({id:'legacy:fixture',kind:'recurring',title:'two scoped plans',objective:'A and B',acceptance:['proof'],constraints:[],authorizationRef:'root',
  requiredCapabilities:[read,other,write],triggerSpec:[trigger('read',scopeA),trigger('write',scopeB)]});
const spec=(capabilities,effectRisk='read_only')=>({key:'task',objective:'synthetic',acceptance:['proof'],capabilities,dependsOn:[],effectRisk,maxAttempts:1});
function fixture(t,definition=makeGoal()){
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port);
  t.after(()=>db.close());kernel.createGoal(definition);
  const rules=[{id:'A',...target(read,targetA),mode:'automatic',maxRisk:'low'},{id:'B',...target(read,targetB),mode:'automatic',maxRisk:'low'},
    {id:'writeB',...target(write,targetB),mode:'automatic',maxRisk:'high'},{id:'other',...target(other,targetB),mode:'automatic',maxRisk:'low'}];
  const root={id:'root',goalId:definition.id,goalRevision:1,revision:1,validFrom:0,validUntil:1000,revokedAt:null,rules};
  assert.ok(authority.installOwnerAuthorization(root));
  kernel.registerWorker({id:'w',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:2,readOnly:false,bindings:{skills:[{id:'s',version:'v1'}],mcp:[]}},
    {skills:[{id:'s',version:'v1',enabled:true,provides:[read,other,write,'goal.compute','goal.compute.special'],requiresMcp:[]}],mcp:[]},0);
  return {db,port,kernel,authority,root,definition};
}
const readOp=(target)=>({adapterId:'fixture',capability:read,target,argumentDigest:'b'.repeat(64),risk:'low',effect:'read',verified:true,systemBoundary:'permitted',reviewPreview:'synthetic read'});
test('explicit trigger capability ceiling enforced at both Kernel and storage admission, persisted scope not replaceable',t=>{
  const f=fixture(t),g=f.definition;
  assert.throws(()=>f.kernel.createGoal({...g,id:'untrusted',executionScope:scopeB}),/Invalid Goal/);
  assert.ok(f.port.enqueue(g.id,'read:one','read',1));
  const bad=spec([read,write],'possible_write');
  assert.throws(()=>f.kernel.trigger(g.id,'read:one',[bad],2),/trigger capability scope/);
  assert.throws(()=>f.port.startRun(g.id,'read:one',[bad],2),/trigger capability scope/);
  assert.throws(()=>f.kernel.trigger(g.id,'read:one',[spec([read,'goal.compute.special'])],2),/trigger capability scope/);
  assert.equal(f.port.listRuns(10).length,0);
  const run=f.kernel.trigger(g.id,'read:one',[spec([read,'goal.compute'])],2);
  assert.deepEqual(run.definition.executionScope,scopeA);
  assert.equal(scopeGoalForTrigger(run.definition,'write'),run.definition,'a selected Run cannot be rebound to another trigger');
  assert.deepEqual(f.port.getRun(run.id).definition.executionScope,scopeA);
  assert.equal(f.port.getGoal(g.id).definition.executionScope,undefined);
});

test('same-capability root grants are narrowed to the trigger target, including redirected reads, scope expansion and reconciliation',t=>{
  const f=fixture(t),g=f.definition;
  assert.ok(f.port.enqueue(g.id,'read:one','read',1));
  const run=f.kernel.trigger(g.id,'read:one',[spec([read])],2),task=f.port.listTasks(run.id)[0];
  const child=ids=>({id:'child',rootId:'root',rootRevision:1,goalId:g.id,goalRevision:1,runId:run.id,taskId:task.id,ruleIds:ids,maxRisk:'low',validUntil:900,revokedAt:null});
  assert.equal(f.authority.restrictToTask(child(['A','B']),3),false);
  assert.equal(f.authority.restrictToTask(child(['B']),3),false);
  assert.ok(f.authority.restrictToTask(child(['A']),3));
  const a=f.port.claim(task.id,4,100).attempt;
  const req=(target)=>({attemptId:a.id,leaseToken:a.leaseToken,taskAuthorizationId:'child',logicalActionKey:'read',operation:readOp(target),now:5});
  assert.equal(f.authority.authorize(req(targetB)).reason,'scope_unavailable');
  assert.equal(f.port.pendingScopeRequests().length,0);
  assert.equal(f.authority.authorize(req(targetA)).admitted,true);
  assert.equal(f.port.readTargetAllowed(req(targetA),targetA),true);
  assert.equal(f.port.readTargetAllowed(req(targetA),targetB),false);
  assert.equal(f.port.unknownActionScope({taskId:task.id,operation:readOp(targetB)},5),false);
  assert.equal(f.port.canCollaborate(a.id,a.leaseToken,{objective:'read another capability',acceptance:['proof'],capabilities:[other],remaining:'finish'},5),false);
  assert.equal(f.port.canCollaborate(a.id,a.leaseToken,{objective:'pure synthesis',acceptance:['proof'],capabilities:['goal.compute'],remaining:'finish'},5),true);
});
test('an old-style explicit capability scope without exact target cannot use the full Goal grant',t=>{
  const g=makeGoal();
  g.triggerSpec=[{...g.triggerSpec[0],scope:{objective:scopeA.objective,acceptance:scopeA.acceptance,requiredCapabilities:[read]}}];
  const f=fixture(t,g);f.port.enqueue(g.id,'read:one','read',1);
  const run=f.kernel.trigger(g.id,'read:one',[spec([read])],2),task=f.port.listTasks(run.id)[0];
  assert.equal(f.port.claim(task.id,3,100),null);
  assert.equal(f.port.listTasks(run.id)[0].blocker,'authorization_missing');
});

test('legacy review requires exact per-trigger target selection where the Goal proposes multiple same-capability resources',async t=>{
  const g=makeGoal(),first={id:'read',kind:'interval',startAt:1,intervalMs:60000,overlap:'queue',objective:'read A'};
  g.requiredCapabilities=['capability.unresolved'];g.triggerSpec=[first];
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  t.after(()=>db.close());kernel.createGoal(g);port.pauseGoal(g.id,true,1,0);
  const baseScope={triggerId:'read',objective:'read A',acceptance:['proof'],requiredCapabilities:[read]};
  const proposals=[target(read,targetA),target(read,targetB)].map(r=>({...r,maxRisk:'low',mode:'automatic'}));
  const review=targets=>new GoalLegacyReview({goal:id=>port.getGoal(id),legacy:()=>({sourceTable:'workstreams',originalState:'active',unmappedTriggerCount:0,historicalEffectCount:0,historicalWriteTaskCount:0,metadata:{objectiveEvidence:'project_snapshot'},history:[]}),
    capabilities:()=>[read],resources:()=>[target(read,targetA),target(read,targetB)],now:()=>1,sanitize:x=>x,
    open:()=>({prompt:async()=>({stopReason:'stop',toolCalls:0,text:JSON.stringify({acceptance:['proof'],capabilities:[read],authorizationTargets:proposals,triggerScopes:[{...baseScope,...(targets!==undefined?{authorizationTargets:targets}:{})}]})}),stop:async()=>({confirmed:true})}),revise:(def,rev)=>kernel.reviseGoal(def,rev)});
  assert.equal(await review(undefined).prepare(g.id,1),false);
  assert.equal(await review([target(read,'https://unknown.invalid')]).prepare(g.id,1),false);
  assert.equal(await review([target(read,targetA)]).prepare(g.id,1),true);
  const revised=port.getGoal(g.id);
  assert.equal(revised.state,'paused');
  assert.deepEqual(revised.definition.triggerSpec[0].scope.authorizationTargets,[target(read,targetA)]);
  assert.equal(port.root('root'),null,'review proposes but never grants');
});
