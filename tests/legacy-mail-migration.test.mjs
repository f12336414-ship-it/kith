import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SettingsStore } from '../dist/adapters/config/settings-store.js';
import { approvalNotices } from '../dist/adapters/config/approval-notices.js';
import { runSqliteMigrations } from '../dist/adapters/storage/sqlite-migrations.js';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { MemoryConstraintGuard } from '../dist/runtime/memory/memory-constraint-guard.js';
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
],registeredMonitors:[{path:'scripts/monitor.js',sha256:'a'.repeat(64)}]};
const mailHistoryId='legacy-mail:'+createHash('sha256').update(JSON.stringify(['global',undefined,'forbid'])).digest('hex');

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'kith-policy-upgrade-'));
  const file=path.join(dir,'kith.db'), settingsPath=path.join(dir,'config','settings.json');
  const stores=[];
  const open=()=>{const s=createSqliteStorage(file,dir);stores.push(s);return s;};
  const close=s=>{s.close();stores.splice(stores.indexOf(s),1);};
  t.after(()=>{for(const s of stores)s.close();fs.rmSync(dir,{recursive:true,force:true});});
  function write(policy,extra={}) {
    fs.mkdirSync(path.dirname(settingsPath),{recursive:true});
    fs.writeFileSync(settingsPath,JSON.stringify({approvals:policy,...extra}));
  }
  return {dir,file,settingsPath,open,close,write};
}

test('upgrades actual v28 database and old settings; preserves mail, notices and exact restrictions without grants',t=>{
  const f=fixture(t), old=new DatabaseSync(f.file);
  runSqliteMigrations(old,{projectSlug:String},28);
  // Prior local bans and real existing mandate rows survive; no mail or external action is performed.
  old.prepare('INSERT INTO local_execution_constraints(id,scope_key,action_key,effect,source_text,created_at) VALUES(?,?,?,?,?,?)')
    .run('old-ban','ws:medical','publish','forbid','existing policy',new Date().toISOString());
  const oldSpec={scopeId:'main',accountId:'owner',sender:alice,recipients:[bob],expiresAt:new Date(Date.now()+86400000).toISOString(),dailyLimit:2,timeZone:'UTC',
    weekdays:[1,2,3,4,5,6,7],startMinute:0,endMinute:1440};
  old.prepare('INSERT INTO mail_mandates(id,spec_json,version,status,source_id,created_at) VALUES(?,?,1,?,?,?)')
    .run('mandate_existing',JSON.stringify(oldSpec),'active','existing-owner-confirmation',new Date().toISOString());
  assert.equal(old.prepare('PRAGMA user_version').get().user_version,28);
  old.close();
  f.write(legacy);
  let s=f.open();
  assert.ok(s.getSchemaVersion()>=29);
  assert.equal(s.localConstraints.listActive()[0].sourceText,'existing policy');
  const settings=new SettingsStore(f.dir,s.localConstraints);
  const migrated=settings.get();
  assert.equal(Object.hasOwn(migrated,'approvals'),false);
  assert.deepEqual(migrated.approvalNotices,[
    {rule:'mail',mode:'inbox'},{scopeId:'main',rule:'mail',mode:'digest'},
    {scopeId:scopeA,platform:'email',rule:'mail',mode:'inbox'},
    {scopeId:scopeA,platform:'email',account:alice,rule:'mail',mode:'digest'},
  ]);
  assert.doesNotThrow(()=>approvalNotices(migrated.approvalNotices));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.settingsPath,'utf8')),migrated);
  assert.equal(s.mailMandates.list().length,1,'old positive grant never mints new mandate');
  const guard=new MemoryConstraintGuard({localConstraints:s.localConstraints});
  const why=(scope,account)=>guard.checkAction(action(scope,account))?.decision;
  assert.equal(why('main',alice),'deny');
  assert.equal(why(scopeA,bob),'deny');
  assert.equal(why(scopeB,alice),'deny');
  assert.equal(s.localConstraints.revoke(mailHistoryId),true);
  assert.equal(why('main',alice),undefined);
  assert.equal(why(scopeB,alice),undefined,'mail workstream alias is not a migrated exact scope');
  assert.equal(why(scopeA,bob),'ask');
  assert.equal(why(scopeA,alice),'deny');
  assert.equal(guard.checkAction(action(scopeA,alice,{rule:'sandbox',toolName:'kith_sandbox_exec',rawInput:{command:'smtp'}})),null,
    'migrated legacy mail rule did not govern a generic script');
  const nonmail=(scopeId,rule,overrides={})=>guard.checkAction({scopeId,rule,toolName:'native',...overrides})?.decision;
  assert.equal(nonmail('main','shellRead'),'deny','latent explicit deny survives old allowAll removal');
  for(const rule of ['workspaceWrite','memory','progress','skill']){
    assert.equal(nonmail(scopeA,rule),'deny');
    assert.equal(nonmail(scopeB,rule),undefined);
  }
  assert.equal(nonmail(scopeB,'publish',{platform:'x',account:'@owner'}),'deny');
  assert.equal(nonmail(scopeB,'publish',{platform:'x',account:'@other'}),undefined);
  const count=s.localConstraints.listAll().length;
  f.close(s);s=f.open();
  assert.deepEqual(new SettingsStore(f.dir,s.localConstraints).get().approvalNotices,migrated.approvalNotices);
  assert.equal(s.localConstraints.listAll().length,count);
  assert.ok(s.localConstraints.listAll().find(r=>r.id===mailHistoryId).revokedAt);
  assert.equal(new MemoryConstraintGuard({localConstraints:s.localConstraints}).checkAction(action('main')),null);
});

test('specificity and exact scopes: allow masks old restriction only in the exact narrower selector, never creates authority',t=>{
  const f=fixture(t),s=f.open();
  f.write({allowAll:true,defaults:{publish:'deny',workspaceWrite:'deny',memory:'allow'},scopes:{
    main:{workspaceWrite:'allow'},
    [scopeA]:{publish:'allow',workspaceWrite:'ask',progress:'allow'},
    [scopeB]:{draft:'ask'},
  },targets:[
    {scopeId:scopeA,platform:'x',rules:{publish:'ask'}},
    {scopeId:scopeA,platform:'x',account:'@owner',rules:{publish:'deny'}},
    {scopeId:scopeB,platform:'x',account:'@owner',rules:{publish:'allow'}},
    {scopeId:scopeB,platform:'x',account:'@different',rules:{publish:'ask',draft:'deny'}},
  ]});
  const settings=new SettingsStore(f.dir,s.localConstraints);
  assert.equal(Object.hasOwn(settings.get(),'approvals'),false);
  assert.equal(s.mailMandates.list().length,0);
  const guard=new MemoryConstraintGuard({localConstraints:s.localConstraints});
  const why=(scopeId, rule, platform, account)=>guard.checkAction({scopeId,rule,platform,account,toolName:'structured'})?.decision;
  const cases=[
    ['main','publish','x','@owner','deny'],
    [scopeA,'publish','x','@owner','deny'],
    [scopeA,'publish','x','@other','ask'],
    [scopeA,'publish','x',undefined,'ask'],
    [scopeA,'publish','csdn','@owner',undefined],
    [scopeB,'publish','x','@owner',undefined],
    [scopeB,'publish','x','@different','ask'],
    [scopeB,'publish','x','@other','deny'],
    [scopeB,'publish','x',undefined,'deny'],
    ['ws:email','publish','email','@owner','deny'],
    [scopeB,'draft','x','@different','deny'],
    [scopeB,'draft','x','@owner','ask'],
    [scopeB,'draft','csdn','@other','ask'],
    ['main','workspaceWrite',undefined,undefined,undefined],
    [scopeA,'workspaceWrite',undefined,undefined,'ask'],
    [scopeB,'workspaceWrite',undefined,undefined,'deny'],
    // Any explicit direct memory rule in the hierarchy masks workspace inheritance.
    [scopeA,'memory',undefined,undefined,undefined],
    [scopeB,'memory',undefined,undefined,undefined],
    [scopeA,'progress',undefined,undefined,undefined],
    [scopeB,'progress',undefined,undefined,'deny'],
    [scopeA,'skill',undefined,undefined,undefined],
    [scopeB,'skill',undefined,undefined,'deny'],
  ];
  for(const [scopeId,rule,platform,account,expected] of cases){
    assert.equal(why(scopeId,rule,platform,account),expected,JSON.stringify([scopeId,rule,platform,account]));
  }
  const publishBan=s.localConstraints.listActive().find(r=>r.scopeKey==='global'&&r.exactTarget?.rule==='publish');
  assert.deepEqual(publishBan.exactTarget.excluded,[{scopeId:scopeA},{scopeId:scopeB,platform:'x',account:'@different'},{scopeId:scopeB,platform:'x',account:'@owner'}]);
  const specific=s.localConstraints.listActive().find(r=>r.exactTarget?.account==='@owner');
  assert.ok(s.localConstraints.revoke(specific.id));
  assert.equal(why(scopeA,'publish','x','@owner'),undefined,'revoking exact ban must not resurrect broader excluded ban');
});

test('migration writes durable rows before replacing old disk settings and retries never resurrect revoked rows',t=>{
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
  const count=s.localConstraints.listAll().length;
  assert.equal(count,9);
  assert.equal(s.mailMandates.list().length,0);
  const id=s.localConstraints.listActive().find(r=>r.exactTarget?.rule==='shellRead').id;
  for(const key of [id,mailHistoryId]) assert.equal(s.localConstraints.revoke(key),true);
  fs.writeFileSync(f.settingsPath,original);
  assert.deepEqual(new SettingsStore(f.dir,s.localConstraints).get().approvalNotices,migrated.get().approvalNotices);
  assert.equal(s.localConstraints.listAll().length,count);
  for(const key of [id,mailHistoryId]) assert.ok(s.localConstraints.listAll().find(r=>r.id===key).revokedAt);
});

test('pre-v28 mail migration source identity cannot resurrect a revoked constraint from stale settings',t=>{
  const f=fixture(t), db=new DatabaseSync(f.file);
  runSqliteMigrations(db,{projectSlug:String},28);
  db.prepare('INSERT INTO local_execution_constraints(id,scope_key,action_key,effect,source_text,source_message_id,mail_target_json,created_at,revoked_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(mailHistoryId,'global','mail','forbid','migrated',mailHistoryId,'{}',new Date().toISOString(),new Date().toISOString());
  db.close();
  f.write({defaults:{mail:'deny'},scopes:{}});
  const s=f.open();
  new SettingsStore(f.dir,s.localConstraints);
  assert.equal(s.localConstraints.listAll().length,1);
  assert.equal(s.localConstraints.listActive().length,0);
});

test('invalid legacy data is never stripped into clean config or partial enforcement rows; runtime rejects retired matrix',t=>{
  const f=fixture(t),s=f.open();
  const policies=[
    {defaults:{mail:['deny']},scopes:{}},
    {defaults:{mail:'dangerous'},scopes:{}},
    {defaults:{workspaceWrite:'deny'},scopes:{'ws:../bad':{mail:'deny'}}},
    {defaults:{mail:'deny'},scopes:{},targets:[{scopeId:'main',platform:'x',rules:{mail:'deny'}}]},
    {defaults:{mail:'deny'},scopes:{},targets:[{scopeId:'main',platform:'email',account:'UPPER@example.test',rules:{mail:'deny'}}]},
    {defaults:{siteCredential:'allow'},scopes:{}},
    {defaults:{protected:'deny'},scopes:{}},
    {defaults:{mail:'deny'},scopes:{},unknownPolicy:'ignore me'},
  ];
  for(const p of policies){
    f.write(p);const before=fs.readFileSync(f.settingsPath,'utf8');
    assert.throws(()=>new SettingsStore(f.dir,s.localConstraints),/权限|策略/);
    assert.equal(fs.readFileSync(f.settingsPath,'utf8'),before);
    assert.equal(s.localConstraints.listAll().length,0);
  }
  f.write({allowAll:true,defaults:{mail:'allow',publish:'allow',sandbox:'allow'},scopes:{main:{mail:'allow',workspaceWrite:'allow'}}});
  const settings=new SettingsStore(f.dir,s.localConstraints);
  assert.equal(Object.hasOwn(settings.get(),'approvals'),false);
  assert.equal(s.localConstraints.listAll().length,0);
  assert.equal(s.mailMandates.list().length,0);
  assert.throws(()=>settings.update({approvals:{allowAll:true,defaults:{},scopes:{}}}),/旧审批/);
  assert.throws(()=>settings.update({approvalNotices:[{rule:'sandbox',mode:'allow'}]}),/提醒/);
});

test('already-captured mail restriction in one workstream stays exact, not an email-platform alias',t=>{
  const f=fixture(t),s=f.open();
  const local=new LocalConstraintStore(s.localConstraints);
  local.captureFromVerifiedUserTurn('禁止发送邮件',{scopeId:scopeA,sourceMessageId:'paired-user-stop'});
  const guard=new MemoryConstraintGuard({localConstraints:s.localConstraints});
  assert.equal(guard.checkAction(action(scopeA)).decision,'deny');
  assert.equal(guard.checkAction(action(scopeB)),null);
  assert.equal(guard.checkAction(action('main')),null);
});


test('corrupt exact policy selectors fail closed instead of turning into a missing restriction',t=>{
  const f=fixture(t),s=f.open();
  f.write({defaults:{publish:'deny'},scopes:{}});
  new SettingsStore(f.dir,s.localConstraints);
  const db=new DatabaseSync(f.file);
  t.after(()=>db.close());
  const guard=new MemoryConstraintGuard({localConstraints:s.localConstraints});
  const input={scopeId:'main',rule:'publish',toolName:'structured'};
  assert.equal(guard.checkAction(input).decision,'deny');
  for(const json of ['null','{"rule":"wrong"}','{"rule":"publish","excluded":[{}]}','{"rule":"publish","account":"@a"}']){
    db.prepare('UPDATE local_execution_constraints SET exact_target_json=?').run(json);
    assert.throws(()=>guard.checkAction(input),/Invalid stored execution policy target/);
  }
});
