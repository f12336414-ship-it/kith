import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalIncidents} from '../dist/adapters/storage/sqlite-goal-incidents.js';
import {canMoveIncident} from '../dist/domain/goals/goal-incident-state.js';
import {SqliteGoalIncidentDiagnostics} from '../dist/adapters/storage/sqlite-goal-incident-diagnostics.js';
import {GoalIncidentDiagnostics} from '../dist/runtime/goal-incident-diagnostics.js';
import {decideGoalIncidentDiagnostic} from '../dist/domain/goals/goal-incident-diagnostic-evidence.js';

const policy={maxChecks:4,maxAgeMs:10000,probeTimeoutMs:50,cooldownMs:5,backoffMs:10};
const owner={platform:'linux',boot:'b',namespace:'n',pid:1,start:'s'},other={...owner,pid:2};
function setup(t,p=policy){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const sanitize=s=>s.replaceAll('private-fixture','[redacted]'),i=new SqliteGoalIncidents(db,sanitize,canMoveIncident);
  const j=(identity=owner,gone=()=>false)=>new SqliteGoalIncidentDiagnostics(db,i,sanitize,decideGoalIncidentDiagnostic,p,identity,gone);
  const fault=(override={})=>i.report({attemptId:'a',taskId:'t',layer:'mcp',code:'tool_error',detail:'fixture failure',at:1,binding:{id:'s',version:'v1'},...override});
  return {db,i,j,fault};
}
const meta=()=>({kind:'mcp_metadata',serviceId:'s',version:'v1',health:'available',schemaDigest:'a'.repeat(64),evidenceRef:'catalog-proof'});
const fixture=(i,actual='bad',over={})=>({kind:'fixture',incidentId:i.id,faultCode:i.evidence.code,binding:i.evidence.binding,layer:'harness',
  reproduction:{fixture:'offline regression F',version:'v1',expected:'ok',actual,evidenceRef:'run1',independentlyVerified:true,...over}});

test('diagnostic recurrence merges into one durable bounded job; healthy MCP metadata does not prove a fault or external outcome',async t=>{
  const {i,j,fault}=setup(t,{...policy,maxChecks:2}),initial=fault(),d=j();let now=100,reads=0;
  const controller=new GoalIncidentDiagnostics(d,{mcpMetadata:async(b,s)=>{reads++;assert.equal(b.id,'s');s.throwIfAborted();return meta();}},()=>now);
  t.after(()=>controller.close());
  await controller.kick(false);
  assert.equal(d.get(initial.id),null);
  await controller.kick(true);
  assert.equal(reads,1);
  assert.equal(d.get(initial.id).state,'backoff');
  assert.equal(i.get(initial.id).confirmedLayer,null);
  const more=fault({at:2,attemptId:'another',taskId:'other'});
  assert.equal(more.id,initial.id);
  now=109;await controller.kick(true);
  assert.equal(reads,1);
  now=110;await controller.kick(true);
  assert.equal(reads,2);
  assert.equal(d.get(initial.id).state,'exhausted');
  assert.equal(i.get(initial.id).state,'blocked');
  assert.equal(i.get(initial.id).confirmedLayer,null);
  assert.equal(i.frameworkIssueDraft(initial.id),null);
  now=400;fault({at:3});await controller.kick(true);
  assert.equal(reads,2);assert.equal(d.history(initial.id).length,2);
});
test('only an exactly matched independently reproduced fixture creates an Issue draft; same verified passing fixture resolves the Incident only',t=>{
  const {i,j,fault}=setup(t),initial=fault(),d=j();
  let claim=d.claim(100);
  assert.equal(d.settle(claim,fixture(claim.incident,'bad',{independentlyVerified:false}),101),true);
  assert.equal(i.get(initial.id).confirmedLayer,null);assert.equal(i.frameworkIssueDraft(initial.id),null);
  claim=d.claim(111);assert.equal(d.settle(claim,fixture(claim.incident),112),true);
  assert.equal(i.get(initial.id).state,'reproduced');
  assert.equal(i.get(initial.id).confirmedLayer,'harness');
  assert.match(i.frameworkIssueDraft(initial.id).body,/offline regression F/);
  claim=d.claim(132);assert.equal(d.settle(claim,fixture(claim.incident,'ok',{fixture:'wrong regression',evidenceRef:'run2'}),133),true);
  assert.equal(i.get(initial.id).state,'reproduced');
  claim=d.claim(173);assert.equal(d.settle(claim,fixture(claim.incident,'ok',{version:'v2',evidenceRef:'run3'}),174),true);
  assert.equal(i.get(initial.id).state,'resolved');assert.equal(d.get(initial.id).state,'complete');
  assert.equal(i.frameworkIssueDraft(initial.id),null);
  assert.equal(i.get(initial.id).resolutionRef,'run3');
  assert.equal(d.claim(1000),null);
});
test('a newer occurrence invalidates a stale diagnostic result and redaction cannot turn a fixture into exact proof',t=>{
  const {i,j,fault}=setup(t),initial=fault(),d=j(),claim=d.claim(100);
  assert.equal(fault({at:2,attemptId:'new-attempt'}).id,initial.id);
  assert.equal(d.settle(claim,fixture(claim.incident),101),false);
  assert.equal(d.history(initial.id)[0].reason,'incident_changed');
  assert.equal(i.get(initial.id).confirmedLayer,null);
  const next=d.claim(111);
  assert.equal(d.settle(next,fixture(next.incident,'bad',{evidenceRef:'private-fixture'}),112),true);
  assert.equal(i.get(initial.id).confirmedLayer,null);
  assert.equal(d.history(initial.id)[1].observation.reproduction.independentlyVerified,false);
  assert.doesNotMatch(JSON.stringify(d.history(initial.id)),/private-fixture/);
});
test('restart cannot steal a live diagnostic slot on timeout; a proven-dead owner remains fenced and budget is retained',t=>{
  const {i,j,fault}=setup(t),initial=fault(),a=j(),b=j(other);
  const claim=a.claim(100);
  fault({taskId:'different',attemptId:'another',code:'different'});
  assert.equal(b.claim(2000),null);
  assert.equal(a.get(initial.id).state,'running');
  const recovered=j(other,()=>true);
  assert.equal(recovered.claim(2010),null);
  assert.equal(recovered.history(initial.id)[0].reason,'executor_gone');
  assert.equal(a.settle(claim,fixture(claim.incident),2011),false);
  assert.equal(i.get(initial.id).confirmedLayer,null);
  const next=recovered.claim(2020);
  assert.ok(next);
  assert.notEqual(next.token,claim.token);
  assert.equal(recovered.settle(next,{kind:'unavailable',reason:'no_reviewed_probe'},2021),true);
});
test('low-priority preemption aborts probes but retains the global slot until actual settlement',async t=>{
  const {i,j,fault}=setup(t),initial=fault(),d=j();let now=100,signal,complete;
  const pending=new Promise(r=>{complete=r;});
  const controller=new GoalIncidentDiagnostics(d,{mcpMetadata:(_binding,s)=>{signal=s;return pending;}},()=>now);
  t.after(()=>controller.close());
  const active=controller.kick(true);
  assert.ok(signal);
  controller.kick(false);
  assert.equal(signal.aborted,true);
  assert.equal(d.get(initial.id).state,'running');
  assert.equal(d.claim(200),null);
  now=101;complete(meta());await active;
  assert.equal(d.history(initial.id)[0].reason,'probe_cancelled');
  assert.equal(i.get(initial.id).confirmedLayer,null);
});
test('physical stop evidence and a late model-independent regression never falsely mark the original fault resolved',t=>{
  const {i,j,fault}=setup(t),initial=fault({layer:'environment',binding:undefined}),d=j(),c=d.claim(100);
  assert.equal(d.settle(c,{kind:'environment_stop',attemptId:'a',stopped:true,evidenceRef:'container-absent'},101),true);
  assert.equal(i.get(initial.id).confirmedLayer,null);
  const next=d.claim(111);
  assert.equal(d.settle(next,fixture(next.incident),200),false);
  assert.equal(d.history(initial.id)[1].reason,'probe_timeout');
  assert.equal(i.get(initial.id).confirmedLayer,null);
});
