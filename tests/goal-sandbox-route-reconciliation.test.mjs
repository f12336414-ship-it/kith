import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalSandboxRoutes} from '../dist/adapters/storage/sqlite-goal-sandbox-routes.js';
import {GoalSandboxBackends} from '../dist/runtime/goal-sandbox-backends.js';

const ref={backendId:'fixture',profileId:'a'.repeat(64)};
const proof={instanceId:'instance-a',proofRevision:'proof-a'};
const owner=id=>({scope:'auxiliary',id});
function fake(){
  const state={active:new Set(),confirmed:true,pending:false,recovered:[],sweeps:0};
  const backend={id:ref.backendId,describe:()=>null,availability:async()=>{throw Error('no launch');},transport:()=>{throw Error('no launch');},
    ownerActive:o=>state.active.has(o.id),recoverOwner:async o=>{state.recovered.push(o.id);return {confirmed:state.confirmed,evidence:'synthetic_stop',cleanupPending:state.pending};},
    sweep:async()=>{state.sweeps++;}};
  return {backend,state};
}

test('restart requires durable stop recovery before releasing capacity and retains a verified late-create cleanup tombstone',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kith-route-recovery-')),filename=join(dir,'routes.db');
  let db;const reopen=()=>{db?.close();db=new DatabaseSync(filename);return new SqliteGoalSandboxRoutes(db);};
  t.after(()=>{db?.close();rmSync(dir,{recursive:true,force:true});});
  let journal=reopen();const o=owner('crashed-slot');
  assert.ok(journal.pin(o,ref,proof)); // host died between route admission and physical resource reserve
  journal=reopen();const {backend,state}=fake();let registry=new GoalSandboxBackends([backend],journal);
  assert.equal(registry.ownerActive(o),false);
  assert.equal(registry.ownerReconciled(o),false,'no physical handle is not yet authoritative stop');
  state.confirmed=false;
  await assert.rejects(registry.sweep(),/verified stop/);
  assert.equal(registry.ownerReconciled(o),false);
  assert.equal(journal.get(o).executionStopped,false);
  state.confirmed=true;state.pending=true;
  await registry.sweep();
  assert.equal(registry.ownerReconciled(o),true,'the proven never-admitted execution releases capacity');
  assert.equal(journal.get(o).state,'active','late create cleanup is still outstanding');
  assert.equal(journal.get(o).executionStopped,true);
  assert.equal(journal.markEnforced(o,ref,proof),false,'a stopped route can never become enforced');
  assert.equal(journal.pin(o,ref,proof),false);
  journal=reopen();
  const missing=new GoalSandboxBackends([],journal);
  assert.equal(missing.ownerReconciled(o),false);await assert.rejects(missing.sweep(),/original backend/);
  registry=new GoalSandboxBackends([backend],journal);
  assert.equal(registry.ownerReconciled(o),true);
  state.pending=false;
  await registry.sweep();
  assert.equal(journal.get(o).state,'stopped');
  assert.equal(journal.get(o).executionStopped,true);
  assert.equal(new GoalSandboxBackends([],journal).ownerReconciled(o),true);
  assert.deepEqual(state.recovered,[o.id,o.id,o.id]);
});

test('sweep walks bounded durable candidates fairly and never reclaims an active owner',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const journal=new SqliteGoalSandboxRoutes(db),{backend,state}=fake(),registry=new GoalSandboxBackends([backend],journal);
  const owners=Array.from({length:14},(_,i)=>owner('slot-'+String(i).padStart(2,'0')));
  for(const [i,o] of owners.entries()){
    assert.ok(journal.pin(o,ref,proof));if(i<8)state.active.add(o.id);
  }
  await registry.sweep();assert.deepEqual(state.recovered,[]);
  await registry.sweep();assert.deepEqual(state.recovered,owners.slice(8).map(o=>o.id));
  for(const o of owners.slice(0,8))assert.equal(journal.get(o).executionStopped,false);
  state.active.clear();await registry.sweep();
  assert.equal(journal.unresolvedBackends().length,0);
  assert.ok(owners.every(o=>registry.ownerReconciled(o)));
});
