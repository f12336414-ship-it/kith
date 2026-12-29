import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SqliteGoalKernel} from '../dist/adapters/storage/sqlite-goal-kernel.js';
import {SqliteGoalChat} from '../dist/adapters/storage/sqlite-goal-chat.js';
import {GoalKernel} from '../dist/runtime/goal-kernel.js';
import {GoalAuthorityService} from '../dist/runtime/goal-authority-service.js';
import {GoalMainChat} from '../dist/runtime/goal-main-chat.js';
import {reduceGoalTask} from '../dist/domain/goals/task-state-machine.js';
async function fixture(t,output,resources=[]){
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),authority=new GoalAuthorityService(port),chat=new SqliteGoalChat(db);
  const main=new GoalMainChat({chat,port,model:()=>({prompt:async()=>({text:JSON.stringify(output),stopReason:'stop',toolCalls:0}),stop:async()=>({confirmed:true,evidence:'stopped'})}),createGoal:g=>kernel.createGoal(g),
    installAuthorization:r=>authority.installOwnerAuthorization(r),readCapabilities:()=>['browser.read','email.read'],knownCapabilities:()=>['browser.read','email.read'],knownResources:()=>resources,sanitize:x=>x,now:()=>1000});
  t.after(async()=>{await main.dispose();db.close();});
  const submit=async(id,text)=>{main.submit(id,text);for(let i=0;i<100;i++){const g=port.listGoals().find(g=>g.definition.objective===text);if(g&&main.history().some(m=>m.role==='assistant'))return g;await new Promise(r=>setTimeout(r,5));}throw Error('intake timeout');};
  return {port,submit};
}
test('explicit exact URL read can be delegated without repeated approval; model-only or prefix targets need owner scope confirmation',async t=>{
  const output={kind:'goal',title:'read',goalKind:'once',acceptance:['read proof'],capabilities:['browser.read'],authorizationTargets:[{capability:'browser.read',target:'https://x.com/home',maxRisk:'low',mode:'automatic'}]};
  const a=await fixture(t,output);
  const g=await a.submit('one','帮我查看 https://x.com/home');
  assert.equal(a.port.root(g.definition.authorizationRef).rules[0].target,'https://x.com/home');
  const b=await fixture(t,output);
  const h=await b.submit('two','查看 https://x.com/home-else');
  assert.equal(b.port.root(h.definition.authorizationRef),null);
  assert.equal(h.definition.authorizationProposal[0].target,'https://x.com/home');
});
test('explicit new-mail monitoring with a single verified account installs scoped notify grant and waits for real event, not fake initial run',async t=>{
  const output={kind:'goal',title:'mail',goalKind:'recurring',acceptance:['notify'],capabilities:['email.read']};
  const a=await fixture(t,output,[{capability:'email.read',target:'mailbox:fixture:INBOX',label:'fixture',sourceId:'email:fixture',email:'fixture@example.test'}]);
  const g=await a.submit('mail','收到新邮件时通知我');
  const trigger=g.definition.triggerSpec.find(t=>t.kind==='event');
  assert.equal(trigger.sourceId,'email:fixture');assert.equal(a.port.root(g.definition.authorizationRef).rules[0].mode,'notify');assert.equal(a.port.root(g.definition.authorizationRef).validUntil,253402300799999);assert.equal(a.port.listOccurrences(10).length,0);
});
test('unknown required capability retains the semantic name without fabricating a verified Worker or implicit authorization',async t=>{
  const a=await fixture(t,{kind:'goal',title:'publish',goalKind:'once',acceptance:['confirmed publication'],capabilities:['csdn.publish']});
  const g=await a.submit('missing','帮我发布 CSDN 文章');
  assert.deepEqual(g.definition.requiredCapabilities,['csdn.publish']);assert.equal(a.port.root(g.definition.authorizationRef),null);
  const {goalCapabilityGaps}=await import('../dist/domain/goals/goal-capability-gap.js');
  assert.deepEqual(goalCapabilityGaps(g.definition,1,['goal.compute'],[],[],null,1000),[{capability:'csdn.publish',reason:'not_in_pool',candidates:[]}]);
});

test('get_goal_result exposes run verifications and blocked per-task verification reason',async t=>{
  const db=new DatabaseSync(':memory:'),port=new SqliteGoalKernel(db,reduceGoalTask),kernel=new GoalKernel(port),chat=new SqliteGoalChat(db);
  const goal={id:'goal-ver-test',kind:'once',title:'Verify visibility',objective:'Verify visibility',acceptance:['done'],constraints:[],authorizationRef:null,requiredCapabilities:['goal.compute'],triggerSpec:null};
  kernel.createGoal(goal);
  assert.ok(port.enqueue(goal.id,'initial','manual',1000));
  const {SqliteGoalScheduling}=await import('../dist/adapters/storage/sqlite-goal-scheduling.js');
  const store=new SqliteGoalScheduling(db);
  const planClaim=store.claimPlan(1000,60000);
  const tasks=[{key:'t1',objective:'check',acceptance:['done'],capabilities:['goal.compute'],dependsOn:[],effectRisk:'read_only',maxAttempts:1}];
  store.settlePlan(planClaim,tasks,'planned',1000);
  const run=port.startRun(goal.id,'initial',tasks,1000);
  const task=port.listTasks(run.id)[0];
  db.prepare("INSERT INTO goal_verifications VALUES('task',?,?,?,?,NULL,NULL,NULL,'acceptance_not_verified')").run(task.id,run.id,null,'blocked');
  let toolResult;
  const main=new GoalMainChat({
    chat,
    port,
    verifications:runId=>store.verificationStatus(runId),
    model:()=>({
      prompt:async(_prompt,tools)=>{
        const getGoalResult=tools.find(x=>x.name==='get_goal_result');
        toolResult=await getGoalResult.invoke({runId:run.id},new AbortController().signal);
        return {text:JSON.stringify({kind:'reply',text:'checked'}),stopReason:'stop',toolCalls:1};
      },
      stop:async()=>({confirmed:true,evidence:'stopped'}),
    }),
    createGoal:g=>kernel.createGoal(g),
    knownCapabilities:()=>['goal.compute'],
    sanitize:x=>x,
    now:()=>2000,
  });
  t.after(async()=>{await main.dispose();db.close();});
  main.submit('check-run','查询结果');
  for(let i=0;i<100;i++){if(toolResult&&main.history().some(m=>m.role==='assistant'))break;await new Promise(r=>setTimeout(r,10));}
  assert.equal(toolResult.state,run.state);
  assert.deepEqual(toolResult.verifications,[{subject:'task',id:task.id,state:'blocked',reason:'acceptance_not_verified'}]);
  assert.deepEqual(toolResult.tasks[0].verification,{subject:'task',id:task.id,state:'blocked',reason:'acceptance_not_verified'});
});
