import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {rehearseLegacyGoals} from '../dist/adapters/storage/goal-legacy-rehearsal.js';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
test('legacy CSDN/X, uncertain tasks and original chat history are preserved by a non-executable audited migration rehearsal',async t=>{
  const root=mkdtempSync(join(tmpdir(),'kith-migration-test-')),old=join(root,'old.db'),dest=join(root,'rehearsal'),projects=join(root,'projects');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(projects);writeFileSync(join(projects,'csdn.md'),'# CSDN\n原始运营目标');
  const source=new DatabaseSync(old);
  source.exec(`CREATE TABLE workstreams(slug TEXT PRIMARY KEY,title TEXT,status TEXT); INSERT INTO workstreams VALUES('csdn','CSDN','active'),('x-ops','X','active');
    CREATE TABLE missions(id TEXT PRIMARY KEY,title TEXT,goal TEXT,status TEXT); INSERT INTO missions VALUES('m','临时','原始目标','done');
    CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT);INSERT INTO tasks VALUES('t1','发文','waiting_approval'),('t2','旧任务','done');
    CREATE TABLE external_actions(id TEXT PRIMARY KEY,status TEXT);INSERT INTO external_actions VALUES('e','uncertain');
    CREATE TABLE approvals(id TEXT PRIMARY KEY,status TEXT);INSERT INTO approvals VALUES('a','pending');
    CREATE TABLE messages(id TEXT PRIMARY KEY,scope_id TEXT,role TEXT,content TEXT,created_at TEXT);
    INSERT INTO messages VALUES('1','main','user','按前面的方式','2026-01-01T00:00:00Z'),('2','main','assistant','历史回复','2026-01-01T00:01:00Z'),('3','ws:x-ops','assistant','worker private','2026-01-01T00:01:00Z');`);
  source.close();
  const before=readFileSync(old),report=await rehearseLegacyGoals({legacyDb:old,destination:dest,projectsDir:projects},reduceGoalTask);
  assert.deepEqual(readFileSync(old),before);
  assert.equal(report.pausedGoals,3);assert.equal(report.importedMainMessages,2);assert.equal(report.activeLegacyTasks,1);assert.equal(report.pendingExternalActions,1);
  assert.equal(report.warnings.length,1);assert.match(report.warnings[0],/x-ops/);
  const backup=new DatabaseSync(join(dest,'legacy-backup.db'),{readOnly:true});
  assert.equal(backup.prepare('SELECT count(*) n FROM messages').get().n,3);backup.close();
  const candidate=new DatabaseSync(join(dest,'kith.db'));
  assert.equal(candidate.prepare('SELECT mode FROM goal_runtime_identity').get().mode,'rehearsal');
  assert.equal(candidate.prepare('SELECT count(*) n FROM goals WHERE state=\'paused\'').get().n,3);
  assert.equal(candidate.prepare('SELECT count(*) n FROM goal_occurrences').get().n,0);
  assert.equal(candidate.prepare('SELECT count(*) n FROM goal_approvals').get().n,0);
  assert.equal(candidate.prepare('SELECT count(*) n FROM goal_chat_messages').get().n,2);
  assert.throws(()=>new SqliteGoalKernel(candidate,reduceGoalTask),/unaudited migration/);
  candidate.close();
  await assert.rejects(rehearseLegacyGoals({legacyDb:old,destination:dest},reduceGoalTask),/EEXIST/);
});

test('legacy Work schedule objectives and historical task receipts are preserved without replay; review revises paused Goal in place',async t=>{
  const {SqliteGoalLegacyHistory}=await import('../dist/adapters/storage/sqlite-goal-legacy-history.js');
  const {GoalLegacyReview}=await import('../dist/runtime/goal-legacy-review.js');
  const {GoalKernel}=await import('../dist/runtime/goal-kernel.js');
  const root=mkdtempSync(join(tmpdir(),'kith-legacy-plan-')),old=join(root,'old.db'),dest=join(root,'candidate');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=new DatabaseSync(old);
  source.exec(`CREATE TABLE workstreams(slug TEXT PRIMARY KEY,title TEXT,status TEXT,cadence TEXT,autonomy TEXT,platforms_json TEXT,skill_ids_json TEXT);
      INSERT INTO workstreams VALUES('csdn','CSDN','active','每天','full','["csdn"]','["research"]');
      CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT,status TEXT,receipt_json TEXT,created_at TEXT,updated_at TEXT);
      INSERT INTO tasks VALUES('t','历史发布','done','{"result":"historical confirmed link"}','2026-01-01T00:00:00Z','2026-01-01T00:01:00Z');
      CREATE TABLE workstream_runs(workstream_slug TEXT,task_id TEXT,created_at TEXT);INSERT INTO workstream_runs VALUES('csdn','t','2026-01-01T00:00:00Z');
      CREATE TABLE monitor_plans(id TEXT PRIMARY KEY,slug TEXT,name TEXT,kind TEXT,target TEXT,event_type TEXT,status TEXT,interval_sec INTEGER,schedule_local_time TEXT,schedule_time_zone TEXT,next_run_at TEXT);
      INSERT INTO monitor_plans VALUES('p1','csdn','每日研究','scheduled_task','read CSDN page','schedule.due','active',86400,'09:00','Asia/Shanghai','2026-12-28T01:00:00Z');`);
  source.close();
  const report=await rehearseLegacyGoals({legacyDb:old,destination:dest},reduceGoalTask);
  assert.equal(report.pausedGoals,1);
  const candidate=new DatabaseSync(join(dest,'kith.db'));
  const g=JSON.parse(candidate.prepare('SELECT definition_json FROM goals').get().definition_json);
  assert.equal(g.triggerSpec[1].kind,'daily');assert.equal(g.triggerSpec[1].objective,'read CSDN page');assert.equal(g.triggerSpec[1].scheduleLocalTime,'09:00');
  const history=new SqliteGoalLegacyHistory(candidate,x=>x).goal(g.id);
  assert.equal(history.metadata.plans[0].target,'read CSDN page');assert.match(history.history.find(r=>r.table==='tasks').receiptPreview,/historical confirmed link/);
  assert.equal(candidate.prepare('SELECT count(*) n FROM goal_occurrences').get().n,0);
  candidate.close();
  // Review is independently exercised on a paused candidate, not activation of legacy data.
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port);
  kernel.createGoal(g);port.pauseGoal(g.id,true,1,5);
  const scoped={triggerId:g.triggerSpec[1].id,objective:'read CSDN page',acceptance:['CSDN read evidence'],requiredCapabilities:['browser.read']};
  const now=Date.now(),makeReview=triggerScopes=>new GoalLegacyReview({goal:id=>port.getGoal(id),legacy:()=>history,open:()=>({prompt:async()=>({text:JSON.stringify({acceptance:['read proof'],capabilities:['browser.read'],triggerScopes,authorizationTargets:[{capability:'browser.read',target:'https://blog.csdn.net',maxRisk:'low',mode:'automatic',targetMatch:'origin'}]}),stopReason:'stop',toolCalls:0}),stop:async()=>({confirmed:true,evidence:'fixture'})}),capabilities:()=>['browser.read'],resources:()=>[{capability:'browser.read',target:'https://blog.csdn.net',label:'fixture'}],revise:(v,r)=>kernel.reviseGoal(v,r),sanitize:x=>x,now:()=>now});
  for(const proposed of [undefined,[],[{...scoped,objective:'changed'}],[{...scoped,requiredCapabilities:['email.send']}],[{...scoped,requiredCapabilities:['capability.unresolved']}],[scoped,scoped]]){
    assert.equal(await makeReview(proposed).prepare(g.id,1),false);assert.equal(port.getGoal(g.id).state,'paused');assert.ok(port.getGoal(g.id).definition.requiredCapabilities.includes('capability.unresolved'));
  }
  const review=makeReview([scoped]);
  assert.equal(await review.prepare(g.id,1),true);
  const revised=port.getGoal(g.id);assert.equal(revised.revision,2);assert.equal(revised.state,'paused');assert.equal(revised.definition.id,g.id);
  assert.deepEqual(revised.definition.requiredCapabilities,['browser.read']);assert.equal(revised.definition.triggerSpec[1].objective,'read CSDN page');assert.ok(revised.definition.triggerSpec[1].startAt>=now);
  assert.deepEqual(revised.definition.triggerSpec[1].scope,{objective:scoped.objective,acceptance:scoped.acceptance,requiredCapabilities:scoped.requiredCapabilities,authorizationTargets:[{capability:"browser.read",target:"https://blog.csdn.net",targetMatch:"origin"}]});
  assert.equal(port.root(revised.definition.authorizationRef),null);assert.equal(port.listOccurrences(10).length,0);
});

test('migration audits every schedule and enabled subscription, including beyond preview limits; unsupported work cannot resume',async t=>{
  const {SqliteGoalLegacyHistory}=await import('../dist/adapters/storage/sqlite-goal-legacy-history.js');
  const {GoalLegacyReview}=await import('../dist/runtime/goal-legacy-review.js');
  const root=mkdtempSync(join(tmpdir(),'kith-legacy-all-triggers-')),old=join(root,'old.db'),dest=join(root,'rehearsal');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=new DatabaseSync(old);
  source.exec(`CREATE TABLE workstreams(slug TEXT PRIMARY KEY,title TEXT,status TEXT,autonomy TEXT);
    INSERT INTO workstreams VALUES('csdn','CSDN','active','full'),('email','邮箱','active','full');
    CREATE TABLE tasks(id TEXT PRIMARY KEY,status TEXT);
    CREATE TABLE monitor_plans(id TEXT PRIMARY KEY,slug TEXT,name TEXT,kind TEXT,target TEXT,status TEXT,interval_sec INTEGER,schedule_local_time TEXT,schedule_time_zone TEXT,next_run_at TEXT);
    CREATE TABLE event_subscriptions(id TEXT PRIMARY KEY,target_slug TEXT,enabled INTEGER,event_type TEXT);
    INSERT INTO event_subscriptions VALUES('mail','email',1,'email.received'),('inactive','email',0,'email.received'),('orphan','gone',1,'email.received');`);
  const add=source.prepare("INSERT INTO monitor_plans VALUES(?,'csdn','plan','scheduled_task','read only',?,900,?,?,?)");
  add.run('invalid','active','07:30','No/Such/Zone','2026-01-01T00:00:00Z');
  for(let i=0;i<38;i++)add.run('p'+i,'active',null,null,'2026-01-01T00:00:00Z');
  add.run('paused','paused',null,null,'2026-01-01T00:00:00Z');source.close();
  const r=await rehearseLegacyGoals({legacyDb:old,destination:dest},reduceGoalTask);
  assert.equal(r.orphanedLegacyTriggers,1);
  const db=new DatabaseSync(join(dest,'kith.db'),{readOnly:true});t.after(()=>db.close());
  const history=new SqliteGoalLegacyHistory(db,x=>x);
  const idFor=slug=>db.prepare("SELECT goal_id FROM goal_legacy_index WHERE source_table='workstreams' AND source_id=?").get(slug).goal_id;
  const blog=idFor('csdn'),mail=idFor('email');
  assert.equal(history.goal(blog).unmappedTriggerCount,24); // 38 - 15 + invalid zone, not bounded by metadata previews
  assert.equal(history.goal(mail).unmappedTriggerCount,1); // inbox subscription without any monitor_plan
  assert.equal(db.prepare("SELECT count(*) n FROM goal_legacy_trigger_mappings").get().n,43);
  assert.equal(db.prepare("SELECT reason FROM goal_legacy_trigger_mappings WHERE source_id='invalid'").get().reason,'invalid_time_zone');
  assert.equal(db.prepare("SELECT reason FROM goal_legacy_trigger_mappings WHERE source_id='p37'").get().reason,'goal_trigger_limit');
  assert.equal(db.prepare("SELECT disposition FROM goal_legacy_trigger_mappings WHERE source_id='inactive'").get().disposition,'inactive');
  for(const id of [blog,mail]){
    const raw=db.prepare('SELECT * FROM goals WHERE id=?').get(id),definition=JSON.parse(raw.definition_json);
    const review=new GoalLegacyReview({goal:()=>({state:raw.state,revision:1,definition}),legacy:()=>history.goal(id),open:()=>assert.fail('incomplete mapping must block before model access'),revise:()=>assert.fail('must not revise or resume')});
    assert.equal(await review.prepare(id,1),false);assert.equal(raw.state,'paused');assert.ok(definition.requiredCapabilities.includes('capability.unresolved'));
  }
});
test('a receipt and historical write belong to both the Mission and the Work; exact legacy effect keys are evidence, not authority',async t=>{
  const {SqliteGoalLegacyHistory}=await import('../dist/adapters/storage/sqlite-goal-legacy-history.js');
  const {GoalLegacyReview}=await import('../dist/runtime/goal-legacy-review.js');
  const root=mkdtempSync(join(tmpdir(),'kith-legacy-multi-history-')),old=join(root,'old.db'),dest=join(root,'rehearsal');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'memory','projects'),{recursive:true});writeFileSync(join(root,'memory','projects','email.md'),'按原要求处理历史邮件。');
  const source=new DatabaseSync(old);
  source.exec(`CREATE TABLE workstreams(slug TEXT PRIMARY KEY,title TEXT,status TEXT); INSERT INTO workstreams VALUES('email','邮箱','active');
    CREATE TABLE missions(id TEXT PRIMARY KEY,title TEXT,goal TEXT,status TEXT); INSERT INTO missions VALUES('m','邮件任务','具体目标','active');
    CREATE TABLE tasks(id TEXT PRIMARY KEY,status TEXT,receipt_json TEXT); INSERT INTO tasks VALUES('t','done','{"result":"old proof"}');
    CREATE TABLE workstream_runs(workstream_slug TEXT,task_id TEXT,created_at TEXT);INSERT INTO workstream_runs VALUES('email','t','2026-01-01');
    CREATE TABLE mission_nodes(id TEXT PRIMARY KEY,mission_id TEXT,task_id TEXT);INSERT INTO mission_nodes VALUES('n','m','t');
    CREATE TABLE external_actions(id TEXT PRIMARY KEY,task_id TEXT,scope_id TEXT,status TEXT,platform TEXT,account TEXT,action_type TEXT,content_hash TEXT,target_key TEXT,external_id TEXT);
    INSERT INTO external_actions VALUES('effect','t','ws:email','confirmed','mail','fixture-account','send','legacy-hash','exact-business-key','verified-id');`);
  source.close();await rehearseLegacyGoals({legacyDb:old,destination:dest},reduceGoalTask);
  const db=new DatabaseSync(join(dest,'kith.db'),{readOnly:true});t.after(()=>db.close());
  const history=new SqliteGoalLegacyHistory(db,x=>x),prior=db.prepare('SELECT * FROM goal_legacy_confirmed_effects').get();
  assert.equal(prior.content_hash,'legacy-hash');assert.equal(prior.target_key,'exact-business-key');assert.equal(prior.external_id,'verified-id');
  for(const row of db.prepare('SELECT * FROM goals').all()){
    const id=row.id,h=history.goal(id),definition=JSON.parse(row.definition_json);
    assert.equal(h.historicalEffectCount,1);assert.match(h.history.find(r=>r.table==='tasks'&&r.id==='t').receiptPreview,/old proof/);
    assert.ok(h.history.some(r=>r.table==='external_actions'&&r.id==='effect'));
    const rule={capability:'email.send',target:'mail:fixture:to:r@example.test',targetMatch:'exact',mode:'approve',maxRisk:'high'};
    const review=new GoalLegacyReview({goal:()=>({state:'paused',revision:1,definition}),legacy:()=>h,resources:()=>[{...rule,label:'fixture'}],capabilities:()=>['email.send'],sanitize:x=>x,
      open:()=>({prompt:async()=>({text:JSON.stringify({acceptance:['发送成功'],capabilities:['email.send'],authorizationTargets:[rule]}),toolCalls:0,stopReason:'stop'}),stop:async()=>({confirmed:true})}),
      revise:()=>assert.fail('no verified cross-runtime dedupe mapping; never clear write requirement')});
    assert.equal(await review.prepare(id,1),false);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM goal_action_intents').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM goal_authorizations').get().n,0);
});
