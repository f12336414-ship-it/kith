// Paired real Chromium and production HTTP/SQLite/TaskLane. Only provider responses and
// incoming events are synthetic; no external sites, accounts, publishing or mail sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {bootP0Harness,withTempWs} from './helpers/p0-harness.mjs';
import {until} from './wait-for.mjs';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {createWorkerRoutes} from '../dist/adapters/channels/web-routes-workers.js';
import {createTaskTimelineRoutes} from '../dist/adapters/channels/web-routes-task-timeline.js';
import {buildTaskTimeline} from '../dist/runtime/tasks/task-timeline.js';
import {createMailMandateRoutes} from '../dist/adapters/channels/web-routes-mail-mandates.js';
import {createGoalPermissionRoutes} from '../dist/adapters/channels/web-routes-goal-permissions.js';
import {createGoalRoutes} from '../dist/adapters/channels/web-routes-goals.js';
import {createKnowledgeRoutes} from '../dist/adapters/channels/web-routes-knowledge.js';
import {buildGoalOverview} from '../dist/runtime/workstreams/goal-overview.js';
import {modelAdmission} from '../dist/runtime/model-routing.js';

const pin={connectionId:'synthetic',name:'Synthetic',model:'fixture',version:1,source:'default'};
const connection={id:pin.connectionId,name:pin.name,kind:'acp',models:[pin.model],maxTasks:4,version:1,httpMcp:true};
const report=summary=>({text:summary+'\n```kith-result\n'+JSON.stringify({status:'completed',summary})+'\n```',stopReason:'end_turn',toolCalls:0,durationMs:1});

async function serve(h,ws){
  const e=h.env,sessions=new WebSessions(ws,path.join(ws,'ui-test-worker-sessions'));
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),[
    createGoalPermissionRoutes({localConstraints:e.store.localConstraints,journal:e.store.journal}),
    createMailMandateRoutes({store:e.store.mailMandates,actions:e.store.actions,localConstraints:e.store.localConstraints,
      senderIdentity:()=>({id:'test-mail',email:'fixture@example.test'}),scopeAvailable:s=>s==='main'||e.workstreams.listWorkstreams().some(w=>'ws:'+w.slug===s)}),
    createWorkerRoutes({workers:e.store.workers,connections:()=>[connection],activeTaskIds:()=>e.taskLane.activeTaskIds(),schedulerStopped:()=>e.taskLane.isStopped(),
      onChanged:()=>{e.taskLane.kick();e.bus.emit('worker.updated',{});}}),
    createTaskTimelineRoutes(id=>{const d=e.store.taskTimeline.read(id);return d?buildTaskTimeline(d,{
      live:e.taskLane.activeTaskIds().has(id),waitingReason:e.taskLane.workerWaitReason(id),trace:e.activity.readTaskTrace(d.task),
      verifyArtifact:(r,o)=>e.store.artifacts.verifyOwnedArtifact(r,o)}):null;}),
    createGoalRoutes(()=>buildGoalOverview(e.workstreams.listWorkstreams(),[],{task:id=>e.store.tasks.getById(id),waitingReason:id=>e.taskLane.workerWaitReason(id),
      monitorPlans:s=>e.store.monitors.listPlans(s),subscriptions:s=>e.store.subscriptions.listSubscriptions(s)})),
    createKnowledgeRoutes({memory:e.mem,skills:{listSkills:()=>[],readSkill:()=>null},artifacts:e.store.artifacts,workstreams:{
      listWorkstreams:()=>e.workstreams.listWorkstreams(),getWorkstreamDetail:s=>e.workstreams.getWorkstreamDetail(s),
      createWorkstream:i=>e.workstreams.createWorkstream(i),updateWorkstream:(s,p)=>e.workstreams.updateWorkstream(s,p),
      triggerWorkstream:(s,n,a)=>e.runtime.triggerStep(s,{source:'user',actor:'user',summary:n??'',autonomyLimit:a}),
      ingestWorkstreamEvent:(s,input)=>e.runtime.ingestEvent(s,input),
    }}),e.monitoringRoutes,
    {name:'fixture-read-only',async handle(c){
      const data={'/api/settings':{settings:{}},'/api/secrets':{secrets:[]},'/api/mcps':{servers:[]},'/api/tools':{},
        '/api/emails':{accounts:[{id:'test-mail',label:'合成邮箱',email:'fixture@example.test',hasPassword:true}],presets:[]},
        '/api/chat/scopes':{scopes:[{scopeId:'main'}]},'/api/missions':{missions:[],tempRoles:[]},
        '/api/proactive':{topics:[]},'/api/evolution':{items:[]},'/api/discovery':{items:[]},
        '/api/usage':{status:{busy:false,activeScopeId:'main'},usage:{}},'/api/login-requests':{requests:[]}};
      if(c.method!=='GET'||!Object.hasOwn(data,c.url.pathname))return false;
      c.sendJson(200,data[c.url.pathname]);return true;
    }},e.chatTaskRoutes,
  ], e.bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start();
  return {web,sessions,origin:'http://127.0.0.1:'+web.getPort()};
}

test('real Work browser: reusable profiles, independent goals, real daily and event dispatch, capacity, replacement and restart',async t=>{
  await withTempWs(async ws=>{
    const prompts=[],releases=Array.from({length:3},()=>Promise.withResolvers());
    const h=bootP0Harness(ws,{pinModel:()=>pin,admission:(task,active)=>modelAdmission({connections:[connection]},task,active),
      onPrompt:async({taskId,scopeId,text})=>{
        const i=prompts.length;prompts.push({taskId,scopeId,text});if(releases[i])await releases[i].promise;
        return report('本地合成回执 '+scopeId);
      }});
    const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE||'playwright');
    let ui,browser;
    try{
      let e=h.env;
      for(const [slug,title,goal] of [['x-feed','X 信息跟进','整理每日公开信息'],['email-ops','邮箱跟进','处理新增消息'],['csdn-job','CSDN 草稿','整理技术文章草稿']])
        e.workstreams.createWorkstream({slug,title,goal,nextStep:'合成只在本地执行 '+slug,autonomy:'draft'});
      ui=await serve(h,ws);
      browser=await chromium.launch({executablePath:process.env.KITH_TEST_CHROMIUM||undefined,headless:true,args:['--disable-dev-shm-usage','--disable-gpu']});
      const page=await browser.newPage({viewport:{width:1350,height:900}});page.setDefaultTimeout(12000);
      const errors=[];page.on('pageerror',err=>errors.push(err.stack||err.message));
      await page.route('**/*',r=>r.request().url().startsWith(ui.origin+'/')?r.continue():r.abort());
      async function pair(){
        await page.goto(ui.origin+'/');
        if(await page.locator('#code').isVisible()){
          await page.locator('#code').fill(ui.sessions.issue());
          await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'配对并打开 Kith'}).click()]);
        }
        await page.locator('[data-view=work]').click();
        await page.locator('#work-heading').getByText('我交给 Kith 的事',{exact:true}).waitFor();
        await page.locator('#btn-show-workers').click();
        await page.locator('#work-office-heading').getByText('执行工位',{exact:true}).waitFor();
        assert.equal(await page.locator('.nav-item[data-view=goals]').count(),0);
        assert.equal(await page.locator('#view-work #goal-overview').count(),1);
        assert.equal(await page.locator('#view-work #worker-pool').count(),1);
        assert.equal(await page.locator('.nav-item[data-view=work]').getAttribute('aria-current'),'page');
        assert.equal(await page.locator('#work-office-heading').evaluate(el=>el===document.activeElement),true);
        await page.locator('#btn-show-tasks').click();
        assert.equal(await page.locator('#work-heading').evaluate(el=>el===document.activeElement),true);
        assert.equal(await page.locator('.goal-work-page').evaluate(el=>el.scrollTop),0);
        await page.locator('#btn-show-workers').click();
        assert.equal(await page.locator('.nav-item[data-view=work]').getAttribute('aria-current'),'page');
      }
      await pair();
      const worker=id=>page.locator('[data-worker-id="'+id+'"]');
      const goal=id=>page.locator('[data-overview-id="ws:'+id+'"]');
      const selectedWorker=id=>page.locator('[data-worker-detail="'+id+'"]');
      const selectedGoal=page.locator('#task-board-detail');
      async function selectGoal(slug){await goal(slug).locator('[data-select-task]').click();await selectedGoal.locator('[data-selected-overview-id="ws:'+slug+'"]').waitFor();}
      await worker('default').waitFor();
      assert.equal(await page.locator('#work-office [data-add-trigger],#work-office [name=timezone],#work-office [name=keyword]').count(),0);
      await worker('default').click();page.once('dialog',d=>d.accept());await selectedWorker('default').locator('[data-toggle-worker]').click();
      await worker('default').locator('[data-worker-state=disabled]').waitFor();
      assert.equal(e.store.workers.get('default').enabled,false);
      async function createWorker(name){
        await page.locator('#btn-add-worker').click();
        const editor=page.locator('.worker-edit-dialog');
        await editor.waitFor();await editor.locator('[name=name]').fill(name);await editor.locator('[name=role]').fill('社区信息整理');
        await editor.locator('[name=connection]').selectOption(pin.connectionId);
        await editor.locator('[name=model]').selectOption(pin.model);
        await editor.locator('[name=taskKind][value=workstream-step]').check();
        assert.equal(await editor.locator('[name=target],[name=time],[name=timezone],[name=scopeId]').count(),0);
        await editor.getByRole('button',{name:'保存 Worker'}).click();await editor.waitFor({state:'hidden'});
        const w=e.store.workers.list().find(w=>w.name===name);assert.ok(w);
        await worker(w.id).locator('[data-worker-state=available]').waitFor();
        return w;
      }
      const before=e.workstreams.listWorkstreams().length,w1=await createWorker('复用执行者 A');
      assert.equal(e.workstreams.listWorkstreams().length,before,'creating worker does not create goal');
      assert.equal(e.store.monitors.listPlans('x-feed').length,0);
      await page.locator('[data-view=work]').click();await page.getByRole('button',{name:'长期任务',exact:true}).click();await goal('x-feed').waitFor();await goal('csdn-job').waitFor();
      assert.equal(await page.locator('#goal-overview [data-worker-id]').count(),0);
      async function openTrigger(slug){
        await selectGoal(slug);const details=selectedGoal.locator('[data-goal-triggers]');
        if(!(await details.evaluate(el=>el.open)))await details.locator(':scope > summary').click();
        await details.locator('[data-add-trigger]').click();
        const form=page.locator('.goal-trigger-dialog');await form.waitFor();return form;
      }
      let trigger=await openTrigger('x-feed');
      await trigger.locator('[name=time]').fill('09:00');await trigger.locator('[name=timezone]').fill('Asia/Shanghai');
      await trigger.locator('[name=target]').fill('整理 X 新信息（合成）');
      await trigger.getByRole('button',{name:'保存触发条件'}).click();await trigger.waitFor({state:'hidden'});
      const daily=e.store.monitors.listPlans('x-feed').find(p=>p.kind==='scheduled_task');
      assert.equal(daily.scheduleLocalTime,'09:00');assert.equal(daily.scheduleTimeZone,'Asia/Shanghai');
      await selectedGoal.locator('.goal-trigger-summary').getByText(/每日 09:00/).waitFor();
      trigger=await openTrigger('email-ops');await trigger.locator('[name=kind]').selectOption('mail');
      await trigger.locator('[name=account]').selectOption('test-mail');
      await trigger.getByRole('button',{name:'保存触发条件'}).click();await trigger.waitFor({state:'hidden'});
      assert.equal(e.store.monitors.listPlans('email-ops').find(p=>p.kind==='builtin_email').target,'builtin:email:test-mail');
      trigger=await openTrigger('email-ops');await trigger.locator('[name=kind]').selectOption('event');
      await trigger.locator('[name=event]').selectOption('email.inbound');
      await trigger.locator('[name=keyword]').fill('面试通知（测试）');
      await trigger.getByRole('button',{name:'保存触发条件'}).click();await trigger.waitFor({state:'hidden'});
      const sub=e.store.subscriptions.listSubscriptions('email-ops').find(s=>s.eventType==='email.inbound');
      assert.equal(sub.source,'email');assert.equal(sub.matchPattern,'面试通知（测试）');
      await selectedGoal.locator('.goal-trigger-summary').getByText(/已登记/).waitFor();
      assert.match(await goal('x-feed').locator('.task-board-trigger').innerText(),/定时/);
      assert.match(await goal('email-ops').locator('.task-board-trigger').innerText(),/事件/);
      if(process.env.KITH_RECURRING_PLATFORM_SCREENSHOT){
        await page.locator('[data-board-close]').click();
        await page.locator('#toast-region .toast').waitFor({state:'hidden'});
        await page.locator('.goal-work-page').evaluate(e=>{e.scrollTop=0;});
        await page.screenshot({path:process.env.KITH_RECURRING_PLATFORM_SCREENSHOT,animations:'disabled'});
      }
      // Actual daily occurrence via owner manual trigger, not mock progress.
      await selectGoal('x-feed');const dailyDetails=selectedGoal.locator('[data-goal-triggers]');
      if(!(await dailyDetails.evaluate(el=>el.open)))await dailyDetails.locator(':scope > summary').click();
      await dailyDetails.locator('[data-trigger-run="'+daily.id+'"]').click();
      await until(()=>prompts.length===1);
      await goal('x-feed').locator('[data-goal-worker="'+w1.id+'"]').waitFor();
      const portrait=await goal('x-feed').locator('[data-goal-worker="'+w1.id+'"] svg').evaluate(el=>el.outerHTML);
      const timeline=page.locator('#task-timeline-dialog');
      const taskA=prompts[0].taskId,taskAButton=goal('x-feed').locator('[data-goal-task="'+taskA+'"]');
      await taskAButton.focus();await page.keyboard.press('Enter');await timeline.waitFor();
      await timeline.locator('[data-task-status=running]').waitFor();
      await timeline.locator('[data-timeline-kind=trigger]').getByText(/定时触发已记录/).waitFor();
      await timeline.locator('[data-timeline-kind=assigned]').getByText('Worker 已领取本次执行',{exact:true}).waitFor();
      assert.equal(await timeline.locator('[data-timeline-worker="'+w1.id+'"] svg').first().evaluate(el=>el.outerHTML),portrait);
      await page.keyboard.press('Tab');assert.equal(await timeline.evaluate(el=>el.contains(document.activeElement)),true);
      // Deliberately hold an actual owner goal read during Escape, then release
      // after a persisted title change. A stale/inert list must never eat focus.
      let readHeld=false;const releaseRead=Promise.withResolvers();
      await page.route('**/api/goals',async route=>{readHeld=true;await releaseRead.promise;await route.continue();});
      try{
        e.workstreams.updateWorkstream('x-feed',{title:'X 信息跟进（状态刷新）'});
        e.bus.emit('worker.updated',{});
        await until(()=>readHeld);
        await page.keyboard.press('Escape');await timeline.waitFor({state:'hidden'});
        assert.equal(await taskAButton.evaluate(el=>el===document.activeElement),true);
      }finally{releaseRead.resolve();await page.unroute('**/api/goals');}
      await goal('x-feed').getByText('X 信息跟进（状态刷新）',{exact:true}).waitFor();
      assert.equal(await taskAButton.evaluate(el=>el===document.activeElement),true);
      await goal('x-feed').locator('[data-goal-worker="'+w1.id+'"]').click();
      await worker(w1.id).locator('[data-worker-state=busy]').waitFor();
      assert.equal(e.store.tasks.getById(prompts[0].taskId).workerAssignment.workerId,w1.id);
      assert.equal(await selectedWorker(w1.id).locator('.worker-identity svg').evaluate(el=>el.outerHTML),portrait);
      await selectedWorker(w1.id).locator('[data-worker-trace="'+taskA+'"]').click();
      await timeline.locator('[data-task-status=running]').waitFor();
      await timeline.locator('.timeline-audit > summary').click();
      await timeline.locator('.timeline-audit').getByText(taskA,{exact:true}).waitFor();
      await timeline.locator('[data-timeline-close]').click();
      if(process.env.KITH_WORKER_DESKTOP_SCREENSHOT){await page.locator('#toast-region .toast').waitFor({state:'hidden'});await page.locator('.worker-page').evaluate(e=>e.scrollTop=0);await page.screenshot({path:process.env.KITH_WORKER_DESKTOP_SCREENSHOT,animations:'disabled'});}
      await selectedWorker(w1.id).locator('[data-worker-goal="ws:x-feed"]').click();await goal('x-feed').waitFor();
      // Synthetic webhook is real ingress into this goal, not a fake Worker assignment.
      const ingress=await page.request.post(ui.origin+'/api/workstreams/email-ops/events',{
        headers:{Origin:ui.origin},data:{eventId:'fixture-incoming-message',summary:'收到合成新消息',payload:{fixture:true}}});
      assert.ok(ingress.ok());assert.equal((await ingress.json()).accepted,true);
      await selectGoal('email-ops');await selectedGoal.getByText(/暂无空闲槽位/).waitFor();
      const queued=e.store.tasks.listActive().find(t=>t.scopeId==='ws:email-ops');
      assert.equal(queued.status,'queued');assert.equal(queued.workerAssignment,undefined);
      await goal('email-ops').locator('[data-goal-task="'+queued.id+'"]').click();
      await timeline.locator('[data-task-status=queued]').waitFor();
      await timeline.getByText(/暂无空闲槽位/).waitFor();
      assert.equal(await timeline.locator('.timeline-intro [data-timeline-worker]').count(),0);
      releases[0].resolve();await until(()=>prompts.length===2);
      // Realtime refresh must reflect a genuine assignment and remove queued blocker.
      await timeline.locator('[data-task-status=running]').waitFor();
      await timeline.locator('.timeline-intro [data-timeline-worker="'+w1.id+'"]').waitFor();
      await timeline.locator('[data-timeline-close]').click();
      await goal('email-ops').locator('[data-goal-worker="'+w1.id+'"]').waitFor();
      assert.equal(e.store.tasks.getById(prompts[1].taskId).workerAssignment.workerId,w1.id);
      assert.notEqual(prompts[0].scopeId,prompts[1].scopeId);
      await goal('email-ops').locator('[data-goal-worker="'+w1.id+'"]').click();
      await worker(w1.id).locator('[data-worker-state=busy]').waitFor();
      await selectedWorker(w1.id).locator('[data-worker-history] > summary').click();
      await selectedWorker(w1.id).locator('[data-worker-history-body] .worker-run').first().waitFor();
      releases[1].resolve();await until(()=>e.taskLane.activeRunCount()===0);
      await worker(w1.id).locator('[data-worker-state=available]').waitFor();
      assert.equal(e.store.workers.history(w1.id).filter(r=>r.finishedAt).length,2);
      page.once('dialog',d=>d.accept());await selectedWorker(w1.id).locator('[data-toggle-worker]').click();
      await worker(w1.id).locator('[data-worker-state=disabled]').waitFor();
      const w2=await createWorker('接替执行者 B');
      await page.locator('[data-view=work]').click();
      await selectGoal('csdn-job');await selectedGoal.locator('[data-goal-action=trigger]').click();await until(()=>prompts.length===3);
      await goal('csdn-job').locator('[data-goal-worker="'+w2.id+'"]').waitFor();
      const lastTask=prompts[2].taskId;assert.equal(e.store.tasks.getById(lastTask).workerAssignment.workerId,w2.id);
      await goal('csdn-job').locator('[data-goal-worker="'+w2.id+'"]').click();
      releases[2].resolve();await until(()=>e.taskLane.activeRunCount()===0);
      await worker(w2.id).locator('[data-worker-state=available]').waitFor();
      await selectedWorker(w2.id).locator('[data-edit-worker]').click();
      const edit=page.locator('.worker-edit-dialog');await edit.locator('[name=maxConcurrency]').fill('2');
      assert.equal(await edit.locator('[name=offerModel]').isChecked(),false,'old profile defaults to no offer');
      await edit.locator('[name=offerModel]').check();
      await edit.getByRole('button',{name:'保存 Worker'}).click();await edit.waitFor({state:'hidden'});
      assert.equal(e.store.workers.get(w2.id).maxConcurrency,2);
      assert.equal(e.store.workers.get(w2.id).offerModel,true);
      await selectedWorker(w2.id).getByText(/可为未指定模型的任务提供/).waitFor();
      await selectedWorker(w2.id).locator('[data-edit-worker]').click();
      assert.equal(await edit.locator('[name=offerModel]').isChecked(),true);
      await edit.locator('[name=connection]').selectOption('');
      assert.equal(await edit.locator('[name=offerModel]').isDisabled(),true);
      assert.equal(await edit.locator('[name=offerModel]').isChecked(),false);
      await edit.getByRole('button',{name:'保存 Worker'}).click();await edit.waitFor({state:'hidden'});
      assert.equal(e.store.workers.get(w2.id).model,undefined);
      assert.notEqual(e.store.workers.get(w2.id).offerModel,true);
      assert.equal(e.store.tasks.getById(lastTask).workerAssignment.workerRevision,w2.revision,'past assignment remains frozen');
      // Closing and reopening the actual task runtime and web server preserves identities and history.
      await page.goto('about:blank');await ui.web.stop();await h.reopen();e=h.env;ui=await serve(h,ws);
      await pair();await worker(w1.id).locator('[data-worker-state=disabled]').waitFor();
      await worker(w2.id).locator('[data-worker-state=available]').waitFor();
      assert.equal(e.store.workers.history(w1.id).length,2);assert.equal(e.store.workers.history(w2.id).length,1);
      await worker(w2.id).click();await selectedWorker(w2.id).locator('[data-worker-history] > summary').click();
      await selectedWorker(w2.id).locator('[data-worker-history-body] .worker-run').first().waitFor();
      // The exact same persisted task trace is available after reopening the runtime.
      const historyButton=selectedWorker(w2.id).locator('[data-worker-history-body] [data-worker-trace="'+lastTask+'"]');
      await historyButton.click();await timeline.locator('[data-task-status=done]').waitFor();
      await timeline.locator('[data-verification=receipt_only]').waitFor();
      await timeline.locator('.timeline-audit > summary').click();
      await timeline.locator('.timeline-audit').getByText(lastTask,{exact:true}).waitFor();
      if(process.env.KITH_TIMELINE_SCREENSHOT){await timeline.locator('.timeline-scroll').evaluate(e=>e.scrollTop=0);await page.screenshot({path:process.env.KITH_TIMELINE_SCREENSHOT,animations:'disabled'});}
      await timeline.locator('[data-timeline-close]').click();
      // A failed timeline request must clear the previous task rather than reuse its result.
      await page.route('**/api/tasks/'+lastTask+'/timeline',r=>r.fulfill({status:503,contentType:'application/json',body:'{"error":"fixture unavailable"}'}));
      await historyButton.click();await timeline.getByText(/无法读取当前任务/).waitFor();
      assert.equal(await timeline.locator('[data-task-status]').count(),0);
      await page.unroute('**/api/tasks/'+lastTask+'/timeline');await timeline.locator('[data-timeline-refresh]').click();
      await timeline.locator('[data-task-status=done]').waitFor();await timeline.locator('[data-timeline-close]').click();
      // Show the Work page itself at narrow viewport, with no fake worker online state.
      await page.setViewportSize({width:390,height:844});
      for(const [system,setting] of [['dark','light dark'],['light','light dark'],['dark','light'],['light','dark']]){
        await page.emulateMedia({colorScheme:system});await page.evaluate(v=>document.querySelector('meta[name=color-scheme]').setAttribute('content',v),setting);
        const contrast=await page.locator('#work-office button.btn:visible:enabled').evaluateAll(buttons=>{
          const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});
          function rgba(c){ctx.clearRect(0,0,1,1);ctx.fillStyle='transparent';ctx.fillStyle=c;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data];}
          function lum([r,g,b]){const l=x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;};return .2126*l(r)+.7152*l(g)+.0722*l(b);}
          return buttons.map(b=>{const s=getComputedStyle(b),a=rgba(s.backgroundColor),f=rgba(s.color),x=lum(a),y=lum(f);return {label:b.textContent.trim(),ratio:(Math.max(x,y)+.05)/(Math.min(x,y)+.05),opaque:a[3]===255&&f[3]===255};});
        });
        assert.ok(contrast.length>=5);
        for(const c of contrast)assert.ok(c.opaque&&c.ratio>=4.5,JSON.stringify(c));
      }
      assert.equal(await page.locator('#worker-pool').evaluate(e=>e.scrollWidth<=e.clientWidth+2),true);
      if(process.env.KITH_WORKER_SCREENSHOT){await page.locator('.worker-page').evaluate(e=>e.scrollTop=0);await page.screenshot({path:process.env.KITH_WORKER_SCREENSHOT,animations:'disabled'});}
      assert.deepEqual(errors,[],'no uncaught page errors');
    }finally{
      releases.forEach(r=>r.resolve());await browser?.close();await ui?.web.stop();await h.close();
    }
  });
});


test('real main chat tracking: owner approval and rejection, unknown action, restarted attempt and safe detail at 390px',async t=>{
  await withTempWs(async ws=>{
    let h,ui,browser,calls=0;
    const held=Promise.withResolvers();
    const engine={name:'synthetic',async createSession(o){return {sessionId:o.taskId,async prompt(){
      calls++;
      if(calls<=2){
        const decision=await o.onPermission({sessionId:o.taskId,toolName:'git_push',kind:'execute',title:'合成审批（不联网）',
          rawInput:{remote:'origin',branch:'synthetic',privateMarker:'PRIVATE_APPROVAL_BODY'},options:[{optionId:'allow',kind:'allow_once',name:'Allow'},{optionId:'deny',kind:'reject_once',name:'Deny'}]});
        return report('本地模拟权限返回；没有执行任何外部操作 PRIVATE_MODEL_REPORT');
      }
      if(calls===3){
        const e=h.env,task=e.store.tasks.getById(o.taskId);
        e.store.actions.reserve({id:'fixture-uncertain',scopeId:task.scopeId,taskId:task.id,platform:'x',account:'fixture-only',actionType:'publish',contentHash:task.id});
        e.store.actions.markAllReservedUncertain('仅合成的不确定操作台账；无真实外发');
        return report('模型报告完成 PRIVATE_MODEL_REPORT');
      }
      if(calls===4)await held.promise;
      return report('本地模拟执行回执');
    },async cancel(){},async close(){}};}};
    h=bootP0Harness(ws,{pinModel:()=>pin,engine});
    const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE||'playwright');
    try{
      let e=h.env;ui=await serve(h,ws);
      browser=await chromium.launch({executablePath:process.env.KITH_TEST_CHROMIUM||undefined,headless:true,args:['--disable-dev-shm-usage','--disable-gpu']});
      const page=await browser.newPage({viewport:{width:1280,height:850}});page.setDefaultTimeout(12000);
      const errors=[];page.on('pageerror',err=>errors.push(err.stack||err.message));await page.route('**/*',r=>r.request().url().startsWith(ui.origin+'/')?r.continue():r.abort());
      async function pairChat(){await page.goto(ui.origin+'/');if(await page.locator('#code').isVisible()){await page.locator('#code').fill(ui.sessions.issue());
        await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'配对并打开 Kith'}).click()]);}await page.locator('[data-view=chat]').click();}
      await pairChat();
      const diag=page.locator('#task-timeline-dialog'),goals=page.locator('#goals-dialog');
      const worker=id=>page.locator('[data-worker-id="'+id+'"]');
      async function active(id){const button=page.locator('[data-chat-task-link="'+id+'"]');await button.waitFor();await button.click();await diag.waitFor();}
      async function history(id,workerId='default'){
        await page.locator('[data-view=work]').click();await worker(workerId).click();const details=page.locator('[data-worker-detail="'+workerId+'"] [data-worker-history]');
        if(!(await details.evaluate(el=>el.open)))await details.locator(':scope > summary').click();
        await details.locator('[data-worker-trace="'+id+'"]').click();await diag.waitFor();
      }
      const launch=title=>e.tasks.dispatchTask({kind:'agent-job',title,scopeId:'main',payload:{},sideEffect:false}).task;
      for(const decision of ['approved','denied']){
        await page.locator('[data-view=chat]').click();
        const task=launch('合成待确认任务 '+decision);await until(()=>e.store.approvals.listPending().some(a=>a.taskId===task.id));
        const approval=e.store.approvals.listPending().find(a=>a.taskId===task.id);await active(task.id);
        await diag.locator('[data-task-status=waiting_approval]').waitFor();
        await diag.locator('[data-timeline-kind=approval]').first().waitFor();
        assert.doesNotMatch(await diag.innerText(),/PRIVATE_APPROVAL_BODY|git_push|PRIVATE_MODEL_REPORT/);
        assert.equal(await diag.locator('[data-ok],[data-no]').count(),0,'timeline does not bypass owner approval');
        await diag.locator('[data-timeline-approvals]').click();await diag.waitFor({state:'hidden'});await goals.waitFor();
        const control=goals.locator('['+(decision==='approved'?'data-ok':'data-no')+'="'+approval.id+'"]');
        await control.click();await until(()=>e.store.approvals.getById(approval.id)?.status===decision);
        await page.locator('#btn-close-goals').click();await until(()=>e.taskLane.activeRunCount()===0);
        await history(task.id);await diag.locator('[data-timeline-kind=approval]').filter({hasText:decision==='approved'?'已批准':'已拒绝'}).waitFor();
        assert.doesNotMatch(await diag.innerText(),/PRIVATE_APPROVAL_BODY|PRIVATE_MODEL_REPORT/);
        await diag.locator('[data-timeline-close]').click();
      }
      const unknown=launch('合成未知结果');await until(()=>e.taskLane.activeRunCount()===0&&e.store.tasks.getById(unknown.id).receipt);
      await history(unknown.id);await diag.locator('[data-verification=needs_review]').waitFor();
      assert.match(await diag.innerText(),/不会把未知结果当作成功/);
      assert.equal(await diag.locator('[data-retry-node],[data-ok],[data-no]').count(),0);
      assert.doesNotMatch(await diag.innerText(),/PRIVATE_MODEL_REPORT|fixture-only|fixture-uncertain/);
      await diag.locator('[data-timeline-close]').click();
      await page.locator('[data-view=chat]').click();
      const task=launch('合成可安全中断任务');await until(()=>calls===4);
      await active(task.id);await diag.locator('[data-task-status=running]').waitFor();
      await diag.locator('.timeline-intro [data-timeline-worker=default]').waitFor();
      const old=e.store.workers.get('default');e.store.workers.update(old.id,old.revision,{enabled:false});
      const replacement=e.store.workers.create({name:'合成接替者',role:'通用执行',enabled:true,maxConcurrency:1,mode:'general',model:{connectionId:pin.connectionId,model:pin.model}});
      await page.goto('about:blank');await ui.web.stop();const restart=h.reopen();held.resolve();await restart;e=h.env;ui=await serve(h,ws);
      await until(()=>calls===5&&e.taskLane.activeRunCount()===0);
      await pairChat();await history(task.id,replacement.id);
      await diag.locator('[data-verification=receipt_only]').waitFor();
      await diag.locator('[data-timeline-kind=assigned] [data-timeline-worker=default]').waitFor();
      await diag.locator('[data-timeline-kind=assigned] [data-timeline-worker="'+replacement.id+'"]').waitFor();
      await diag.getByText(/已中断/).first().waitFor();
      await page.setViewportSize({width:390,height:844});
      // Readable text/button contrast via actual screenshots' computed CSS, with both explicit themes.
      for(const [system,setting] of [['dark','light dark'],['light','light dark'],['light','dark'],['dark','light']]){
        await page.emulateMedia({colorScheme:system});await page.evaluate(v=>document.querySelector('meta[name=color-scheme]').setAttribute('content',v),setting);
        const contrast=await diag.locator('.timeline-heading h2,.timeline-verdict p,.timeline-event-content p,.status-badge,.btn:visible:enabled').evaluateAll(els=>{
          const c=document.createElement('canvas');c.width=c.height=1;const ctx=c.getContext('2d',{willReadFrequently:true});
          function rgb(color){ctx.clearRect(0,0,1,1);ctx.fillStyle='transparent';ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data];}
          function bg(el){for(let cur=el;cur;cur=cur.parentElement){const v=rgb(getComputedStyle(cur).backgroundColor);if(v[3]===255)return v;}return rgb(getComputedStyle(document.body).backgroundColor);}
          function l([r,g,b]){const v=x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;};return .2126*v(r)+.7152*v(g)+.0722*v(b);}
          return els.map(el=>{const a=bg(el),f=rgb(getComputedStyle(el).color),x=l(a),y=l(f);return {label:el.textContent.trim(),opaque:a[3]===255&&f[3]===255,ratio:(Math.max(x,y)+.05)/(Math.min(x,y)+.05)};});
        });
        for(const c of contrast)assert.ok(c.opaque&&c.ratio>=4.5,JSON.stringify(c));
      }
      assert.equal(await diag.locator('.timeline-scroll').evaluate(el=>el.scrollWidth<=el.clientWidth+2),true);
      await page.emulateMedia({colorScheme:'dark'});await page.evaluate(()=>document.querySelector('meta[name=color-scheme]').setAttribute('content','light dark'));
      await diag.locator('.timeline-scroll').evaluate(e=>e.scrollTop=0);
      if(process.env.KITH_TIMELINE_MOBILE_SCREENSHOT)await page.screenshot({path:process.env.KITH_TIMELINE_MOBILE_SCREENSHOT,animations:'disabled'});
      await page.keyboard.press('Escape');await diag.waitFor({state:'hidden'});
      assert.deepEqual(errors,[],'no uncaught page errors');
    }finally{held.resolve();await browser?.close();await ui?.web.stop();await h.close();}
  });
});

// The scene is a representation of production Worker rows, not demo actors.
test('real office layout maps four persisted Worker identities and real capacity to four selectable desks',async()=>{
  await withTempWs(async ws=>{
    const held=Promise.withResolvers(),prompts=[];
    const h=bootP0Harness(ws,{pinModel:()=>pin,admission:(task,active)=>modelAdmission({connections:[connection]},task,active),
      onPrompt:async({taskId})=>{prompts.push(taskId);await held.promise;return report('合成资料整理已提交回执');}});
    const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE||'playwright');
    let browser,ui;
    try{
      const e=h.env,defaultWorker=e.store.workers.get('default');
      e.store.workers.update(defaultWorker.id,defaultWorker.revision,{name:'Kai',role:'通用执行',enabled:false});
      const mira=e.store.workers.create({name:'Mira',role:'信息研究',enabled:true,maxConcurrency:1,mode:'general',taskKinds:['agent-job'],model:{connectionId:pin.connectionId,model:pin.model}});
      const nora=e.store.workers.create({name:'Nora',role:'邮件整理',enabled:true,maxConcurrency:2,mode:'general',taskKinds:['workstream-step'],model:{connectionId:pin.connectionId,model:pin.model}});
      // Existing persisted model reference is no longer in the active connection registry.
      const quinn=e.store.workers.create({name:'Quinn',role:'代码审查',enabled:true,maxConcurrency:1,mode:'general',taskKinds:['agent-job'],model:{connectionId:'old-unconfigured',model:'unavailable'}});
      const task=e.tasks.dispatchTask({kind:'agent-job',title:'汇总今日开源项目信息（合成）',payload:{},sideEffect:false}).task;
      await until(()=>prompts.includes(task.id));
      assert.equal(e.store.tasks.getById(task.id).workerAssignment.workerId,mira.id);
      // A durable claim without a mounted runtime is not an observed live task.
      const at=new Date().toISOString(),orphan={id:'fixture-unmounted-worker-run',scopeId:'main',kind:'workstream-step',title:'未挂载的旧执行（合成）',
        queueProfile:'workspace',status:'queued',idempotencyKey:'fixture-unmounted-worker-run',sideEffect:false,payloadJson:JSON.stringify({_model:pin}),createdAt:at,updatedAt:at};
      e.store.tasks.create(orphan);
      assert.ok(e.store.locks.acquireBatch(orphan.id,['worker:'+nora.id+':0'],60_000).acquired);
      assert.equal(e.lifecycle.claim(orphan,{assignment:{workerId:nora.id,workerName:nora.name,workerRole:nora.role,workerRevision:nora.revision,slot:0,assignedAt:at,model:pin}}).claimed,true);
      assert.equal(e.taskLane.activeTaskIds().has(orphan.id),false);
      ui=await serve(h,ws);
      browser=await chromium.launch({executablePath:process.env.KITH_TEST_CHROMIUM||undefined,headless:true,args:['--disable-dev-shm-usage','--disable-gpu']});
      const page=await browser.newPage({viewport:{width:1440,height:960}});page.setDefaultTimeout(12000);
      const errors=[];page.on('pageerror',err=>errors.push(err.message));
      await page.route('**/*',r=>r.request().url().startsWith(ui.origin+'/')?r.continue():r.abort());
      await page.goto(ui.origin+'/');
      if(await page.locator('#code').isVisible()){
        await page.locator('#code').fill(ui.sessions.issue());
        await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'配对并打开 Kith'}).click()]);
      }
      await page.locator('[data-view=work]').click();
      const station=id=>page.locator('[data-worker-id="'+id+'"]'),detail=page.locator('#worker-office-detail');
      await station(mira.id).locator('[data-worker-state=busy]').waitFor();
      assert.equal(await page.locator('.office-station').count(),4);
      assert.equal(await page.locator('.office-desk-art').count(),4);
      await page.locator('[data-worker-summary] [data-scheduler-state=running]').waitFor();
      await station(nora.id).locator('[data-worker-state=available]').waitFor();
      await station(nora.id).locator('.office-seat-unreconciled').getByText('1 个占用待核实',{exact:true}).waitFor();
      await station(nora.id).locator('.office-slot-count').getByText('1/2',{exact:true}).waitFor();
      await station(quinn.id).locator('[data-worker-state=unconfigured]').waitFor();
      await station('default').locator('[data-worker-state=disabled]').waitFor();
      await station(mira.id).locator('.office-seat-model').getByText(/Synthetic.*ACP.*fixture/).waitFor();
      await station(mira.id).locator('.office-seat-mode').getByText(/普通任务/).waitFor();
      e.store.schedulerControl.stopAll('fixture','test display only');
      await page.locator('#btn-refresh-workers').click();
      await page.locator('[data-worker-summary] [data-scheduler-state=stopped]').waitFor();
      await station(nora.id).locator('[data-worker-state=available][data-scheduler-state=stopped]').getByText(/调度已暂停/).waitFor();
      e.store.schedulerControl.resumeAll('fixture');
      await page.locator('#btn-refresh-workers').click();
      await page.locator('[data-worker-summary] [data-scheduler-state=running]').waitFor();
      await station(mira.id).focus();await page.keyboard.press('Enter');
      await detail.locator('[data-worker-detail="'+mira.id+'"]').waitFor();
      assert.equal(await station(mira.id).getAttribute('aria-pressed'),'true');
      await detail.getByText('汇总今日开源项目信息（合成）',{exact:true}).waitFor();
      assert.equal(await detail.locator('[data-worker-trace="'+task.id+'"]').count(),1);
      await detail.locator('.worker-run-facts').getByText(/Synthetic.*fixture.*连接版本 1/).waitFor();
      await detail.locator('.worker-config').getByText(mira.id,{exact:true}).waitFor();
      await detail.locator('.worker-config').getByText(/工位没有独立绑定记录/).waitFor();
      await station(mira.id).locator('.office-active-title').getByText('汇总今日开源项目信息（合成）',{exact:true}).waitFor();
      for(const [system,setting] of [['dark','light dark'],['light','light dark'],['light','dark'],['dark','light']]){
        await page.emulateMedia({colorScheme:system});await page.evaluate(v=>document.querySelector('meta[name=color-scheme]').setAttribute('content',v),setting);
        const contrast=await page.locator('.office-nameline strong,.office-seat-role,.office-seat-model,.office-seat-mode,.office-seat-idle,.office-seat-state,.office-slot-count,.office-active-title,.office-station-code,.office-room-head>span,.office-room-foot>span,.office-inspector-head>span').evaluateAll(els=>{
          const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});
          function lum([r,g,b]){const l=x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;};return .2126*l(r)+.7152*l(g)+.0722*l(b);}
          return els.map(el=>{const ancestors=[];for(let p=el;p;p=p.parentElement)ancestors.push(p);ctx.clearRect(0,0,1,1);ctx.fillStyle='#fff';ctx.fillRect(0,0,1,1);
            for(const p of ancestors.reverse()){ctx.fillStyle=getComputedStyle(p).backgroundColor;ctx.fillRect(0,0,1,1);}
            const bg=[...ctx.getImageData(0,0,1,1).data],style=getComputedStyle(el);ctx.fillStyle=style.color;ctx.fillRect(0,0,1,1);const fg=[...ctx.getImageData(0,0,1,1).data];
            const x=lum(bg),y=lum(fg);return {label:el.textContent.trim(),ratio:(Math.max(x,y)+.05)/(Math.min(x,y)+.05)};
          });
        });
        for(const c of contrast)assert.ok(c.ratio>=4.5,JSON.stringify(c));
      }
      await detail.locator('.office-inspector-head').click();
      await page.locator('#work-office-heading').evaluate(el=>el.scrollIntoView({block:'start'}));
      if(process.env.KITH_OFFICE_DESKTOP_SCREENSHOT)await page.screenshot({path:process.env.KITH_OFFICE_DESKTOP_SCREENSHOT,animations:'disabled'});
      await station(nora.id).click();await detail.locator('[data-worker-detail="'+nora.id+'"]').waitFor();
      await detail.locator('.worker-unreconciled').getByText('未挂载的旧执行（合成）',{exact:true}).waitFor();
      await detail.locator('.worker-unreconciled').getByText('未见活跃执行 · 占用待核实',{exact:true}).waitFor();
      assert.equal(await detail.locator('.worker-assigned:not(.worker-unreconciled) [data-worker-trace]').count(),0);
      await detail.locator('[data-worker-history]>summary').click();
      await detail.locator('[data-worker-history-body]').getByText('未见活跃执行 · 占用待核实',{exact:true}).waitFor();
      assert.equal(await station(mira.id).getAttribute('aria-pressed'),'false');
      assert.equal(await detail.locator('[data-worker-trace="'+task.id+'"]').count(),0);
      await detail.locator('[data-clear-worker]').click();await detail.getByText('选择一个工位',{exact:true}).waitFor();
      assert.equal(await station(nora.id).evaluate(el=>el===document.activeElement),true);
      await station(mira.id).click();await detail.locator('[data-worker-trace="'+task.id+'"]').click();
      const timeline=page.locator('#task-timeline-dialog');await timeline.locator('[data-task-status=running]').waitFor();
      await page.keyboard.press('Escape');await timeline.waitFor({state:'hidden'});
      await page.setViewportSize({width:390,height:844});await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});await page.evaluate(()=>document.querySelector('meta[name=color-scheme]').setAttribute('content','dark'));
      await station(nora.id).click();await detail.locator('[data-worker-detail="'+nora.id+'"]').waitFor();
      assert.equal(await page.locator('#worker-pool').evaluate(el=>el.scrollWidth<=el.clientWidth+2),true);
      for(const el of await page.locator('.office-station').all()){const b=await el.boundingBox();assert.ok(b.width>=44&&b.height>=44);}
      await page.locator('#work-office-heading').evaluate(el=>el.scrollIntoView({block:'start'}));
      if(process.env.KITH_OFFICE_MOBILE_SCREENSHOT)await page.screenshot({path:process.env.KITH_OFFICE_MOBILE_SCREENSHOT,animations:'disabled'});
      await page.route('**/api/workers',r=>r.fulfill({status:503,contentType:'application/json',body:'{"error":"fixture unavailable"}'}));
      await page.locator('#btn-refresh-workers').click();await page.locator('[data-worker-status]').getByText(/状态未知/).waitFor();
      assert.equal(await page.locator('.office-station').count(),0);assert.equal(await detail.locator('[data-worker-detail]').count(),0);
      await page.unroute('**/api/workers');await page.locator('#btn-refresh-workers').click();await station(mira.id).waitFor();
      // The advanced sandbox form is retained; its actual task is listed only
      // in the shared Task execution board (the fixture sandbox is synthetic).
      await page.setViewportSize({width:1280,height:850});await page.locator('[data-view=work]').click();
      await page.locator('#work-execution-details>summary').click();await page.locator('#work-tab-runs').click();
      await page.locator('#work-panel-runs .work-details>summary').click();
      await page.locator('#sbx-cmd').fill('echo kith-ui-fixture');await page.locator('#sandbox-form button[type=submit]').click();
      await until(()=>e.store.tasks.list(50).some(t=>t.kind==='sandbox'));
      const sandboxTask=e.store.tasks.list(50).find(t=>t.kind==='sandbox');
      await page.locator('[data-board-mode=runs][aria-pressed=true]').waitFor();assert.equal(await page.locator('[data-board-sandbox]').isChecked(),true);
      await page.locator('[data-run-id="'+sandboxTask.id+'"]').waitFor();assert.equal(await page.locator('#tasks-list').count(),0);
      assert.deepEqual(errors,[]);
    }finally{held.resolve();await browser?.close();await ui?.web.stop();await h.close();}
  });
});
