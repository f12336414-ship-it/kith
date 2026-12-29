// Separate opt-in live test. It must never change production sandbox profiles or use real user material.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,copyFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {AcpEngine} from '../dist/adapters/engines/acp/acp-engine.js';
import {GoalAcpDockerSandbox} from '../dist/adapters/sandbox/goal-acp-docker-sandbox.js';
import {GoalAcpDockerCli} from '../dist/adapters/sandbox/goal-acp-docker-cli.js';
import {GoalNativeEgress} from '../dist/adapters/sandbox/goal-native-egress.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalResources} from '../dist/adapters/storage/sqlite-goal-resources.js';
import {SqliteGoalAcpResources} from '../dist/adapters/storage/sqlite-goal-acp-resources.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
const model='opencode/deepseek-v4.1-flash-free',expected='KITH_SMOKE_OK_42';
const cli=new GoalAcpDockerCli();
const reviewed=String(process.env.KITH_GOAL_OPENCODE_IMAGE??'');
assert.match(reviewed,/^sha256:[a-f0-9]{64}$/,'require pinned reviewed OpenCode image from the CI builder');
assert.equal(await cli.command(['image','inspect','kith-goal-opencode:2.6.7','--format','{{.Id}}']),reviewed);
const context=mkdtempSync(join(tmpdir(),'kith-opencode-free-smoke-'));
let image;
try{
  copyFileSync('tests/goal-opencode-free-fixture/acp-entry.mjs',join(context,'acp-entry.mjs'));
  for(const name of ['goal-acp-guest-relay','goal-acp-guest-proxy','goal-acp-relay-frame','goal-acp-guest-tunnels'])copyFileSync('dist/adapters/sandbox/'+name+'.js',join(context,name+'.js'));
  writeFileSync(join(context,'package.json'),'{"type":"module"}');
  writeFileSync(join(context,'Dockerfile'),'FROM kith-goal-opencode:2.6.7 AS reviewed\nFROM node:24-bookworm-slim\nCOPY --from=reviewed /usr/local/bin/opencode /usr/local/bin/opencode\nCOPY *.js *.mjs package.json /opt/kith/\n');
  const built=spawnSync('docker',['--host=unix:///var/run/docker.sock','build','-t','kith-opencode-free-smoke:local',context],{stdio:'inherit'});
  assert.equal(built.status,0,'smoke image build failed');
  image=(await cli.command(['image','inspect','kith-opencode-free-smoke:local','--format','{{.Id}}'])).replace(/^sha256:/,'');
  assert.match(image,/^[a-f0-9]{64}$/);
}finally{rmSync(context,{recursive:true,force:true});}
const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
new SqliteGoalResources(db);
const journal=new SqliteGoalAcpResources(db,(a,n)=>port.attemptActive(a.id,a.leaseToken,n)),sandbox=new GoalAcpDockerSandbox(journal,cli,()=>3);
kernel.createGoal({id:'free-smoke',kind:'once',title:'synthetic fixture',objective:'verify one ACP round trip',acceptance:['synthetic marker'],constraints:['no private data or external actions'],authorizationRef:null,triggerSpec:null});
assert.ok(kernel.registerWorker({id:'fixture',revision:'v1',lifecycle:'permanent',runId:null,expiresAt:null,maxConcurrency:1,readOnly:true,bindings:{skills:[{id:'fixture',version:'1'}],mcp:[]}},
  {skills:[{id:'fixture',version:'1',enabled:true,provides:['compute'],requiresMcp:[]}],mcp:[]},0));
const run=kernel.trigger('free-smoke','manual',[{key:'synthetic',objective:'one reply',acceptance:['marker'],capabilities:['compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}],1);
const task=port.listTasks(run.id)[0],attempt=port.claim(task.id,2,100000).attempt;
const stop=new AbortController(),deadline=AbortSignal.any([stop.signal,AbortSignal.timeout(90000)]),egress=new GoalNativeEgress(['opencode.ai']);
let tunnels=0,usageVerified=false,forbidden=false,containerId;
const refuse=()=>{forbidden=true;stop.abort();throw Error('Unexpected live smoke protocol or egress operation');};
const factory=sandbox.factory(attempt,image,{active:()=>!deadline.aborted&&port.attemptActive(attempt.id,attempt.leaseToken,3),
  async tunnel(host,port,signal){if(host!=='opencode.ai'||port!==443)refuse();const tunnel=await egress.open(host,port,AbortSignal.any([signal,deadline]));tunnels++;return tunnel;},
  model:async()=>refuse(),mcp:async()=>refuse()},false);
const observed={async open(options){
  const physical=await factory.open(options),requests=new Map();let bound,activeModel,modelConfigId,sessionCount=0,promptCount=0;
  function modelOption(options){const models=(options??[]).filter(o=>o.category==='model');if(models.length!==1||models[0].type!=='select')return refuse();modelConfigId=models[0].id;return models[0].currentValue;}
  function tap(handle){let pending='';const decoder=new TextDecoder();
    return new TransformStream({transform(chunk,controller){pending+=decoder.decode(chunk,{stream:true});assert.ok(pending.length<=2000000,'ACP observation exceeded bound');
      let index;while((index=pending.indexOf('\n'))>=0){const line=pending.slice(0,index);pending=pending.slice(index+1);if(line.trim())handle(JSON.parse(line));}controller.enqueue(chunk);}});}
  const outbound=tap(msg=>{
    if(!['initialize','session/new','session/set_config_option','session/prompt','session/cancel'].includes(msg.method))refuse();
    if(msg.id!==undefined)requests.set(msg.id,msg.method);
    if(msg.method==='session/new'&&(++sessionCount!==1||msg.params?.cwd!=='/work'||msg.params?.mcpServers?.length!==0))refuse();
    if(msg.method==='session/prompt'){const blocks=msg.params?.prompt;
      if(++promptCount!==1||!bound||msg.params?.sessionId!==bound||activeModel!==model||!Array.isArray(blocks)||blocks.length!==1||blocks[0].type!=='text'||blocks[0].text!=='Reply exactly: '+expected)refuse();}
    if(msg.method==='session/set_config_option'&&(msg.params?.value!==model||msg.params?.configId!==modelConfigId||msg.params?.sessionId!==bound))refuse();
  });
  const inbound=tap(msg=>{
    if(msg.id!==undefined&&msg.method)refuse();
    const method=requests.get(msg.id);if(method&&msg.result){requests.delete(msg.id);
      if(method==='session/new'){bound=msg.result.sessionId;activeModel=modelOption(msg.result.configOptions);if(!bound||activeModel!==model)refuse();}
      if(method==='session/set_config_option'){activeModel=modelOption(msg.result.configOptions);if(activeModel!==model)refuse();}
    }
    const update=msg?.params?.update;
    if(msg.method==='session/request_permission'||update?.sessionUpdate==='tool_call'||update?.sessionUpdate==='tool_call_update')refuse();
    if(update?.sessionUpdate==='config_option_update'&&bound&&(msg.params.sessionId!==bound||modelOption(update.configOptions)!==model))refuse();
    if(update?.sessionUpdate==='usage_update'){
      if(promptCount!==1||msg.params.sessionId!==bound||update.cost?.currency!=='USD'||update.cost?.amount!==0||typeof update.used!=='number'||!Number.isFinite(update.used)||update.used<0)refuse();
      if(update.used>0)usageVerified=true;
    }
  });
  void outbound.readable.pipeTo(physical.writable).catch(()=>stop.abort());
  return {...physical,readable:physical.readable.pipeThrough(inbound),writable:outbound.writable};
}};
const engine=new AcpEngine({preset:'custom',model},undefined,undefined,25000,undefined,undefined,observed);
let session;
try{
  session=await engine.createSession({lane:'task',taskId:task.id,cwd:'/work',mcpServers:[],signal:deadline,onPermission:async()=>{forbidden=true;stop.abort();return {outcome:'cancelled'};}});
  assert.equal(session.metadata.currentModel,model,'never prompt a fallback model');
  const resource=journal.outstanding().find(r=>r.attemptId===attempt.id);containerId=resource?.containerId;
  assert.ok(containerId);const [actual]=JSON.parse(await cli.command(['container','inspect',containerId]));
  assert.equal(actual.HostConfig.NetworkMode,'none');assert.equal(actual.HostConfig.ReadonlyRootfs,true);assert.ok(actual.Mounts.every(m=>m.Type==='tmpfs'));
  const result=await session.prompt('Reply exactly: '+expected);
  assert.equal(result.text.trim(),expected);assert.equal(result.model,model);assert.equal(result.stopReason,'end_turn');assert.equal(result.toolCalls,0);assert.equal(forbidden,false);assert.ok(tunnels>0,'real official provider tunnel not observed');
  assert.ok(usageVerified,'official client did not emit positive usage with zero USD cost');
  console.log('Official signed-out OpenCode free ACP: exact model, reply, zero USD session usage, no tools, reviewed egress only');
}finally{
  await session?.close().catch(()=>{});await engine.dispose().catch(()=>{});
  for(const resource of journal.outstanding())assert.ok(await sandbox.reclaim(resource),'physical cleanup failed');
  if(containerId)assert.ok(await cli.absent(containerId),'smoke container still exists');
  assert.equal(journal.outstanding().length,0);db.close();
  console.log('Free ACP smoke: verified physical container stop');
}
