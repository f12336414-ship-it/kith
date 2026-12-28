// Real local Chromium, production route modules, SQLite, and coordinator; no model, network or external account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {projectSlug} from '../dist/kernel/project-slug.js';
import {redactSecrets} from '../dist/kernel/dlp.js';
import {MemoryService} from '../dist/domain/memory/memory-service.js';
import {EventBus} from '../dist/kernel/event-bus.js';
import {TaskStoreService} from '../dist/runtime/tasks/task-store-service.js';
import {ProactiveEngine} from '../dist/runtime/proactive.js';
import {WorkstreamService} from '../dist/runtime/workstreams/workstream-service.js';
import {WorkstreamRuntime} from '../dist/runtime/workstreams/workstream-runtime.js';
import {MissionOrchestrator} from '../dist/runtime/tasks/mission-orchestrator.js';
import {buildGoalOverview} from '../dist/runtime/workstreams/goal-overview.js';
import {createGoalRoutes} from '../dist/adapters/channels/web-routes-goals.js';
import {createMissionRoutes} from '../dist/adapters/channels/web-routes-missions.js';
import {createKnowledgeRoutes} from '../dist/adapters/channels/web-routes-knowledge.js';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';

async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kith-verified-goals-'));
  const store=createSqliteStorage(path.join(root,'state.sqlite'),root,{projectSlug,sanitize:redactSecrets});
  const bus=new EventBus(), memory=new MemoryService(root,store.memory,bus,false);
  memory.init();
  const tasks=new TaskStoreService(store.tasks,bus,undefined,store.approvals,undefined,{workstreams:store.workstreams,schedulerControl:store.schedulerControl});
  const notifier={async notify(){}};
  const proactive=new ProactiveEngine(store.proactive,memory,notifier,bus);
  const skills={listSkills:()=>[],readSkill:()=>null};
  const workstreams=new WorkstreamService({memory,artifacts:store.artifacts,tasks,proactive,skills,workstreamRepo:store.workstreams,
    actionRepo:store.actions,monitorRepo:store.monitors,subscriptionRepo:store.subscriptions,eventRepo:store.events,eventBus:bus});
  const runtime=new WorkstreamRuntime({workspaceDir:root,workstreams,tasks,taskRepo:store.tasks,monitors:store.monitors,
    subscriptions:store.subscriptions,events:store.events,schedulerControl:store.schedulerControl,actionRepo:store.actions,proactive,
    schedule:store.schedule,proactiveRepo:store.proactive,messageRepo:store.messages,
    sandbox:{name:'test-no-execution',async exec(){throw new Error('No sandbox execution in this test');}},notifier,eventBus:bus});
  const missions=new MissionOrchestrator({workspaceDir:root,missionRepo:store.missions,tasks,
    cancelTask:async taskId=>{store.tasks.updateStatus(taskId,'cancelled');return {taskId,status:'cancelled'};},
    workstreams:store.workstreams,messageRepo:store.messages,proactive,eventBus:bus,schedulerControl:store.schedulerControl,
    listTaskActions:id=>store.actions.listByTask(id),readArtifact:p=>store.artifacts.readArtifact(p),
    verifyArtifact:p=>store.artifacts.inspectArtifact(p)?.exists===true,ensureDir:dir=>fs.mkdirSync(dir,{recursive:true})});
  workstreams.createWorkstream({title:'跟进医疗项目',slug:'hospital',goal:'按周整理项目进展',nextStep:'核对本周交付材料'});
  workstreams.createWorkstream({title:'了解开源技术',slug:'reading',goal:'长期了解新的技术方向'});
  // Only the coordinator creates the plan. All worker activity below is a synthetic durable receipt.
  const part=missions.createMission({title:'本周交付计划',goal:'交付两项材料',maxRetries:0,steps:[
    {nodeKey:'prepare',title:'核对材料',objective:'核对两份文件',workerType:'temp',tempRole:'fixture-reader',acceptanceCriteria:['有材料清单']},
    {nodeKey:'review',title:'整理清单',objective:'输出材料清单',workerType:'temp',tempRole:'fixture-reader',dependsOn:['prepare'],acceptanceCriteria:['有明确清单']},
  ]},'ws:hospital');
  const fail=missions.createMission({title:'离线报告',goal:'核对失败后再重试',steps:[
    {nodeKey:'report',title:'生成报告',objective:'执行离线报告',workerType:'temp',tempRole:'fixture-reporter',maxRetries:0,acceptanceCriteria:['有可读报告']},
  ]});
  const review=missions.createMission({title:'结果待核对计划',goal:'不把未知结果当成功',steps:[
    {nodeKey:'review',title:'核对中断',objective:'核对中断结果',workerType:'temp',tempRole:'fixture-reader',acceptanceCriteria:['实际结果可核验']},
  ]});
  function finish(taskId,status,summary) {
    const task=store.tasks.getById(taskId);
    const receipt={taskId,scopeId:task.scopeId,status,summary,...(status==='done'?{reportedOutcome:{status:'completed',summary}}:{}),finishedAt:new Date().toISOString()};
    store.tasks.finish(receipt,summary);
    missions.onTaskSettled(task,receipt,summary);
  }
  finish(fail.nodes[0].taskId,'failed','离线数据尚未准备');
  const rawTask=store.tasks.getById(review.nodes[0].taskId);
  missions.onTaskSettled(rawTask,{taskId:rawTask.id,scopeId:rawTask.scopeId,status:'done',summary:'Worker 自称完成',finishedAt:new Date().toISOString()},'Worker 自称完成');
  const reconciled=missions.createMission({title:'核对原有回执',goal:'只依据可信证据继续后续计划',steps:[
    {nodeKey:'source',title:'核对原有记录',objective:'已有结果核验',workerType:'temp',tempRole:'fixture-reader'},
    {nodeKey:'next',title:'整理核验记录',objective:'仅整理核验后的记录',workerType:'temp',tempRole:'fixture-reader',dependsOn:['source']},
  ]});
  const original=store.tasks.getById(reconciled.nodes.find(n=>n.nodeKey==='source').taskId);
  const actionId='synthetic-review-'+original.id;
  assert.equal(store.actions.reserve({id:actionId,taskId:original.id,scopeId:original.scopeId,platform:'x',account:'fixture-only',
    actionType:'publish',contentHash:original.id}).allowed,true);
  store.actions.markAllReservedUncertain('合成测试记录，尚未核实');
  finish(original.id,'done','原任务已有持久回执');
  const resolveOriginal=()=>store.actions.finish({actionId,status:'confirmed',note:'合成的 owner 核验证据，未真实外发'},
    {taskId:original.id,scopeId:original.scopeId},'uncertain','user_reconcile');
  const projection=()=>buildGoalOverview(workstreams.listWorkstreams(),missions.listMissions(100).map(m=>missions.getMissionDetail(m.id)));
  const sessions=new WebSessions(root,path.join(root,'sessions'));
  const routes=[createGoalRoutes(projection),createMissionRoutes({
    listMissions:n=>missions.listMissions(n),getMissionDetail:id=>missions.getMissionDetail(id),
    retryNode:(id,n)=>missions.retryNode(id,n),reviewNode:(id,n)=>missions.reviewNode(id,n),cancelMission:(id,reason)=>missions.cancelMission(id,reason),
    listTempRoleCandidates:()=>[],promoteTempRole:()=>{throw new Error('unused');},
  }),createKnowledgeRoutes({memory,skills,artifacts:store.artifacts,workstreams:{
    listWorkstreams:()=>workstreams.listWorkstreams(),getWorkstreamDetail:s=>workstreams.getWorkstreamDetail(s),
    createWorkstream:i=>workstreams.createWorkstream(i),updateWorkstream:(s,p)=>workstreams.updateWorkstream(s,p),
    triggerWorkstream:(s,note,autonomyLimit)=>runtime.triggerStep(s,{source:'user',actor:'user',summary:note??'',autonomyLimit}),
  }}),{name:'fixture-read-only',async handle(c){
    const data={'/api/settings':{settings:{}},'/api/secrets':{secrets:[]},'/api/mcps':{servers:[]},'/api/tools':{},
      '/api/emails':{accounts:[],presets:[]},'/api/tasks':{tasks:tasks.listTasks()},'/api/approvals':{approvals:[]},
      '/api/chat/history':{messages:[]},'/api/chat/scopes':{scopes:[{scopeId:'main'}]}};
    if(c.method!=='GET'||!Object.hasOwn(data,c.url.pathname))return false;
    c.sendJson(200,data[c.url.pathname]);return true;
  }}];
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),routes,bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();
  t.after(async()=>{runtime.dispose();await web.stop();store.close();fs.rmSync(root,{recursive:true,force:true});});
  return {origin:'http://127.0.0.1:'+web.getPort(),sessions,store,missions,workstreams,part,fail,review,reconciled,resolveOriginal,finish,projection};
}

test('real Chromium goal center: plan coordination, real progress, retry, stop, empty plan, diagnostics, responsive UI',async t=>{
  const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE||'playwright');
  const h=await fixture(t);
  const browser=await chromium.launch({executablePath:process.env.KITH_TEST_CHROMIUM||undefined,headless:true,args:['--disable-dev-shm-usage','--disable-gpu']});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1280,height:800}});page.setDefaultTimeout(12000);
  page.on('pageerror',e=>t.diagnostic('page error: '+e.message));
  await page.route('**/*',r=>r.request().url().startsWith(h.origin+'/')?r.continue():r.abort());
  await page.goto(h.origin+'/');await page.locator('#code').fill(h.sessions.issue());
  await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'配对并打开 Kith'}).click()]);
  await page.locator('[data-view=goals]').click();
  const goal=id=>page.locator('[data-overview-id="'+id+'"]');
  const hospital=goal('ws:hospital'),reading=goal('ws:reading'),part=goal(h.part.mission.id),failed=goal(h.fail.mission.id),review=goal(h.review.mission.id);
  await hospital.getByText('跟进医疗项目',{exact:true}).waitFor();
  await reading.getByText('尚无可执行的计划',{exact:true}).waitFor();
  assert.equal(await reading.locator('[data-goal-action=trigger]').count(),0);
  assert.equal(await part.count(),1);
  assert.equal(await hospital.locator('[data-overview-id="'+h.part.mission.id+'"]').count(),1);
  assert.equal(await page.locator('#work-execution-details').evaluate(e=>e.open),false);
  assert.equal(await page.locator('#diagnostic-workstream').isVisible(),false);
  await part.getByText(/0\/2 步完成/).waitFor();
  await review.getByText(/0\/1 步完成/).waitFor();
  await review.locator('summary').first().click();
  await review.getByText(/没有可验证的已落盘任务回执/).first().waitFor();
  assert.equal(await review.locator('[data-retry-node]').count(),0);
  async function recheck(card){
    const button=card.getByRole('button',{name:'重新核对已有证据'});
    await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith('/review')&&r.ok()),button.click()]);
  }
  await recheck(review);
  await page.locator('#goal-overview [role=status]').filter({hasText:'保持待核对'}).waitFor();
  assert.equal(h.missions.getMissionDetail(h.review.mission.id).nodes[0].status,'needs_review');
  assert.equal(h.missions.getMissionDetail(h.review.mission.id).nodes[0].attempt,1);
  const reconciled=goal(h.reconciled.mission.id);
  await reconciled.locator('summary').first().click();
  await recheck(reconciled);
  await page.locator('#goal-overview [role=status]').filter({hasText:'保持待核对'}).waitFor();
  assert.ok(h.resolveOriginal());
  await recheck(reconciled);
  await reconciled.getByText(/1\/2 步完成/).waitFor();
  const verified=h.missions.getMissionDetail(h.reconciled.mission.id);
  assert.equal(verified.nodes.find(n=>n.nodeKey==='source').taskId,h.reconciled.nodes.find(n=>n.nodeKey==='source').taskId);
  assert.equal(verified.nodes.find(n=>n.nodeKey==='source').attempt,1);
  assert.equal(verified.nodes.find(n=>n.nodeKey==='source').status,'done');
  assert.equal(verified.nodes.find(n=>n.nodeKey==='next').status,'running');
  await failed.locator('summary').first().click();
  await failed.getByText(/离线数据尚未准备/).first().waitFor();
  assert.equal(await failed.locator('.goal-execution-detail').first().evaluate(e=>e.open),false);
  const oldTask=h.missions.getMissionDetail(h.fail.mission.id).nodes[0].taskId;
  await failed.locator('[data-retry-node]').click();
  await failed.getByText('正在推进',{exact:true}).first().waitFor();
  const retried=h.missions.getMissionDetail(h.fail.mission.id).nodes[0];
  assert.notEqual(retried.taskId,oldTask);
  assert.equal(retried.attempt,2);
  h.finish(h.part.nodes.find(n=>n.nodeKey==='prepare').taskId,'done','材料清单已写入任务回执');
  const next=h.missions.getMissionDetail(h.part.mission.id).nodes.find(n=>n.nodeKey==='review');
  assert.equal(next.status,'running');
  await part.getByText(/1\/2 步完成/).waitFor();
  await part.getByText(/整理清单 · 正在推进/).waitFor();
  await hospital.locator(':scope > .goal-overview-actions [data-goal-action=pause]').click();
  await hospital.locator(':scope > .goal-overview-actions [data-goal-action=resume]').waitFor();
  assert.equal(h.workstreams.getWorkstream('hospital').status,'paused');
  await hospital.locator(':scope > .goal-overview-actions [data-goal-action=resume]').click();
  await hospital.locator(':scope > .goal-overview-actions [data-goal-action=pause]').waitFor();
  assert.equal(h.workstreams.getWorkstream('hospital').status,'active');
  await hospital.locator(':scope > .goal-overview-actions [data-goal-action=trigger]').click();
  await hospital.getByText(/核对本周交付材料 · 等待执行/).waitFor();
  assert.equal(await hospital.locator(':scope > .goal-step').filter({hasText:'核对本周交付材料'}).count(),1);
  assert.equal(h.projection().find(g=>g.id==='ws:hospital').current.status,'queued');
  await hospital.locator(':scope > .goal-work-detail > summary').click();
  await hospital.getByRole('button',{name:'打开执行详情'}).click();
  assert.equal(await page.locator('#work-execution-details').evaluate(e=>e.open),true);
  assert.equal(await page.locator('#diagnostic-workstream').inputValue(),'hospital');
  // Owner-only technical settings save; no raw plan or new worker creation form.
  await page.locator('#btn-new-work').click();
  await page.locator('#work-dialog').waitFor();
  assert.equal(await page.locator('#wf-goal,#wf-next,#wf-content').count(),0);
  await page.locator('#wf-cadence').fill('每周整理一次');
  await page.locator('#work-dialog').getByRole('button',{name:'保存',exact:true}).click();
  await page.locator('#work-dialog').waitFor({state:'hidden'});
  assert.equal(h.workstreams.getWorkstream('hospital').cadence,'每周整理一次');
  await page.locator('#work-execution-details > summary').click();
  const detail=part.locator('[data-plan-detail]');
  if(!(await detail.evaluate(el=>el.open)))await detail.locator(':scope > summary').click();
  await detail.locator('[data-stop-mission]').waitFor();
  page.once('dialog',d=>d.accept());
  await detail.locator('[data-stop-mission]').click();
  await part.locator(':scope > .goal-overview-title [data-state=cancelled]').waitFor();
  assert.equal(h.missions.getMissionDetail(h.part.mission.id).mission.status,'cancelled');
  await page.locator('#btn-discuss-new-goal').click();
  assert.equal(await page.locator('#chat-input').isVisible(),true);
  await page.locator('[data-view=goals]').click();
  await hospital.waitFor();
  await page.route('**/api/goals',r=>r.fulfill({status:503,contentType:'application/json',body:'{"error":"synthetic unavailable"}'}));
  await page.locator('[data-view=chat]').click();await page.locator('[data-view=goals]').click();
  await page.locator('#goal-overview').getByText(/无法读取当前目标/).waitFor();
  await page.unroute('**/api/goals');
  await page.route('**/api/goals',r=>r.fulfill({status:200,contentType:'application/json',body:'{"goals":[]}'}));
  await page.locator('[data-view=chat]').click();await page.locator('[data-view=goals]').click();
  await page.locator('#goal-overview').getByText('还没有需要跟进的目标',{exact:true}).waitFor();
  await page.unroute('**/api/goals');
  await page.locator('[data-view=chat]').click();await page.locator('[data-view=goals]').click();await hospital.waitFor();
  await page.setViewportSize({width:390,height:844});
  for(const {system,setting} of [{system:'dark',setting:'light dark'},{system:'light',setting:'light dark'},{system:'light',setting:'dark'},{system:'dark',setting:'light'}]){
    await page.emulateMedia({colorScheme:system});
    await page.evaluate(value=>document.querySelector('meta[name=color-scheme]').setAttribute('content',value),setting);
    const colors=await page.locator('.goal-work-page button.btn:visible:enabled:not(.btn-danger-outline)').evaluateAll(buttons=>{
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      function rgba(color){ctx.clearRect(0,0,1,1);ctx.fillStyle='transparent';ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return Array.from(ctx.getImageData(0,0,1,1).data);}
      function luminance([r,g,b]){
        const linear=x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;};
        return .2126*linear(r)+.7152*linear(g)+.0722*linear(b);
      }
      return buttons.map(b=>{const css=getComputedStyle(b),bg=rgba(css.backgroundColor),fg=rgba(css.color),a=luminance(bg),f=luminance(fg);return {label:b.textContent.trim(),opaque:bg[3]===255&&fg[3]===255,contrast:(Math.max(a,f)+.05)/(Math.min(a,f)+.05)};});
    });
    assert.ok(colors.length>=5);
    for(const c of colors)assert.ok(c.opaque&&c.contrast>=4.5,JSON.stringify(c));
  }
  await page.emulateMedia({colorScheme:'dark'});await page.evaluate(()=>document.querySelector('meta[name=color-scheme]').setAttribute('content','light dark'));
  assert.equal(await page.locator('#goal-overview').evaluate(e=>e.scrollWidth<=e.clientWidth+2),true);
  assert.equal(await page.locator('#btn-discuss-new-goal').isVisible(),true);
  if(process.env.KITH_GOAL_SCREENSHOT)await page.screenshot({path:process.env.KITH_GOAL_SCREENSHOT,animations:'disabled'});
});
