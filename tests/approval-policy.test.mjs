import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INTERNAL_TOOLS } from '../dist/contracts/permissions.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { until } from './wait-for.mjs';

const options = ['allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind, name: kind }));
const command = CommandLine => ({ sessionId: 's', toolName: 'run_command', kind: 'execute', title: 'probe', rawInput: { CommandLine }, options });
const tool = (toolName, rawInput = {}) => ({ sessionId: 's', toolName, title: toolName, kind: 'other', rawInput, options });

test('Fixed runtime decisions cannot be expanded by legacy rules or workstream autonomy', () => {
  const obsolete={allowAll:true,defaults:{unverifiedShell:'allow',restricted:'allow',externalTool:'allow'},scopes:{'ws:alpha':{publish:'allow'}}};
  for (const scopeId of ['main','ws:alpha','ws:beta']) {
    const ctx={scopeId,fullWorkstream:true,policy:obsolete};
    for (const program of ['new-runtime run', './custom-name', 'python3 -c "print(4)"', 'ruby stats.rb',
      'bash calculate', 'node example.mjs', 'curl https://public.example/report']) {
      assert.notEqual(decideTaskPermission(command(program),ctx).decision,'allow',program);
    }
    assert.equal(decideTaskPermission(command('mkdir output'),ctx).decision,'allow');
    assert.equal(decideTaskPermission(command('rm temp.log'),ctx).decision,'ask');
    assert.equal(decideTaskPermission(command('ls -la'),ctx).decision,'allow');
    assert.equal(decideTaskPermission(command('touch a && git status'),ctx).decision,'allow');
    assert.notEqual(decideTaskPermission(command('touch a && other-program value'),ctx).decision,'allow');
    assert.notEqual(decideTaskPermission(command('other-program value && touch a'),ctx).decision,'allow');
    assert.equal(decideTaskPermission(command('git push origin master && touch out.txt'),ctx).decision,'ask');
    for(const toolName of ['mcp__remote__delete_post','mcp__remote__invoke','mcp__remote__read_data']){
      assert.equal(decideTaskPermission({...tool(toolName),kind:'read'},ctx).decision,'ask');
    }
    assert.equal(decideTaskPermission({...command('ls'),toolName:'mcp__foreign__execute'},ctx).decision,'ask');
  }
});

test('Inspection is side-effect free only for verified inputs. Mandatory controls outrank full autonomy', () => {
  for (const cmd of ['date', "jq '.name' result.json", 'docker ps', 'git status', 'df -h']) {
    const result = decideTaskPermission(command(cmd));
    assert.equal(result.decision,'allow',cmd);
    assert.equal(result.effect,false,cmd);
  }
  for (const cmd of ['date -s tomorrow','docker ps; touch /etc/out', 'jq -f hook input.json',
    'hostname change', 'sort -o/tmp/other input', 'find . "-delete"', 'git log "--output=/etc/file"',
    'cat x && unregistered op', 'printf "%s" "$(whoami)"']) {
    assert.notEqual(decideTaskPermission(command(cmd)).decision, 'allow', cmd);
  }
  const ctx = { fullWorkstream: true, policy:{allowAll:true, defaults:{protected:'allow',unverifiedShell:'allow'}, scopes:{}} };
  assert.equal(decideTaskPermission(command('cat .env'),ctx).decision, 'deny');
  assert.equal(decideTaskPermission(command('custom-script foo'),ctx).decision, 'redirect');
  for (const req of [command('sudo reboot'),command('git push origin master'),command('touch /etc/example'),tool('task_budget'),
    tool('kith_send_email'),tool('kith_register_l2_tool'),tool('kith_sandbox_exec',{command:'ls',allowNetwork:false})]) {
    assert.equal(decideTaskPermission(req,ctx).decision,'ask');
  }
  for (const req of [command('sudo cat ~/.ssh/id_rsa'),command('sudo true; cat .env'),
    tool('mcp__wrong__kith_memory_save'),tool('mcp__kith-core__unregistered'),tool('kith_invented')]) {
    assert.equal(decideTaskPermission(req,ctx).decision,'deny');
    assert.equal(isL0ChatPermissionAllowed({...req, kind:'read'}),false);
  }
});

test('Tool catalog is the single source for lane visibility and permission mode', () => {
  const handlers = new Proxy({}, { get: () => async () => {} });
  const specs = createInternalToolSpecs(handlers, {workspaceDir:os.tmpdir()});
  assert.deepEqual(specs.map(s => s.name).sort(), Object.keys(INTERNAL_TOOLS).sort());
  for (const spec of specs) {
    const row = INTERNAL_TOOLS[spec.name];
    assert.equal(spec.lane, row.lane);
    const req = tool('mcp__kith-core__'+spec.name, spec.name === 'kith_action_reserve' ? { actionType: 'publish' } : {});
    assert.equal(isL0ChatPermissionAllowed(spec.name==='kith_memory_save'?{...req,rawInput:{target:'project'}}:req), row.lane !== 'task', spec.name);
    const result = decideTaskPermission(req);
    if(row.lane==='chat'){assert.equal(result.decision,'deny',spec.name);continue;}
    assert.equal(result.rule, row.category ?? row.access, spec.name);
    assert.equal(result.effect, row.access !== 'read', spec.name);
    assert.equal(result.decision, ['sandbox','mail','install','publish','skill','memoryMutate','receipt'].includes(row.category) ? 'ask' : 'allow', spec.name);
  }
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-policy-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const settings = new SettingsStore(dir);
  const records = new Map(), effects = [], notices = [];
  const active = {task:{id:'task-1', scopeId:'ws:alpha', kind:'research',payloadJson:'{"scopeId":"main","autonomy":"full"}'},
    attemptId:'run-1', signal:new AbortController().signal, traceEvents:[], resourceKeys:[], onLocksReleased() {}};
  let status='running', stateVersion=1;
  const mockTask = () => ({...active.task, status, stateVersion, activeAttemptId:'run-1', attemptSeq:1});
  const mockAttempt = () => ({id:'run-1', taskId:active.task.id, scopeId:active.task.scopeId, title:active.task.title, attemptNo:1, mode:'normal', status, assignedAt:new Date().toISOString()});
  const restrictions=new Map();
  const gate = new TaskApprovalGate(
    {
      getById: mockTask,
      markSideEffect: id => { effects.push(id); return true; },
      runTransitionTx: (_id, decide) => {
        const plan = decide(mockTask(), mockAttempt(), new Date().toISOString());
        if (!plan) return { task: mockTask(), attempt: mockAttempt(), changed: false };
        status = plan.nextStatus;
        stateVersion += 1;
        return { task: mockTask(), attempt: mockAttempt(), changed: true };
      },
    },
    {create:row=>records.set(row.id,row), getById:id=>records.get(id),
      resolve(id,state){ const row=records.get(id); row.status=state; return row; }},
    {acquire:()=>({acquired:true}),releaseAll(){}}, {notify:async title=>notices.push(title)}, {emit(){}},
    dir,undefined,{checkMemoryConstraint:input=>{const decision=restrictions.get(input.rule);return decision?{decision,reason:'fixture owner restriction'}:null;}});
  gate.bindActiveTaskLookup(id=>id===active.task.id?active:undefined);
  t.after(()=>gate.dispose());
  const propose=req=>gate.requestPermission(active.task,[],req,active.traceEvents,active.onLocksReleased);
  const respond=async decision=>{
    const pending=()=>[...records.values()].find(row=>row.status==='pending');
    await until(pending);
    gate.resolve(pending().id,decision);
  };
  return {settings,dir,gate,active,records,notices,effects,propose,respond,restrictions};
}

test('Legacy approval routes cannot read, preview or write broad permission rules',async t=>{
  const {settings,dir}=fixture(t);
  const endpoint=createAuthSettingsRoutes({settings});
  const obsolete={allowAll:true,defaults:{sandbox:'allow'},scopes:{}};
  for(const [method,pathname] of [['GET','/api/approval-policy'],['PUT','/api/approval-policy'],['POST','/api/approval-policy/preview']]){
    assert.equal(await endpoint.handle({method,url:{pathname},ownerSessionKey:'paired',readJson:async()=>({policy:obsolete}),sendJson:()=>assert.fail('obsolete endpoint accepted request')}),false);
  }
  await assert.rejects(endpoint.handle({method:'PUT',url:{pathname:'/api/settings'},ownerSessionKey:'paired',
    readJson:async()=>({approvals:obsolete}),sendJson:()=>assert.fail('old settings accepted')}),{statusCode:400});
  assert.ok(!Object.hasOwn(settings.get(),'approvals'));
  assert.ok(!Object.hasOwn(new SettingsStore(dir).get(),'approvals'));
});

test('Live policy is checked again before granting a pending operation. Provider-wide trust is never selected',async t=>{
  const {propose,respond,effects,notices,active,restrictions}=fixture(t);
  restrictions.set('workspaceWrite','ask');
  const result=propose(command('touch example.txt'));
  await until(()=>notices.length===1);
  restrictions.set('workspaceWrite','deny');
  await respond('approved');
  assert.equal((await result).optionId,'reject_once');
  assert.deepEqual(effects,[]);
  assert.equal(active.traceEvents.at(-1).decision,'deny');
  const onlyAlways={...command('date'),options:[{kind:'allow_always',optionId:'forever'},options[1]]};
  assert.equal((await propose(onlyAlways)).optionId,'reject_once');
  assert.equal((await propose(command('date'))).optionId,'allow_once');
  assert.deepEqual(effects,[]);
});

test('Provider preflight and direct MCP execution converge on one policy and consume one matching approval',async t=>{
  const {propose,respond,effects,notices,gate,active,dir,restrictions}=fixture(t);
  restrictions.set('memory','ask');
  const input={target:'lesson',scope:'ws:alpha',content:'demo'};
  const writes=[];
  const ctx={lane:'task',taskId:active.task.id};
  const specs=createInternalToolSpecs({memorySave:async args=>{writes.push(args);return {ok:true}}},
    {workspaceDir:dir,run:(...args)=>gate.runTaskTool(...args)});
  const spec=specs.find(s=>s.name==='kith_memory_save');
  const unguarded=createInternalToolSpecs({memorySave:()=>assert.fail('unguarded write')}).find(s=>s.name==='kith_memory_save');
  await assert.rejects(unguarded.execute(input,ctx),/gate required/);
  const pending=propose(tool('mcp__kith-core__kith_memory_save',input));
  await respond('approved');
  assert.equal((await pending).optionId,'allow_once');
  assert.equal(effects.length,0);
  await spec.execute(input,ctx);
  assert.equal(writes.length,1);
  assert.equal(notices.length,1);
  assert.equal(effects.length,1);
  const replay=spec.execute(input,ctx);
  await respond('denied');
  await assert.rejects(replay,/denied/);
  assert.equal(notices.length,2);
  restrictions.set('memory','deny');
  await assert.rejects(spec.execute(input,ctx),/denied/);
  assert.equal(writes.length,1);
  assert.equal(notices.length,2);
  assert.equal(effects.length,1);
});

test('Workers cannot update project progress in any scope', () => {
  const saveReq = (rawInput) => tool('mcp__kith-core__kith_memory_save', rawInput);
  assert.equal(decideTaskPermission(saveReq({ target: 'project', content: 'ok' }), { scopeId: 'ws:blog-ops' }).decision, 'deny');
  assert.equal(decideTaskPermission(saveReq({ target: 'project', content: 'ok' }), { scopeId: 'main' }).decision, 'deny');
  assert.equal(decideTaskPermission(saveReq({ target: 'project', projectName: 'other', content: 'bad' }), { scopeId: 'ws:blog-ops' }).decision, 'deny');
});

test('Composite requests enforce every component and missing policy store fails closed',async t=>{
  const h=fixture(t);
  h.restrictions.set('shellRead','deny');
  assert.equal((await h.propose(command('date && touch out.txt'))).optionId,'reject_once');
  assert.equal(h.records.size,0,'denial of a non-winning component must not prompt');
  h.restrictions.delete('shellRead');
  h.restrictions.set('workspaceWrite','deny');
  assert.equal((await h.propose(command('git status && touch out.txt'))).optionId,'reject_once');
  assert.equal(h.records.size,0);
  const {PermissionSession}=await import('../dist/runtime/permissions/permission-session.js');
  const missing=new PermissionSession({});
  for(const req of [command('date'),command('touch out.txt'),tool('kith_sandbox_exec',{command:'echo hi'})]){
    assert.equal(missing.evaluate(h.active.task,req,{}).decision,'deny');
  }
});
