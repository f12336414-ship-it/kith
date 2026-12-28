import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_APPROVALS, INTERNAL_TOOLS } from '../dist/contracts/permissions.js';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { createAuthSettingsRoutes } from '../dist/adapters/channels/web-routes-auth-settings.js';
import { createInternalToolSpecs } from '../dist/adapters/capabilities/internal-tools.js';
import { decideTaskPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permissions/permission-policy.js';
import { TaskApprovalGate } from '../dist/runtime/permissions/task-approval-gate.js';
import { until } from './wait-for.mjs';

const options = ['allow_once', 'reject_once'].map(kind => ({ kind, optionId: kind, name: kind }));
const command = CommandLine => ({ sessionId: 's', toolName: 'run_command', kind: 'execute', title: 'probe', rawInput: { CommandLine }, options });
const tool = (toolName, rawInput = {}) => ({ sessionId: 's', toolName, title: toolName, kind: 'other', rawInput, options });
const policy = () => structuredClone(DEFAULT_APPROVALS);

test('Global policy and exact scope overrides apply to operations independent of language, domain or task name', () => {
  const rules = policy();
  rules.defaults.workspaceWrite = 'ask';
  rules.scopes.main = { unverifiedShell: 'ask' };
  rules.scopes['ws:alpha'] = { workspaceWrite: 'allow', unverifiedShell: 'deny', shellRead: 'deny' };
  const decision = (line, scopeId) => decideTaskPermission(command(line), { policy: rules, scopeId }).decision;
  for (const program of ['new-runtime run', './custom-name', 'python3 -c "print(4)"', 'ruby stats.rb',
    'bash calculate', 'node example.mjs', 'curl https://public.example/report']) {
    assert.equal(decision(program, 'main'), 'ask');
    assert.equal(decision(program, 'ws:alpha'), 'deny');
    assert.equal(decision(program, 'ws:beta'), 'redirect');
  }
  const opaque = { ...command('new-runtime run'), toolName: 'call_905' };
  assert.equal(decideTaskPermission(opaque, {policy:rules,scopeId:'ws:alpha'}).decision, 'deny');
  assert.equal(decideTaskPermission(opaque, {policy:rules,scopeId:'ws:beta'}).decision, 'redirect');
  const foreign = { ...command('ls'), toolName:'mcp__foreign__execute' };
  assert.equal(decideTaskPermission(foreign).decision,'ask');
  assert.equal(decideTaskPermission({...tool('mcp__remote__delete_post'),kind:'read'}).decision,'ask');
  assert.equal(decision('mkdir output', 'ws:beta'), 'ask');
  assert.equal(decision('mkdir output', 'ws:alpha'), 'allow');
  assert.equal(decision('ls -la', 'ws:alpha'), 'deny');
  assert.equal(decision('ls -la', 'main'), 'allow');
  assert.equal(decision('touch a && git status', 'main'), 'ask');
  assert.equal(decision('touch a && git status', 'ws:alpha'), 'deny');
  assert.equal(decision('git status && touch a', 'ws:alpha'), 'deny');
  assert.equal(decision('touch a && other-program value', 'ws:beta'), 'redirect');
  assert.equal(decision('other-program value && touch a', 'ws:beta'), 'redirect');
  rules.scopes.main.workspaceWrite='deny';
  assert.equal(decision('custom-runtime run && touch out.txt', 'main'), 'deny');
  assert.equal(decision('git push origin master && touch out.txt', 'main'), 'deny');
  assert.equal(decision('touch out.txt && custom-runtime run', 'main'), 'deny');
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
  const ctx = { policy: policy(), fullWorkstream: true };
  ctx.policy.defaults.protected = 'allow';
  assert.equal(decideTaskPermission(command('cat .env'),ctx).decision, 'deny');
  const allowShell = { ...ctx, policy: { ...policy(), defaults: { ...policy().defaults, unverifiedShell: 'allow' } } };
  assert.equal(decideTaskPermission(command('custom-script foo'),allowShell).decision, 'allow');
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
    assert.equal(isL0ChatPermissionAllowed(req), row.lane === 'both', spec.name);
    const result = decideTaskPermission(req);
    assert.equal(result.rule, row.category ?? row.access, spec.name);
    assert.equal(result.effect, row.access !== 'read', spec.name);
    assert.equal(result.decision, ['sandbox','mail','install','publish','skill','memoryMutate'].includes(row.category) ? 'ask' : 'allow', spec.name);
  }
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-policy-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const settings = new SettingsStore(dir);
  const records = new Map(), effects = [], notices = [];
  const active = {task:{id:'task-1', scopeId:'ws:alpha', kind:'research',payloadJson:'{"scopeId":"main","autonomy":"full"}'},
    signal:new AbortController().signal, traceEvents:[], resourceKeys:[], onLocksReleased() {}};
  let status='running';
  const gate = new TaskApprovalGate(
    {getById:()=>({status}), updateStatus:(_,value)=>{status=value}, markSideEffect:id=>effects.push(id)},
    {create:row=>records.set(row.id,row), getById:id=>records.get(id),
      resolve(id,state){ const row=records.get(id); row.status=state; return row; }},
    {acquire:()=>({acquired:true}),releaseAll(){}}, {notify:async title=>notices.push(title)}, {emit(){}},
    dir,undefined,{getPolicy:()=>settings.get().approvals,savePolicy:approvals=>settings.update({approvals})});
  gate.bindActiveTaskLookup(id=>id===active.task.id?active:undefined);
  t.after(()=>gate.dispose());
  const propose=req=>gate.requestPermission(active.task,[],req,active.traceEvents,active.onLocksReleased);
  const respond=async decision=>{
    const pending=()=>[...records.values()].find(row=>row.status==='pending');
    await until(pending);
    gate.resolve(pending().id,decision);
  };
  return {settings,dir,gate,active,records,notices,effects,propose,respond};
}

test('Policy persists, rejects stale saves, invalid scopes, unsafe grants and unrelated settings changes',async t=>{
  const {settings,dir}=fixture(t);
  const endpoint=createAuthSettingsRoutes({settings});
  async function request(method,body,url='/api/approval-policy',ownerSessionKey){
    let response;
    await endpoint.handle({method,ownerSessionKey,url:{pathname:url},readJson:async()=>body,sendJson:(code,result)=>{assert.equal(code,200);response=result}});
    return response;
  }
  const {policy:previous,rules}=await request('GET');
  assert.deepEqual(previous,DEFAULT_APPROVALS);
  assert.ok(rules.unverifiedShell.choices.includes('allow'));
  assert.ok(!rules.protected.choices.includes('allow'));
  const next=policy();
  next.scopes['ws:alpha']={workspaceWrite:'deny'};
  assert.deepEqual((await request('PUT',{previous,policy:next})).policy,next);
  assert.deepEqual(new SettingsStore(dir).get().approvals,next);
  await assert.rejects(request('PUT',{previous,policy:previous}),{statusCode:409});
  await assert.rejects(request('PUT',{approvals:previous},'/api/settings'),{statusCode:400});
  for(const patch of [{defaults:{...next.defaults,protected:'allow'}},{scopes:{'ws:../main':{}}},
    {scopes:{main:{protected:'allow'}}},{scopes:{main:{shellRead:'anything'}}},{confirm:'allow'}]){
    await assert.rejects(request('PUT',{previous:next,policy:{...next,...patch}}),{statusCode:400});
  }
  assert.deepEqual(settings.get().approvals,next);
  assert.deepEqual(new SettingsStore(dir).get().approvals,next);
  const douyinAllow={...next,scopes:{...next.scopes,'ws:douyin-ops':{sandbox:'allow',unverifiedShell:'allow',install:'allow',mail:'allow',restricted:'allow'}}};
  await assert.rejects(request('PUT',{previous:next,policy:douyinAllow}),{statusCode:400});
  await assert.rejects(request('PUT',{previous:next,policy:douyinAllow},'/api/approval-policy','paired-test-session'),{statusCode:400});
  delete douyinAllow.scopes['ws:douyin-ops'].mail;
  const savedAllow=(await request('PUT',{previous:next,policy:douyinAllow},'/api/approval-policy','paired-test-session')).policy;
  assert.equal(decideTaskPermission(tool('kith_sandbox_exec',{command:'fc-list'}),{scopeId:'ws:douyin-ops',policy:savedAllow}).decision,'allow');
  assert.equal(decideTaskPermission(tool('kith_register_l2_tool'),{scopeId:'ws:douyin-ops',policy:savedAllow}).decision,'allow');
  assert.equal(decideTaskPermission(tool('kith_send_email'),{scopeId:'ws:douyin-ops',policy:savedAllow}).decision,'ask', 'other unrestricted tools do not authorize mail');
  assert.equal(decideTaskPermission(tool('kith_sandbox_exec',{command:'fc-list'}),{scopeId:'main',policy:savedAllow}).decision,'ask');
  assert.equal(decideTaskPermission(tool('kith_sandbox_exec',{command:'cat .env'}),{scopeId:'ws:douyin-ops',policy:savedAllow}).decision,'deny');
});

test('Live policy is checked again before granting a pending operation. Provider-wide trust is never selected',async t=>{
  const {propose,settings,respond,effects,notices,active}=fixture(t);
  const rules=policy();
  rules.scopes['ws:alpha']={workspaceWrite:'ask'};
  settings.update({approvals:rules});
  const result=propose(command('touch example.txt'));
  await until(()=>notices.length===1);
  rules.scopes['ws:alpha'].workspaceWrite='deny';
  settings.update({approvals:rules});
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
  const {propose,settings,respond,effects,notices,gate,active,dir}=fixture(t);
  const rules=policy();
  rules.scopes['ws:alpha']={workspaceWrite:'ask'};
  settings.update({approvals:rules});
  const input={target:'project',projectName:'alpha',content:'demo'};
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
  rules.scopes['ws:alpha'].workspaceWrite='deny';
  settings.update({approvals:rules});
  await assert.rejects(spec.execute(input,ctx),/denied/);
  assert.equal(writes.length,1);
  assert.equal(notices.length,2);
  assert.equal(effects.length,1);
});

test('kith_memory_save defaults omitted projectName inside ws:* scope while blocking main and cross-scope writes', () => {
  const rules = policy();
  const saveReq = (rawInput) => tool('mcp__kith-core__kith_memory_save', rawInput);
  assert.equal(decideTaskPermission(saveReq({ target: 'project', content: 'ok' }), { policy: rules, scopeId: 'ws:blog-ops' }).decision, 'allow');
  assert.equal(decideTaskPermission(saveReq({ target: 'project', content: 'ok' }), { policy: rules, scopeId: 'main' }).decision, 'deny');
  assert.equal(decideTaskPermission(saveReq({ target: 'project', projectName: 'other', content: 'bad' }), { policy: rules, scopeId: 'ws:blog-ops' }).decision, 'deny');
});
