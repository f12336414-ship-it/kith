import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {GoalCapabilityDiscovery,planGoalCapabilityDiscovery as plan} from '../dist/runtime/goal-capability-discovery.js';
import {SqliteGoalCapabilityDiscovery} from '../dist/adapters/storage/sqlite-goal-capability-discovery.js';

const cap='goal.compute.brief',k={goalId:'g',goalRevision:1,capability:cap};
const svc=(health='available')=>({id:'news',version:'r1',health,tools:[{name:'lookup',provides:['news.lookup']}]});
const skill=(provides=[cap],deps=[])=>({id:'brief',version:'v1',enabled:true,provides,requiresMcp:deps});
const dep={serviceId:'news',tool:'lookup'};
const ids=['case-4','case-2','case-5','case-3','case-1'];
const view=(overrides={})=>({registered:[],profileKey:'profile-A',verified:{skills:[],mcp:[]},skills:[],...overrides});
const sample=view({verified:{skills:[skill()],mcp:[]}});
const at=(now,stopped=false)=>({now,stopped});

test('registered is factual, bindings are exact and do not confer Task authority',()=>{
  assert.equal(plan(cap,view({registered:[cap]})).reason,'registered');
  const s=skill([cap],[dep]),m=svc();
  const r=plan(cap,view({verified:{skills:[s,s],mcp:[m,m]}}));
  assert.equal(r.reason,'binding_available');
  assert.deepEqual(r.bindings,{skills:[{id:'brief',version:'v1'}],mcp:[{id:'news',version:'r1'}]});
  assert.ok(r.evidence.some(x=>x.kind==='mcp'&&x.tool==='lookup'&&x.version==='r1'));
  assert.ok(r.checks.includes('apply_existing_goal_authority'));
  assert.equal(plan('news.look',view({verified:{skills:[],mcp:[m]}})).reason,'not_in_pool');
  assert.equal(plan('capability.unresolved',view()).action,null);
});

test('offline, deficient dependencies, candidates, conflicting versions and disabled items are not conflated',()=>{
  const x={manifest:skill([cap],[dep]),review:'candidate',fixedFixtureIds:ids};
  const v=health=>view({skills:[x],verified:{skills:[],mcp:[svc(health)]}});
  assert.equal(plan(cap,v('offline')).action,'probe_gateway_metadata');
  assert.equal(plan(cap,v('degraded')).reason,'service_offline');
  assert.equal(plan('news.lookup',v('offline')).reason,'service_offline');
  const missing=plan(cap,view({skills:[x]}));
  assert.equal(missing.reason,'dependency_missing');
  assert.ok(missing.evidence.some(e=>e.tool==='lookup'&&e.status==='missing'&&e.version===null));
  assert.equal(plan(cap,v('available')).action,'evaluate_fixed_fixtures');
  const uncertain=plan('news.lookup',view({verified:{skills:[],mcp:[svc(),{...svc(),version:'r2'}]}}));
  assert.equal(uncertain.reason,'binding_unavailable');
  assert.equal(uncertain.action,null);
  const retired=plan(cap,view({skills:[{...x,review:'excluded'}]}));
  assert.equal(retired.action,null);
  assert.equal(retired.reason,'binding_unavailable');
});

test('independent fixture gate and pinned acquisition proposal cannot install or certify anything',()=>{
  const x={manifest:skill(),review:'candidate'};
  for(const fixedFixtureIds of [[],ids.slice(0,4),['same','same','case-3','case-4','case-5']]){
    const r=plan(cap,view({skills:[{...x,fixedFixtureIds}]}));
    assert.equal(r.reason,'candidate_skill');
    assert.equal(r.action,null);
  }
  const good={kind:'skill',sourceId:'owner-index',itemId:'brief',revision:'v1',sha256:'a'.repeat(64),provides:[cap]};
  const r=plan(cap,view({approvedSources:[{...good,sha256:'bad'},good,good,{...good,provides:['wrong']},{...good,sourceId:'https://bad?token=secret'}]}));
  assert.equal(r.reason,'not_in_pool');
  assert.equal(r.action,null);
  assert.equal(r.bindings,null);
  assert.deepEqual(r.sources,[{kind:'skill',sourceId:'owner-index',itemId:'brief',revision:'v1',sha256:good.sha256}]);
  assert.ok(r.checks.includes('independent_sandbox_verification'));
});

test('reopen file-backed journal: one retry ticket, stable idempotency key, stale receipt fenced, registry evidence still required',t=>{
  const dir=mkdtempSync(join(tmpdir(),'kith-gap-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'state.sqlite');
  let db=new DatabaseSync(path),j=new SqliteGoalCapabilityDiscovery(db),service=new GoalCapabilityDiscovery(j,3,100);
  const a=service.observe(k,sample,at(10));
  assert.equal(a.ticket.action,'refresh_bindings');
  const dup=service.observe(k,sample,at(11));
  assert.equal(dup.ticket,null);
  assert.equal(dup.record.revision,a.record.revision);
  db.close();
  db=new DatabaseSync(path);j=new SqliteGoalCapabilityDiscovery(db);
  service=new GoalCapabilityDiscovery(j,32,100);
  const b=service.observe(k,sample,at(110));
  assert.equal(b.record.attempts,2);
  assert.equal(b.record.attemptLimit,3);
  assert.equal(b.ticket.idempotencyKey,a.ticket.idempotencyKey);
  assert.equal(service.acknowledge(a.ticket,'verified:a',111),false);
  assert.equal(service.acknowledge(b.ticket,'review:db-receipt',111),true);
  assert.equal(service.observe(k,sample,at(999)).record.state,'submitted');
  assert.equal(service.observe(k,sample,at(1000)).ticket,null);
  const r=service.observe(k,view({registered:[cap]}),at(1001));
  assert.equal(r.record.state,'resolved');
  assert.equal(j.list('g',1).length,1);
  const again=service.observe(k,sample,at(1010));
  assert.notEqual(again.ticket.idempotencyKey,a.ticket.idempotencyKey,'a new gap episode is not the old completed command');
  db.close();
});

test('stop and budget are durable, idle observations do not consume budget; verified evidence can still resolve',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const j=new SqliteGoalCapabilityDiscovery(db),s=new GoalCapabilityDiscovery(j,2,10);
  assert.equal(s.observe(k,sample,at(0,true)).record.state,'stopped');
  assert.equal(s.observe(k,sample,at(1,true)).record.attempts,0);
  const a=s.observe(k,sample,at(2));
  assert.equal(a.record.attempts,1);
  assert.equal(s.observe(k,sample,at(3,true)).ticket,null);
  assert.equal(s.acknowledge(a.ticket,'late:stopped',4),false);
  assert.equal(s.observe(k,sample,at(5)).ticket,null);
  assert.equal(s.observe(k,sample,at(12)).record.attempts,2);
  assert.equal(s.observe(k,sample,at(32)).record.state,'exhausted');
  assert.equal(s.observe(k,sample,at(999)).ticket,null);
  assert.equal(s.observe(k,view({registered:[cap]}),at(1000)).record.state,'resolved');
  const absent=s.observe({...k,capability:'absent.read'},view(),at(2000));
  assert.equal(absent.record.attempts,0);
  assert.equal(absent.ticket,null);
  assert.equal(s.observe({...k,capability:'absent.read'},view(),at(3000)).record.revision,absent.record.revision);
});

test('competing writers cannot both release a ticket',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const winner=new SqliteGoalCapabilityDiscovery(db);
  let released;
  const interleaved={get:key=>winner.get(key),save(r,revision){
    released=new GoalCapabilityDiscovery(winner,2,20).observe(k,sample,at(10)).ticket;
    return winner.save(r,revision);
  }};
  const loser=new GoalCapabilityDiscovery(interleaved,2,20).observe(k,sample,at(10));
  assert.ok(released);
  assert.equal(loser.ticket,null);
  assert.equal(loser.record.attempts,1);
});

test('new model or changed fixed oracle invalidates the previous receipt; unresolved placeholder never becomes an acquisition request',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const s=new GoalCapabilityDiscovery(new SqliteGoalCapabilityDiscovery(db),4,1000);
  const trial=(profileKey,fixtureDigest)=>view({profileKey,skills:[{manifest:skill(),review:'candidate',fixedFixtureIds:ids,fixtureDigest}]});
  const a=s.observe(k,trial('A','a'.repeat(64)),at(1));
  assert.ok(s.acknowledge(a.ticket,'trial:A',2));
  const b=s.observe(k,trial('B','a'.repeat(64)),at(3));
  assert.notEqual(a.ticket.idempotencyKey,b.ticket.idempotencyKey);
  assert.ok(s.acknowledge(b.ticket,'trial:B',4));
  const c=s.observe(k,trial('B','b'.repeat(64)),at(5));
  assert.notEqual(b.ticket.idempotencyKey,c.ticket.idempotencyKey);
  assert.equal(c.ticket.action,'evaluate_fixed_fixtures');
  assert.equal(s.observe({...k,capability:'capability.unresolved'},trial('A','c'.repeat(64)),at(6)).ticket,null);
});

test('a recorded offline/retryable result re-arms the command after cooldown, whether it was pending or durably enqueued',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const s=new GoalCapabilityDiscovery(new SqliteGoalCapabilityDiscovery(db),3,100);
  const key={...k,capability:'news.lookup'},offline=view({verified:{skills:[],mcp:[svc('offline')]}});
  const a=s.observe(key,offline,at(1));
  assert.equal(s.acknowledge(a.ticket,'enqueue:1',2),true);
  assert.equal(s.retryableResult(a.ticket,'probe:still-offline',3),true);
  assert.equal(s.retryableResult(a.ticket,'probe:duplicate',4),false);
  assert.equal(s.observe(key,offline,at(100)).ticket,null);
  const b=s.observe(key,offline,at(101));
  assert.equal(b.record.lastRetryableRef,'probe:still-offline');
  assert.notEqual(b.ticket.idempotencyKey,a.ticket.idempotencyKey);
  assert.equal(s.retryableResult(b.ticket,'probe:timeout',102),true);
  assert.equal(s.observe(key,offline,at(301)).ticket.action,'probe_gateway_metadata');
});

test('equivalent metadata ordering is not an ambiguous service or a duplicate action',()=>{
  const a=svc();
  const b={tools:[{provides:['news.lookup'],name:'lookup'}],version:'r1',health:'available',id:'news'};
  const r=plan('news.lookup',view({verified:{skills:[],mcp:[a,b]}}));
  assert.equal(r.action,'refresh_bindings');
  assert.equal(r.evidence.length,1);
});
