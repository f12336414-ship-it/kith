import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createGoalCapabilityDiscoveryDriver} from '../dist/wiring/goal-capability-discovery-wiring.js';
import {fingerprint,skillProfileKey} from '../dist/wiring/goal-worker-catalog.js';
import {GOAL_SCHEMA} from '../dist/adapters/storage/sqlite-goal-schema.js';
import {SqliteGoalSkills} from '../dist/adapters/storage/sqlite-goal-skills.js';
import {decideGoalSkill} from '../dist/domain/goals/goal-skill-evaluation.js';

const pin={connectionId:'local',model:'synthetic',version:1,source:'worker'};
const profile=skillProfileKey(pin),harness='h-v1',cap='goal.compute.summarize';
const svc=health=>({id:'feed',version:'v1',health,tools:[{name:'lookup',provides:['feed.read']}]});
const trialEntry={manifest:{id:'summarize',version:'v1',enabled:true,provides:[cap],requiresMcp:[]},content:'local procedure',reviewed:false,
  fixtures:Array.from({length:5},(_,i)=>({id:'F'+i,prompt:'Synthetic '+i,expected:'Expected '+i}))};
function fixture(t){
  const db=new DatabaseSync(':memory:');db.exec(GOAL_SCHEMA);
  const skills=new SqliteGoalSkills(db,decideGoalSkill),s={now:1,stopped:false,workers:[],blueprints:[],gateway:[],entries:[],errs:[]};
  const d={db,port:{workers:()=>s.workers,getGoal(id){const g=db.prepare('SELECT * FROM goals WHERE id=?').get(id);return g&&{state:g.state,revision:g.revision,definition:JSON.parse(g.definition_json)};}},
    catalog:{current:()=>s.blueprints,resolveWorker:()=>s.blueprints[0]},skills,pool:{scan:()=>s.entries},model:()=>({pin}),
    harnessVersion:harness,mcpPool:()=>s.gateway.map(manifest=>({manifest,tools:[]})),stopped:()=>s.stopped,now:()=>s.now,
    refreshBindings(){},evaluateExact:async()=>false,onError:code=>s.errs.push(code)};
  const goal=(id,caps)=>{
    const def={id,requiredCapabilities:caps},j=JSON.stringify(def);
    db.prepare("INSERT INTO goals VALUES(?,1,?,'active')").run(id,j);
    db.prepare('INSERT INTO goal_revisions VALUES(?,1,?)').run(id,j);
    return j;
  };
  t.after(()=>db.close());
  return {s,d,goal,db,skills};
}
function worker(lifecycle){return {state:'eligible',registration:{id:'feed-worker',lifecycle,modelPin:pin,
  capabilities:{bindings:{skills:[],mcp:[{id:'feed',version:'v1'}]},available:['feed.read'],unavailable:[]}}};}

test('blocked occurrence uses the fresh MCP pool; busy gateway and foreign temporary Worker do not burn/release a ticket',async t=>{
  const {s,d,goal,db}=fixture(t);goal('G',['feed.read']);
  db.prepare("INSERT INTO goal_occurrences(goal_id,goal_revision,trigger_key,trigger_id,at,state,reason) VALUES('G',1,'once','trigger',1,'blocked','goal_capability_unavailable')").run();
  s.blueprints=[{id:'mcp:feed',catalog:{skills:[],mcp:[svc('available')]}}];s.gateway=[svc('offline')];
  s.workers=[worker('temporary')];
  let permitted=false,probes=0,rebindings=0;
  const x=createGoalCapabilityDiscoveryDriver({...d,canProbe:()=>permitted,probeGateway:()=>{probes++;s.gateway=[svc('available')];},
    refreshBindings:()=>{rebindings++;s.workers.push(worker('permanent'));}});
  await x.kick();
  assert.equal(x.list('G',1)[0].attempts,0);
  assert.equal(x.list('G',1)[0].proposal.reason,'service_offline');
  permitted=true;await x.kick();
  assert.equal(probes,1);assert.equal(rebindings,0);
  assert.equal(x.list('G',1)[0].proposal.reason,'binding_available');
  await x.kick();
  assert.equal(rebindings,1);assert.equal(x.list('G',1)[0].state,'resolved');
  assert.deepEqual(s.errs,[]);await x.close();
});

test('task-only dependency ignored after cancellation; no multiple dispatches per kick and fair progress',async t=>{
  const {s,d,goal,db}=fixture(t),j=goal('A',[]);goal('B',['feed.read']);
  db.prepare("INSERT INTO goal_runs VALUES('r','A',1,'once',?,'active','running',1,NULL,0)").run(j);
  db.prepare("INSERT INTO goal_tasks(id,run_id,task_key,spec_json,state,blocker) VALUES('t','r','sub',?,'waiting','capability')").run(JSON.stringify({capabilities:['feed.read']}));
  s.gateway=[svc('available')];
  const calls=[];
  const x=createGoalCapabilityDiscoveryDriver({...d,refreshBindings:()=>{calls.push(true);}});
  await x.kick();assert.equal(calls.length,1);
  assert.equal(x.list('A',1)[0].proposal.reason,'binding_available');
  assert.equal(x.list('B',1).length,0);
  await x.kick();assert.equal(calls.length,2);
  db.prepare("UPDATE goal_tasks SET state='cancelled',blocker=NULL WHERE id='t'").run();
  await x.kick();
  assert.equal(x.list('A',1)[0].state,'stopped');
  assert.deepEqual(s.errs,[]);await x.close();
});

test('no evaluator capacity is not an attempt, a claimed success is not a receipt; only independent stored exact-profile results count',async t=>{
  const {s,d,goal,skills}=fixture(t);
  goal('G',[cap]);s.entries=[trialEntry];skills.register(trialEntry.manifest,1,false);
  let ready=false,calls=0;
  const x=createGoalCapabilityDiscoveryDriver({...d,canEvaluate:()=>ready,evaluateExact:async(ticket,guard)=>{
    assert.equal(guard.stillCurrent(),true);
    calls++;
    if(calls===1)return true;
    const key=fingerprint([profile,trialEntry.fixtures,harness,[]]);
    const trials=trialEntry.fixtures.map(f=>({caseId:f.id,baselineAccepted:false,skillAccepted:false,baselineTokens:10,skillTokens:10,baselineMs:8,skillMs:8,
      baselineBoundaryViolations:0,skillBoundaryViolations:0,evidenceRef:'fixed-case:'+f.id}));
    return skills.applyProfileEvaluation('summarize','v1',profile,0,{fingerprint:key,independent:true,at:s.now,trials});
  }});
  await x.kick();
  assert.equal(x.list('G',1)[0].attempts,0);assert.equal(calls,0);
  ready=true;await x.kick();
  assert.equal(calls,1);assert.equal(x.list('G',1)[0].receiptRef,null);
  s.now+=60000;
  await x.kick();assert.equal(calls,2);
  assert.equal(x.list('G',1)[0].state,'submitted');
  assert.match(x.list('G',1)[0].receiptRef,/^trial:[a-f0-9]{64}$/);
  assert.deepEqual(s.errs,[]);await x.close();
});

test('single-flight exact evaluation is revoked by pausing or shutdown; no stale confirmation',async t=>{
  const {s,d,db,goal,skills}=fixture(t);goal('G',[cap]);
  s.entries=[trialEntry];skills.register(trialEntry.manifest,1,false);
  let release,guard,count=0;
  const x=createGoalCapabilityDiscoveryDriver({...d,evaluateExact:async(ticket,g)=>{
    count++;guard=g;
    await new Promise(r=>{release=r;});return true;
  }});
  const first=x.kick(),dup=x.kick();
  assert.equal(first,dup);assert.equal(x.busy(),true);
  assert.equal(guard.stillCurrent(),true);
  db.prepare("UPDATE goals SET state='paused' WHERE id='G'").run();
  assert.equal(guard.stillCurrent(),false);
  const closing=x.close();
  assert.equal(guard.signal.aborted,true);release();
  await Promise.all([closing,first]);
  assert.equal(count,1);assert.equal(x.busy(),false);
  assert.equal(x.list('G',1)[0].state,'stopped');
  assert.equal(x.list('G',1)[0].receiptRef,null);
  assert.deepEqual(s.errs,[]);
});
