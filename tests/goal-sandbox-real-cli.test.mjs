import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalModelSlots} from '../dist/adapters/storage/sqlite-goal-model-slots.js';
import {createGoalSandboxBackends,dockerSandboxProfileRef} from '../dist/wiring/goal-sandbox-backend-wiring.js';
import {GoalAcpDockerCli} from '../dist/adapters/sandbox/goal-acp-docker-cli.js';
import {AcpEngine} from '../dist/adapters/engines/acp/acp-engine.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';

// verify-real-sandbox.mjs builds this exact local fixture image and supplies its immutable digest.
// A missing local Docker installation is allowed to skip only when the fixture was not provisioned.
const fixtureImage=process.env.KITH_GOAL_ACP_FIXTURE_IMAGE;
test('real Docker ACP through generic sandbox registry verifies placement, Worker and auxiliary isolation, and physical owner stop',
  {skip:!fixtureImage,timeout:90000},async t=>{
    const image=fixtureImage.replace(/^sha256:/,'');
    assert.match(image,/^[a-f0-9]{64}$/);
    const profile={kind:'acp-api',imageId:image},ref=dockerSandboxProfileRef(profile);
    const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
    new SqliteGoalResources(db);
    const slots=new SqliteGoalModelSlots(db);
    const registry=createGoalSandboxBackends({db,scopeActive:(a,n)=>port.attemptActive(a.id,a.leaseToken,n),now:()=>3,dockerProfiles:()=>[profile]});
    const cli=new GoalAcpDockerCli(),engines=[],owners=[];
    t.after(async()=>{
      try{
        for(const engine of engines)await engine.dispose().catch(()=>{});
        for(const owner of owners)await registry.recoverOwner(owner);
      }finally{db.close();}
    });
    kernel.createGoal({id:'real-sandbox',kind:'once',title:'isolated fixture',objective:'verify actual isolation',acceptance:['fixture proof'],constraints:['no real external actions'],authorizationRef:null,triggerSpec:null});
    assert.ok(kernel.registerWorker({id:'fixture-worker',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,sandboxProfile:ref,sandboxRequirement:'isolated_environment',
      executionKind:'acp-api',executionImageId:image,bindings:{skills:[{id:'compute',version:'1'}],mcp:[]}},
    {skills:[{id:'compute',version:'1',enabled:true,provides:['goal.compute'],requiresMcp:[]}],mcp:[]},0));
    const run=kernel.trigger('real-sandbox','manual',[{key:'fixture',objective:'test the actual sandbox',acceptance:['fixture proof'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],1);
    const task=port.listTasks(run.id)[0],attempt=port.claim(task.id,2,100000).attempt;
    const pin={connectionId:'synthetic-aux-model',version:1,name:'fixture',model:'fixture',source:'worker'};
    assert.ok(port.syncModelCapacity(1,[{connectionId:pin.connectionId,connectionVersion:pin.version,capacity:1}]));
    const id=slots.reserve(pin,'planner',2);
    assert.ok(id);
    const selections=[
      {owner:{scope:'attempt',id:attempt.id,taskId:task.id,leaseToken:attempt.leaseToken},active:()=>port.attemptActive(attempt.id,attempt.leaseToken,3),table:'goal_acp_resources',key:'attempt_id'},
      {owner:{scope:'auxiliary',id,taskId:'aux:'+id,leaseToken:id},active:()=>slots.active(id,pin),table:'goal_aux_acp_resources',key:'slot_id'}
    ];
    for(const selection of selections){
      const {owner,active,table,key}=selection;owners.push(owner);
      const att=await registry.attest(ref);
      assert.equal(att?.availability.state,'ready');assert.equal(att.availability.stage,'preflight');
      assert.deepEqual(att.descriptor.ref,ref);
      assert.equal(att.descriptor.isolation,'container');
      assert.equal(JSON.stringify(att.descriptor).includes(image),false,'generic identity must not disclose image digest');
      let modelCalls=0,mcpCalls=0;
      const services={active,model:async input=>{modelCalls++;assert.equal(input.messages[0].content,'fixture');return {text:'host-model'};},
        mcp:async input=>{mcpCalls++;assert.equal(input.name,'fixture.read');return {text:'host-tool'};}};
      const proof={instanceId:att.availability.instanceId,proofRevision:att.availability.proofRevision};
      const engine=new AcpEngine({preset:'custom'},undefined,undefined,15000,undefined,undefined,registry.transport(ref,owner,services,proof));engines.push(engine);
      const session=await engine.createSession({lane:'task',taskId:owner.taskId,cwd:'/work',mcpServers:[],onPermission:async()=>({outcome:'cancelled'})});
      const persisted=registry.placement(owner);
      assert.deepEqual(persisted.ref,ref);assert.deepEqual(persisted.placement,proof);
      assert.equal(persisted.enforcementVerified,true);assert.equal(persisted.state,'active');assert.equal(registry.ownerActive(owner),true);
      const r=db.prepare('SELECT * FROM '+table+' WHERE '+key+'=?').get(owner.id);
      assert.ok(r?.container_id);assert.equal(r.start_admitted,1);assert.equal(r.auth_volume_json,null);
      const containerId=String(r.container_id);
      assert.equal(await cli.absent(containerId),false,'an actual physical guest must be present while the ACP connection is active');
      // Inspect only the host-created synthetic fixture container, never user containers or credentials.
      const [actual]=JSON.parse(await cli.command(['container','inspect',containerId]));
      assert.equal(actual.HostConfig.ReadonlyRootfs,true);assert.equal(actual.HostConfig.NetworkMode,'none');
      assert.equal(actual.HostConfig.Privileged,false);
      assert.equal(actual.Mounts.some(m=>m.Type!=='tmpfs'),false,'no host bind, Docker socket or credential volume may enter an API ACP guest');
      const reply=JSON.parse((await session.prompt('isolate')).text);
      assert.equal(modelCalls,1);assert.equal(mcpCalls,1);
      assert.deepEqual(reply.model,{text:'host-model'});assert.deepEqual(reply.tool,{text:'host-tool'});
      assert.equal(reply.uid,65532);assert.equal(reply.readonly,true);assert.deepEqual(reply.network,['lo']);
      assert.equal(reply.hostMount,false);assert.equal(reply.credential,false);assert.match(reply.caps,/^0+$/);
      if(owner.scope==='attempt'){
        assert.ok(port.observe(attempt.id,attempt.leaseToken,'fixture observation',4));
        assert.equal(port.confirmStopped(attempt.id,'premature',5),false);
      }
      await session.close();
      assert.equal(await cli.absent(containerId),true,'stop must verify physical absence, not just the ACP connection closing');
      assert.equal(registry.ownerActive(owner),false);
      const final=registry.placement(owner);
      assert.equal(final.state,'stopped');assert.deepEqual(final.placement,proof);assert.equal(final.enforcementVerified,true);
      assert.equal(db.prepare('SELECT cleaned FROM '+table+' WHERE '+key+'=?').get(owner.id).cleaned,1);
      if(owner.scope==='attempt')assert.ok(port.confirmStopped(attempt.id,'verified sandbox stop',6));
      else assert.ok(slots.release(id));
    }
  });
