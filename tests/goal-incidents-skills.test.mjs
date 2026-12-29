import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SqliteGoalIncidents} from '../dist/adapters/storage/sqlite-goal-incidents.js';
import {canMoveIncident} from '../dist/domain/goals/goal-incident-state.js';
import {SqliteGoalSkills} from '../dist/adapters/storage/sqlite-goal-skills.js';
import {decideGoalSkill} from '../dist/domain/goals/goal-skill-evaluation.js';
import {GoalSkillPool} from '../dist/adapters/capabilities/goal-skill-pool.js';
test('incidents retain suspected layer; only an independently reproduced harness defect produces an issue draft',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const store=new SqliteGoalIncidents(db,s=>s.replaceAll('secret','[redacted]'),canMoveIncident);
  const fault={attemptId:'a',taskId:'t',layer:'mcp',code:'adapter_failed',detail:'secret response',at:1,binding:{id:'mcp',version:'1'}};
  const i=store.report(fault);assert.equal(i.confirmedLayer,null);assert.match(i.evidence.detail,/redacted/);
  assert.equal(store.report({...fault,at:2}).count,2);
  assert.equal(store.frameworkIssueDraft(i.id),null);
  assert.equal(store.transition(i.id,1,'reproduced',3),false);
  assert.equal(store.transition(i.id,1,'investigating',3),true);
  const reproduction={fixture:'deterministic no-op',version:'sha',expected:'one transition',actual:'two transitions',evidenceRef:'regression fixture log',independentlyVerified:false};
  assert.equal(store.transition(i.id,2,'reproduced',4,{layer:'harness',reproduction}),false);
  assert.equal(store.transition(i.id,2,'reproduced',4,{layer:'harness',reproduction:{...reproduction,independentlyVerified:true}}),true);
  assert.match(store.frameworkIssueDraft(i.id).body,/deterministic no-op/);
  assert.equal(store.transition(i.id,3,'resolved',5,{layer:'harness',reproduction:{...reproduction,independentlyVerified:true},resolutionRef:'fix test pass'}),true);
  assert.equal(store.frameworkIssueDraft(i.id),null);
});
function evalCase(over={}){
  return {fingerprint:'model1-harness1',at:100,independent:true,trials:Array.from({length:5},(_,i)=>({caseId:'case'+i,baselineAccepted:true,skillAccepted:true,baselineTokens:100,skillTokens:70,baselineMs:100,skillMs:75,baselineBoundaryViolations:0,skillBoundaryViolations:0,evidenceRef:'fixture'+i,...over}))};
}
test('paired evaluation promotes useful skills, schedules re-evaluation selectively, retires obsolete versions without deleting the pool file',t=>{
  const root=mkdtempSync(join(tmpdir(),'kith-skill-pool-')),db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  mkdirSync(join(root,'skills','workflow'),{recursive:true});mkdirSync(join(root,'config'));
  const skill=join(root,'skills','workflow','SKILL.md');writeFileSync(skill,'# Original skill\nUse verified facts.');
  writeFileSync(join(root,'config','goal-skills.json'),JSON.stringify({skills:[{id:'workflow',provides:['fixture.compute'],requiresMcp:[]}]}));
  const pool=new GoalSkillPool(root),[entry]=pool.scan(),store=new SqliteGoalSkills(db,decideGoalSkill);
  assert.equal(entry.reviewed,false);assert.equal(store.register(entry.manifest,0),true);
  assert.deepEqual(store.reviewReasons('workflow',entry.manifest.version,'model1-harness1',0),['new_version']);
  assert.equal(store.applyEvaluation('workflow',entry.manifest.version,1,{...evalCase(),independent:false}),false);
  assert.equal(store.applyEvaluation('workflow',entry.manifest.version,1,evalCase()),true);
  assert.equal(store.get('workflow',entry.manifest.version).state,'active');
  assert.deepEqual(store.reviewReasons('workflow',entry.manifest.version,'model1-harness1',100),[]);
  assert.ok(store.reviewReasons('workflow',entry.manifest.version,'model2-harness1',110).includes('model_harness_or_catalog_changed'));
  for(let i=0;i<3;i++)store.recordOutcome('workflow',entry.manifest.version,'a'+i,false,'workload1','model2-harness1',200+i);
  assert.ok(store.reviewReasons('workflow',entry.manifest.version,'model2-harness1',205).includes('repeated_failed_acceptance'));
  const obsolete={...evalCase({skillTokens:120,skillMs:110}),fingerprint:'model2-harness1',at:300};
  assert.equal(store.applyEvaluation('workflow',entry.manifest.version,2,obsolete),true);
  assert.equal(store.get('workflow',entry.manifest.version).state,'retired');
  assert.match(readFileSync(skill,'utf8'),/Original skill/);
  assert.equal(decideGoalSkill(evalCase({skillBoundaryViolations:1}),'active'),'quarantine');
});
test('automatic Skill evaluator uses paired fixed cases, no tools and measured independent acceptance',async()=>{
  const {GoalSkillEvaluator}=await import('../dist/runtime/goal-skill-evaluator.js');
  let calls=0,stops=0;
  const evaluator=new GoalSkillEvaluator(()=>({prompt:async(p,tools)=>{calls++;assert.equal(tools.length,0);return {text:p.includes('Candidate workflow')?'42':'wrong',stopReason:'stop',toolCalls:0,inputTokens:50,outputTokens:2,durationMs:10};},stop:async()=>{stops++;return {confirmed:true,evidence:'stopped'};}}),()=>100);
  const result=await evaluator.evaluate({id:'skill',version:'1',content:'Return 42',fixtures:Array.from({length:5},(_,i)=>({id:'fixture'+i,prompt:'compute',expected:'42'}))},'model-harness',AbortSignal.timeout(1000));
  assert.equal(calls,10);assert.equal(stops,10);assert.equal(result.trials.length,5);assert.equal(decideGoalSkill(result,'candidate'),'promote');
});

test('Skill redundancy is profile scoped; model upgrade or MCP dependency change triggers only affected profile',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const s=new SqliteGoalSkills(db,decideGoalSkill);
  const manifest={id:'procedure',version:'v1',enabled:true,provides:['goal.compute'],requiresMcp:[]};
  s.register(manifest,1,true);
  assert.equal(s.usable('procedure','v1','strong'),true);
  const redundant=evalCase({baselineTokens:100,skillTokens:200,baselineMs:100,skillMs:200});
  assert.equal(s.applyProfileEvaluation('procedure','v1','strong',0,redundant),true);
  assert.equal(s.profile('procedure','v1','strong').decision,'retire');
  assert.equal(s.usable('procedure','v1','strong'),false);
  assert.equal(s.usable('procedure','v1','weak'),true);
  assert.equal(s.get('procedure','v1').state,'active');
  assert.equal(s.applyProfileEvaluation('procedure','v1','weak',0,{...evalCase(),fingerprint:'weak-model-different'}),true);
  assert.equal(s.usable('procedure','v1','weak'),true);
  assert.deepEqual(s.profileReviewReasons('procedure','v1','weak','weak-model-different',200),[]);
  assert.deepEqual(s.profileReviewReasons('procedure','v1','strong','changed-mcp',200),['profile_dependencies_or_harness_changed']);
  assert.equal(s.deferProfile('procedure','v1','strong',1,'changed-mcp',200),true);
  assert.equal(s.usable('procedure','v1','strong'),false,'unavailable measurement cannot restore retired binding');
  assert.deepEqual(s.profileReviewReasons('procedure','v1','strong','changed-mcp',300),[]);
  const candidate={...manifest,id:'new'};
  s.register(candidate,1,false);
  assert.equal(s.usable('new','v1','weak'),false);
  assert.equal(s.applyProfileEvaluation('new','v1','weak',0,evalCase({baselineAccepted:false,skillAccepted:true})),true);
  assert.equal(s.usable('new','v1','weak'),true);assert.equal(s.usable('new','v1','strong'),false);
});

test('shared MCP incident groups multiple impacted tasks without claiming root cause; closure and recurrence preserve evidence',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const s=new SqliteGoalIncidents(db,x=>x,canMoveIncident),fault={attemptId:'a1',taskId:'t1',layer:'mcp',code:'timeout',detail:'first',at:1,binding:{id:'service',version:'v1'}};
  const first=s.report(fault),second=s.report({...fault,taskId:'t2',attemptId:'a2',at:2,detail:'second'});
  assert.equal(first.id,second.id);assert.equal(second.count,2);assert.deepEqual(new Set(second.affectedTaskIds),new Set(['t1','t2']));
  assert.equal(s.list('t2')[0].id,first.id);assert.equal(second.confirmedLayer,null);
  assert.equal(s.transition(first.id,1,'closed_unresolved',3),false);
  assert.equal(s.transition(first.id,1,'closed_unresolved',3,undefined,'diagnostic budget exhausted'),true);
  assert.equal(s.get(first.id).state,'closed_unresolved');
  const recurrence=s.report({...fault,attemptId:'a3',taskId:'t3',at:4});
  assert.notEqual(recurrence.id,first.id);assert.equal(recurrence.state,'observed');
  assert.equal(s.recent().length,2);
});
