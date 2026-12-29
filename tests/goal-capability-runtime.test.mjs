import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {GoalReviewedSkillSource} from '../dist/adapters/capabilities/goal-reviewed-skill-source.js';
import {createGoalRuntimeHost} from '../dist/wiring/goal-runtime-host.js';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
for(const staged of [false,true])test('actual Goal runtime discovers '+(staged?'pinned staged source':'local pool candidate')+', independently evaluates and wakes blocked goal without manual Worker binding',{timeout:15000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'kith-capability-autonomy-')),skill=staged?join(root,'skill-sources','owner','brief','r1'):join(root,'skills','brief');mkdirSync(skill,{recursive:true});mkdirSync(join(root,'config'));
  const content='Validated procedure candidate: synthetic fixture',decl=JSON.stringify({id:'brief',provides:['goal.compute.brief'],requiresMcp:[]});
  writeFileSync(join(skill,'SKILL.md'),content);
  const fixtures=Array.from({length:5},(_,i)=>({id:'case-'+i,prompt:'Fixture index '+i,expected:'expected-'+i}));
  let fixtureVersion;
  if(staged){
    const hash=x=>createHash('sha256').update(x).digest('hex');writeFileSync(join(skill,'manifest.json'),decl);
    writeFileSync(join(root,'config','goal-capability-sources.json'),JSON.stringify({sources:[{kind:'skill',sourceId:'owner',itemId:'brief',revision:'r1',sha256:hash(content),manifestSha256:hash(decl)}]}));
    fixtureVersion=new GoalReviewedSkillSource(root).snapshot()[0].localCandidate.skillVersion;
  }
  const config=join(root,'config','goal-skills.json');
  writeFileSync(config,JSON.stringify({skills:[{id:'brief',provides:['goal.compute.brief'],requiresMcp:[],fixtures,...(fixtureVersion?{fixtureVersion}:{})}]}));
  let now=Date.now(),evaluations=0;const time=setInterval(()=>{now+=1000;},25).unref();
  const pin={connectionId:'fixture',version:1,name:'fixture',model:'fixed-model',source:'worker'},result=text=>({text,stopReason:'stop',modelSteps:1,toolCalls:0,inputTokens:10,outputTokens:10,durationMs:1});
  const host=createGoalRuntimeHost({workspace:root,now:()=>now,intervalMs:50,model:()=>({pin,catalogRevision:1,capacity:3}),openModel:()=>({
    pin,stop:async()=>({confirmed:true,evidence:'fixture stopped'}),prompt:async(text,_tools,_limits,signal)=>{
      signal.throwIfAborted();
      if(text.includes('Answer this synthetic test case')){
        const i=text.match(/Fixture index (\d+)/)?.[1];evaluations++;
        return result(text.includes('Candidate workflow instructions')?'expected-'+i:'incorrect');
      }
      if(text.includes('You are the Goal planner'))return result(JSON.stringify({tasks:[{key:'brief',objective:'produce fixture summary',capabilities:['goal.compute.brief'],acceptance:['fixture proof'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}]}));
      if(text.includes('Independently verify')){
        const d=JSON.parse(text.slice(text.lastIndexOf('\n')+1));
        return result(JSON.stringify({criteria:d.criteria.map((_,index)=>({index,passed:true,refs:[d.facts[0].ref],reason:'fixture evidence'}))}));
      }
      return result('verified fixture summary');
    }
  })});
  t.after(async()=>{clearInterval(time);await host.close();rmSync(root,{recursive:true,force:true});});
  host.kernel.createGoal({id:'g',kind:'once',title:'candidate skill fixture',objective:'use independently validated brief skill',acceptance:['proof'],constraints:[],requiredCapabilities:['goal.compute.brief'],authorizationRef:null,triggerSpec:null});
  assert.ok(host.port.enqueue('g','once','manual',now));
  assert.equal(host.port.workers().some(w=>w.registration.capabilities.available.includes('goal.compute.brief')),false);
  host.start();
  const end=Date.now()+12000;
  while(Date.now()<end&&!host.port.listRuns(5).some(r=>r.state==='succeeded'))await sleep(30);
  assert.ok(host.port.listRuns(5).some(r=>r.state==='succeeded'),JSON.stringify({occurrences:host.port.listOccurrences(10),discovery:host.discovery.list('g',1),workers:host.port.workers(),evaluations}));
  assert.equal(evaluations,10);assert.ok(host.port.workers().some(w=>w.registration.capabilities.available.includes('goal.compute.brief')));
  assert.equal(host.discovery.list('g',1)[0]?.state,'resolved');
  if(staged){
    // Owner withdrawal of exact fixtures immediately removes previously promoted staged capability.
    writeFileSync(config,JSON.stringify({skills:[{id:'brief',fixtureVersion,fixtures:[]}]}));host.refresh();
    assert.equal(host.port.workers().some(w=>w.state==='eligible'&&w.registration.capabilities.available.includes('goal.compute.brief')),false);
    assert.equal(host.skillView().find(s=>s.manifest.id==='brief').currentProfile.usable,false);
  }
});
