import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { approvalSettings } from '../dist/adapters/config/approval-settings.js';
import { runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { SqliteMailMandates } from '../dist/adapters/storage/sqlite-mail-mandates.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
import { matchRule } from '../dist/runtime/permissions/permission-match.js';
import { LocalConstraintStore } from '../dist/runtime/memory/local-constraint-store.js';

const alice='owner@example.test', bob='bob@example.test';
const action=(scopeId, account=alice, overrides={})=>({scopeId,account,rule:'mail',platform:'email',toolName:'kith_send_email',...overrides});
const scopeA='ws:email-ops', scopeB='ws:other';
const legacy={allowAll:true,defaults:{shellRead:'deny',mail:'deny'},scopes:{
  main:{mail:'allow'},[scopeA]:{mail:'ask',workspaceWrite:'deny'},[scopeB]:{mail:'allow'},
},notifications:{'':{mail:'inbox'},main:{mail:'digest'}},targets:[
  {scopeId:scopeA,platform:'email',rules:{mail:'ask'},notifications:{mail:'inbox'}},
  {scopeId:scopeA,platform:'email',account:alice,rules:{mail:'deny'},notifications:{mail:'digest'}},
  {scopeId:scopeB,platform:'email',account:alice,rules:{mail:'allow'}},
  {scopeId:scopeB,platform:'x',account:'@owner',rules:{publish:'deny'}},
]};

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-mail-upgrade-'));
  const file=path.join(dir,'kith.db'), settingsPath=path.join(dir,'config','settings.json');
  const stores=[];
  const open=()=>{const s=createSqliteStorage(file,dir);stores.push(s);return s;};
  const close=s=>{s.close();stores.splice(stores.indexOf(s),1);};
  t.after(()=>{for(const s of stores)s.close();fs.rmSync(dir,{recursive:true,force:true});});
  function write(policy) {
    fs.mkdirSync(path.dirname(settingsPath),{recursive:true});
    fs.writeFileSync(settingsPath,JSON.stringify({approvals:policy}));
  }
  return {dir,file,settingsPath,open,close,write};
}

test('upgrades actual v27 schema and old settings file; no scope widening, authorization resurrection, or notification drift',t=>{
  const f=fixture(t), old=new DatabaseSync(f.file);
  runSqliteMigrations(old,{projectSlug:String},27);
  old.prepare('INSERT INTO local_execution_constraints(id,scope_key,action_key,effect,source_text,created_at) VALUES(?,?,?,?,?,?)')
    .run('old-ban','ws:medical','publish','forbid','existing policy',new Date().toISOString());
  new SqliteMailMandates(old).issue({scopeId:'main',accountId:'owner',sender:alice,recipients:[bob],
    expiresAt:new Date(Date.now()+86400000).toISOString(),dailyLimit:2,timeZone:'UTC',
    weekdays:[1,2,3,4,5,6,7],startMinute:0,endMinute:1440},'existing-owner-confirmation');
  assert.equal(old.prepare('PRAGMA user_version').get().user_version,27);
  old.close();
  f.write(legacy);
  let s=f.open();
  assert.equal(s.getSchemaVersion(),28);
  const active=s.localConstraints.listActive().find(x=>x.id==='old-ban');
  assert.equal(active.sourceText,'existing policy');
  const settings=new SettingsStore(f.dir,s.localConstraints);
  const policy=settings.get().approvals;
  assert.deepEqual(policy.defaults,{shellRead:'deny'});
  assert.deepEqual(policy.scopes,{[scopeA]:{workspaceWrite:'deny'}});
  assert.equal(policy.targets.length,3, 'empty allow-only node removed, notification-only targets remain');
  assert.equal(policy.targets[2].rules.publish,'deny');
  assert.deepEqual(policy.notifications,legacy.notifications);
  assert.doesNotThrow(()=>approvalSettings(policy));
  assert.equal(policy.allowAll,true);
  const oldRuleRows=[policy.defaults,...Object.values(policy.scopes),...policy.targets.map(t=>t.rules)];
  assert.ok(oldRuleRows.every(r=>!Object.hasOwn(r,'mail')));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settingsPath,'utf8')).approvals,policy);
  assert.equal(matchRule('mail',{scopeId:'main',platform:'email',account:alice},policy).notification,'digest');
  assert.equal(matchRule('mail',{scopeId:scopeA,platform:'email',account:bob},policy).notification,'inbox');
  assert.equal(matchRule('mail',{scopeId:scopeA,platform:'email',account:alice},policy).notification,'digest');
  assert.equal(matchRule('mail',{scopeId:scopeB,platform:'email',account:alice},policy).decision,'ask');
  assert.equal(s.mailMandates.list().length,1, 'old allow never mints new mandate');
  let rows=s.localConstraints.listActive();
  assert.equal(rows.length,4);
  assert.ok(rows.filter(x=>x.id!=='old-ban').every(x=>x.sourceMessageId===x.id&&x.mailTarget));
  const guard=new MemoryConstraintGuard({localConstraints:s.localConstraints});
  const why=(scope,account)=>guard.checkAction(action(scope,account))?.decision;
  assert.equal(why('main',alice),'deny');
  assert.equal(why(scopeA,bob),'deny');
  assert.equal(why(scopeB,alice),'deny');
  const global=rows.find(x=>x.scopeKey==='global');
  s.localConstraints.revoke(global.id);
  assert.equal(why('main',alice),undefined);
  assert.equal(why(scopeB,alice),undefined, 'mail workstream alias is not an exact migrated scope');
  assert.equal(why(scopeA,bob),'ask');
  assert.equal(why(scopeA,alice),'deny');
  assert.equal(guard.checkAction(action(scopeA,alice,{rule:'sandbox',toolName:'kith_sandbox_exec',rawInput:{command:'smtp'}})),null,
    'migrated legacy mail rule did not authorize or govern a generic script');
  f.close(s);s=f.open();
  assert.deepEqual(new SettingsStore(f.dir,s.localConstraints).get().approvals,policy);
  rows=s.localConstraints.listAll();
  assert.equal(rows.length,4);assert.ok(rows.find(r=>r.id===global.id).revokedAt);
  assert.equal(new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(action('main')),null);
});

test('migration failure leaves previous settings intact; retry and even interrupted stale-file replay preserve identity/revocation',t=>{
  const f=fixture(t),s=f.open();
  f.write(legacy);
  const original=fs.readFileSync(f.settingsPath,'utf8');
  assert.throws(()=>new SettingsStore(f.dir),/存储不可用/);
  assert.equal(fs.readFileSync(f.settingsPath,'utf8'),original);
  let calls=0;
  const interrupted={upsert(r){if(++calls===2)throw new Error('synthetic DB write failure');return s.localConstraints.upsert(r);}};
  assert.throws(()=>new SettingsStore(f.dir,interrupted),/synthetic DB write failure/);
  assert.equal(fs.readFileSync(f.settingsPath,'utf8'),original);
  assert.equal(s.localConstraints.listAll().length,1);
  const migrated=new SettingsStore(f.dir,s.localConstraints);
  assert.equal(s.localConstraints.listAll().length,3);
  assert.equal(s.mailMandates.list().length,0);
  const id=s.localConstraints.listActive().find(r=>r.scopeKey==='global').id;
  assert.equal(s.localConstraints.revoke(id),true);
  // A retry of an already-imported source is not a new user command.
  fs.writeFileSync(f.settingsPath,original);
  assert.deepEqual(new SettingsStore(f.dir,s.localConstraints).get().approvals,migrated.get().approvals);
  assert.equal(s.localConstraints.listAll().length,3);
  assert.ok(s.localConstraints.listAll().find(r=>r.id===id).revokedAt);
  assert.equal(new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(action('main')),null);
});

test('invalid legacy data cannot get stripped into clean config or create enforcement rows',t=>{
  const f=fixture(t),s=f.open();
  const policies=[
    {defaults:{mail:['deny']},scopes:{}},
    {defaults:{mail:'dangerous'},scopes:{}},
    {defaults:{mail:'deny'},scopes:{'ws:../bad':{mail:'deny'}}},
    {defaults:{mail:'deny'},scopes:{},targets:[{scopeId:'main',platform:'x',rules:{mail:'deny'}}]},
    {defaults:{mail:'deny'},scopes:{},targets:[{scopeId:'main',platform:'email',account:'UPPER@example.test',rules:{mail:'deny'}}]},
  ];
  for(const p of policies){
    f.write(p);const before=fs.readFileSync(f.settingsPath,'utf8');
    assert.throws(()=>new SettingsStore(f.dir,s.localConstraints),/权限|策略/);
    assert.equal(fs.readFileSync(f.settingsPath,'utf8'),before);
    assert.equal(s.localConstraints.listAll().length,0);
  }
  // All legacy positive grants disappear without creating a new authorization.
  f.write({allowAll:true,defaults:{mail:'allow'},scopes:{main:{mail:'allow'}}});
  const result=new SettingsStore(f.dir,s.localConstraints).get().approvals;
  assert.deepEqual(result,{allowAll:true,defaults:{},scopes:{}});
  assert.equal(s.localConstraints.listAll().length,0);assert.equal(s.mailMandates.list().length,0);
  for(const mode of ['allow','ask','deny']) assert.throws(()=>approvalSettings({...result,defaults:{mail:mode}}),/无效/);
});

test('already-captured direct mail restriction in email-named workstream is exact, not an alias to every emailing task',t=>{
  const f=fixture(t),s=f.open();
  const local=new LocalConstraintStore(s.localConstraints);
  local.captureFromVerifiedUserTurn('禁止发送邮件',{scopeId:scopeA,sourceMessageId:'paired-user-stop'});
  const guard=new MemoryConstraintGuard({localConstraints:s.localConstraints});
  assert.equal(guard.checkAction(action(scopeA)).decision,'deny');
  assert.equal(guard.checkAction(action(scopeB)),null);
  assert.equal(guard.checkAction(action('main')),null);
});
