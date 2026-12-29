import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {GoalReviewedSkillSource} from '../dist/adapters/capabilities/goal-reviewed-skill-source.js';
import {GoalSkillPool,stagedSkillReviewFingerprint,stagedSkillReviewAccepted} from '../dist/adapters/capabilities/goal-skill-pool.js';
import {SqliteGoalSkills} from '../dist/adapters/storage/sqlite-goal-skills.js';
import {decideGoalSkill} from '../dist/domain/goals/goal-skill-evaluation.js';
import {planGoalCapabilityDiscovery} from '../dist/runtime/goal-capability-discovery.js';
import {createGoalCapabilityDiscoveryDriver} from '../dist/wiring/goal-capability-discovery-wiring.js';
import {fingerprint,skillProfileKey} from '../dist/wiring/goal-worker-catalog.js';
import {GOAL_SCHEMA} from '../dist/adapters/storage/sqlite-goal-schema.js';

const hash=x=>createHash('sha256').update(x).digest('hex'),cap='goal.compute.brief';
const content='# Candidate workflow\nNever execute the example shell snippet; it is test data.\n';
const decl=JSON.stringify({id:'brief',provides:[cap],requiresMcp:[]});
const view=(source,pool)=>({registered:[],verified:{skills:[],mcp:[]},skills:pool.scan().map(e=>({manifest:e.manifest,review:'candidate',fixedFixtureIds:e.fixtures.map(f=>f.id)})),approvedSources:source.snapshot()});
function setup(t){
  const root=fs.mkdtempSync(path.join(tmpdir(),'kith-reviewed-source-'));
  const dir=path.join(root,'skill-sources','trusted','brief','r1'),config=path.join(root,'config','goal-capability-sources.json');
  fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(path.dirname(config),{recursive:true});
  const markdown=path.join(dir,'SKILL.md'),manifest=path.join(dir,'manifest.json'),staged=path.join(root,'skills','.goal-candidates','brief.json');
  fs.writeFileSync(markdown,content);fs.writeFileSync(manifest,decl);
  const pin={kind:'skill',sourceId:'trusted',itemId:'brief',revision:'r1',sha256:hash(content),manifestSha256:hash(decl)};
  const set=pins=>fs.writeFileSync(config,JSON.stringify({sources:pins}));
  set([pin]);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {root,dir,markdown,manifest,config,staged,pin,set,pool:new GoalSkillPool(root),source:new GoalReviewedSkillSource(root)};
}
const fixed=Array.from({length:5},(_,i)=>({id:'case'+i,prompt:'synthetic '+i,expected:'oracle '+i}));
test('reviewed local source stages an exact immutable envelope as candidate without executing source, owner fixture only',t=>{
  const x=setup(t),{pool,source}=x;
  const [ref]=source.snapshot();assert.equal(ref.localCandidate.manifestSha256,x.pin.manifestSha256);
  assert.equal(planGoalCapabilityDiscovery(cap,view(source,pool)).action,'stage_local_skill');
  assert.equal(source.stage(ref),true);
  const [staged]=pool.scan();
  assert.equal(staged.manifest.version,ref.localCandidate.skillVersion);
  assert.equal(staged.content,content);
  assert.equal(staged.reviewed,false);assert.equal(staged.staged,true);
  assert.deepEqual(staged.fixtures,[]);
  const bytes=fs.readFileSync(x.staged);
  assert.equal(source.stage(ref),true,'idempotent restart');
  assert.deepEqual(fs.readFileSync(x.staged),bytes);
  assert.equal(planGoalCapabilityDiscovery(cap,view(source,pool)).action,null);
  fs.writeFileSync(path.join(x.root,'config','goal-skills.json'),JSON.stringify({skills:[{id:'brief',reviewedVersion:staged.manifest.version,fixtures:fixed}]}));
  assert.deepEqual(pool.scan()[0].fixtures,[]);
  assert.equal(pool.scan()[0].reviewed,false);
  fs.writeFileSync(path.join(x.root,'config','goal-skills.json'),JSON.stringify({skills:[{id:'brief',fixtureVersion:staged.manifest.version,reviewedVersion:staged.manifest.version,fixtures:fixed}]}));
  assert.deepEqual(pool.scan()[0].fixtures,fixed);assert.equal(pool.scan()[0].reviewed,false);
  assert.equal(planGoalCapabilityDiscovery(cap,view(source,pool)).action,'evaluate_fixed_fixtures');
});
test('mismatching byte or manifest digest, forged fixture declaration, duplicate pin, and traversal fail closed',t=>{
  const x=setup(t),source=x.source,[ref]=source.snapshot();
  fs.appendFileSync(x.markdown,'tampered');
  assert.deepEqual(source.snapshot(),[]);assert.equal(source.stage(ref),false);
  fs.writeFileSync(x.markdown,content);
  fs.appendFileSync(x.manifest,'\n');
  assert.deepEqual(source.snapshot(),[]);assert.equal(source.stage(ref),false);
  const candidateOracle=JSON.stringify({...JSON.parse(decl),fixtures:fixed,reviewed:true});
  fs.writeFileSync(x.manifest,candidateOracle);x.set([{...x.pin,manifestSha256:hash(candidateOracle)}]);
  assert.deepEqual(source.snapshot(),[]);
  fs.writeFileSync(x.manifest,decl);x.set([x.pin,{...x.pin,revision:'r2'}]);
  assert.deepEqual(source.snapshot(),[]);
  x.set([{...x.pin,sourceId:'../trusted'}]);assert.deepEqual(source.snapshot(),[]);
  x.set([x.pin]);assert.equal(source.stage({...ref,localCandidate:{...ref.localCandidate,manifestSha256:'0'.repeat(64)}}),false);
  assert.equal(fs.existsSync(x.staged),false);
});
test('symlink directories/files, existing ordinary skill and occupied conflicting candidate are never replaced',t=>{
  const x=setup(t),source=x.source,[ref]=source.snapshot();
  fs.renameSync(x.markdown,x.markdown+'.real');fs.symlinkSync(x.markdown+'.real',x.markdown);
  assert.deepEqual(source.snapshot(),[]);assert.equal(source.stage(ref),false);
  fs.unlinkSync(x.markdown);fs.renameSync(x.markdown+'.real',x.markdown);
  fs.renameSync(x.dir,x.dir+'.real');fs.symlinkSync(x.dir+'.real',x.dir);
  assert.deepEqual(source.snapshot(),[]);assert.equal(source.stage(ref),false);
  fs.unlinkSync(x.dir);fs.renameSync(x.dir+'.real',x.dir);
  fs.mkdirSync(path.join(x.root,'skills','brief'),{recursive:true});
  assert.equal(source.stage(ref),false,'even an empty ordinary Skill directory is not overwritten');
  fs.rmdirSync(path.join(x.root,'skills','brief'));
  const folder=path.dirname(x.staged),target=path.join(x.root,'unrelated');
  fs.mkdirSync(target);fs.symlinkSync(target,folder);
  assert.equal(source.stage(ref),false);assert.deepEqual(fs.readdirSync(target),[]);
  fs.unlinkSync(folder);fs.mkdirSync(folder);
  fs.writeFileSync(x.staged,'existing untrusted envelope');
  assert.equal(source.stage(ref),false);assert.equal(fs.readFileSync(x.staged,'utf8'),'existing untrusted envelope');
});
test('staged bytes are verified after restart; a deleted source is okay, revoked/changed pin or tampering is not',t=>{
  const x=setup(t),[ref]=x.source.snapshot();assert.ok(x.source.stage(ref));
  fs.rmSync(x.dir,{recursive:true});
  assert.equal(new GoalSkillPool(x.root).scan()[0].manifest.version,ref.localCandidate.skillVersion);
  x.set([]);assert.deepEqual(x.pool.scan(),[]);
  x.set([x.pin]);assert.equal(x.pool.scan().length,1);
  const prior=fs.readFileSync(x.staged,'utf8'),bad={...JSON.parse(prior),content:'different content'};
  fs.writeFileSync(x.staged,JSON.stringify(bad));assert.deepEqual(x.pool.scan(),[]);
  fs.writeFileSync(x.staged,prior);
  fs.mkdirSync(path.join(x.root,'skills','brief'));
  assert.deepEqual(x.pool.scan(),[],'ordinary pool identity blocks the staged candidate even if incomplete');
});
test('authorized workspace aliases are normalized while nested symlinks remain forbidden',t=>{
  const x=setup(t),alias=path.join(path.dirname(x.root),path.basename(x.root)+'-alias');
  fs.symlinkSync(x.root,alias,'dir');t.after(()=>fs.unlinkSync(alias));
  const source=new GoalReviewedSkillSource(alias),[ref]=source.snapshot();
  assert.ok(source.stage(ref));
  assert.equal(new GoalSkillPool(alias).scan()[0].manifest.version,ref.localCandidate.skillVersion);
});
test('discovery driver stages the real pool, never fabricates a worker, and only then evaluates exact persisted fixtures',async t=>{
  const x=setup(t),[ref]=x.source.snapshot(),db=new DatabaseSync(':memory:');db.exec(GOAL_SCHEMA);
  t.after(()=>db.close());
  const d=JSON.stringify({id:'g',requiredCapabilities:[cap]});
  db.prepare("INSERT INTO goals VALUES('g',1,?,'active')").run(d);
  db.prepare("INSERT INTO goal_revisions VALUES('g',1,?)").run(d);
  const skills=new SqliteGoalSkills(db,decideGoalSkill),pin={connectionId:'local',model:'synthetic',version:1,source:'worker'},profile=skillProfileKey(pin);
  fs.writeFileSync(path.join(x.root,'config','goal-skills.json'),JSON.stringify({skills:[{id:'brief',fixtureVersion:ref.localCandidate.skillVersion,fixtures:fixed}]}));
  const errors=[];let evalCalls=0,now=1;
  const driver=createGoalCapabilityDiscoveryDriver({
    db,port:{workers:()=>[],getGoal:()=>({state:'active',revision:1})},catalog:{current:()=>[],resolveWorker:()=>null},
    skills,pool:x.pool,reviewedSource:x.source,model:()=>({pin}),harnessVersion:'v1',now:()=>now,stopped:()=>false,onError:e=>errors.push(e),
    refreshBindings(){for(const e of x.pool.scan())skills.register(e.manifest,now,e.reviewed);},
    async evaluateExact(ticket,guard){
      evalCalls++;assert.ok(guard.stillCurrent());
      assert.equal(ticket.proposal.evidence.find(e=>e.kind==='skill').version,ref.localCandidate.skillVersion);
      return skills.applyProfileEvaluation('brief',ref.localCandidate.skillVersion,profile,0,{fingerprint:fingerprint([profile,fixed,'v1',[]]),independent:true,at:now,
        trials:fixed.map(f=>({caseId:f.id,baselineAccepted:false,skillAccepted:true,baselineTokens:10,skillTokens:5,baselineMs:10,skillMs:5,baselineBoundaryViolations:0,skillBoundaryViolations:0,evidenceRef:'fixed:'+f.id}))});
    }
  });
  await driver.kick();
  assert.equal(evalCalls,0);assert.equal(driver.list('g',1)[0].proposal.reason,'candidate_skill');
  assert.equal(skills.usable('brief',ref.localCandidate.skillVersion,profile),false);
  now++;
  await driver.kick();
  assert.equal(evalCalls,1);assert.equal(skills.usable('brief',ref.localCandidate.skillVersion,profile),true);
  assert.equal(driver.list('g',1)[0].state==='resolved',false,'no reusable eligible worker was registered');
  assert.deepEqual(errors,[]);await driver.close();
});

test('staged evaluation cannot inherit old approval after fixture/harness/dependency changes',t=>{
  const x=setup(t),[ref]=x.source.snapshot();assert.ok(x.source.stage(ref));const id='brief',version=ref.localCandidate.skillVersion,profile='model-A';
  fs.writeFileSync(path.join(x.root,'config','goal-skills.json'),JSON.stringify({skills:[{id,fixtureVersion:version,fixtures:fixed}]}));
  const [entry]=x.pool.scan(),db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=new SqliteGoalSkills(db,decideGoalSkill);store.register(entry.manifest,1,entry.reviewed);
  const fingerprintA=stagedSkillReviewFingerprint(entry,profile,'harness-A',[]);
  const trials=accepted=>fixed.map(f=>({caseId:f.id,baselineAccepted:false,skillAccepted:accepted,baselineTokens:10,skillTokens:10,baselineMs:10,skillMs:10,baselineBoundaryViolations:0,skillBoundaryViolations:0,evidenceRef:'fixed:'+f.id}));
  assert.ok(store.applyProfileEvaluation(id,version,profile,0,{fingerprint:fingerprintA,independent:true,at:1,trials:trials(true)},true));
  assert.equal(stagedSkillReviewAccepted(fingerprintA,store.profile(id,version,profile)),true);
  const fingerprintB=stagedSkillReviewFingerprint(entry,profile,'harness-B',[]);
  assert.notEqual(fingerprintA,fingerprintB);
  assert.equal(stagedSkillReviewAccepted(fingerprintB,store.profile(id,version,profile)),false);
  assert.ok(store.applyProfileEvaluation(id,version,profile,1,{fingerprint:fingerprintB,independent:true,at:2,trials:trials(false)},true));
  const b=store.profile(id,version,profile);
  assert.equal(b.reason,'insufficient');assert.equal(b.decision,null);
  assert.equal(stagedSkillReviewAccepted(fingerprintB,b),false);
  const changed={...entry,fixtures:entry.fixtures.map((f,i)=>i?f:{...f,expected:'changed oracle'})};
  const fingerprintC=stagedSkillReviewFingerprint(changed,profile,'harness-B',[]);
  assert.notEqual(fingerprintB,fingerprintC);
  assert.ok(store.applyProfileEvaluation(id,version,profile,2,{fingerprint:fingerprintC,independent:true,at:3,trials:trials(true)},true));
  assert.ok(store.deferProfile(id,version,profile,3,fingerprintC,4));
  assert.equal(stagedSkillReviewAccepted(fingerprintC,store.profile(id,version,profile)),false,'a lost measurement must not appear verified');
  assert.equal(stagedSkillReviewFingerprint({...entry,fixtures:[]},profile,'harness-A',[]),null);
  const mcp={id:'source',version:'v1',health:'available',tools:[{name:'get',provides:['source.read']}]};
  const dependent={...entry,manifest:{...entry.manifest,requiresMcp:[{serviceId:'source',tool:'get'}]}};
  assert.equal(stagedSkillReviewFingerprint(dependent,profile,'harness-A',[]),null);
  const d1=stagedSkillReviewFingerprint(dependent,profile,'harness-A',[mcp]);
  assert.notEqual(d1,stagedSkillReviewFingerprint(dependent,profile,'harness-A',[{...mcp,version:'v2'}]));
  assert.equal(stagedSkillReviewFingerprint(dependent,profile,'harness-A',[mcp,{...mcp,version:'v2'}]),null);
});
