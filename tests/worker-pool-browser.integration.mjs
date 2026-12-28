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
    createWorkerRoutes({workers:e.store.workers,connections:()=>[connection],activeTaskIds:()=>e.taskLane.activeTaskIds(),
      onChanged:()=>{e.taskLane.kick();e.bus.emit('worker.updated',{});}}),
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
        await page.locator('#view-work h2').getByText('Work',{exact:true}).waitFor();
      }
      await pair();
      const worker=id=>page.locator('[data-worker-id="'+id+'"]');
      const goal=id=>page.locator('[data-overview-id="ws:'+id+'"]');
      await worker('default').waitFor();
      assert.equal(await page.locator('#view-work [data-add-trigger],[name=timezone],[name=keyword]').count(),0);
      page.once('dialog',d=>d.accept());await worker('default').locator('[data-toggle-worker]').click();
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
      await page.locator('[data-view=goals]').click();await goal('x-feed').waitFor();
      assert.equal(await page.locator('#view-goals [data-worker-id]').count(),0);
      async function openTrigger(slug){
        const details=goal(slug).locator('[data-goal-triggers]');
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
      await goal('x-feed').locator('.goal-trigger-summary').getByText(/每日 09:00/).waitFor();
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
      await goal('email-ops').locator('.goal-trigger-summary').getByText(/已登记/).waitFor();
      // Actual daily occurrence via owner manual trigger, not mock progress.
      await goal('x-feed').locator('[data-trigger-run="'+daily.id+'"]').click();
      await until(()=>prompts.length===1);
      await goal('x-feed').locator('[data-goal-worker="'+w1.id+'"]').waitFor();
      await goal('x-feed').locator('[data-goal-worker="'+w1.id+'"]').click();
      await worker(w1.id).locator('[data-worker-state=busy]').waitFor();
      assert.equal(e.store.tasks.getById(prompts[0].taskId).workerAssignment.workerId,w1.id);
      await worker(w1.id).locator('[data-worker-goal="ws:x-feed"]').click();await goal('x-feed').waitFor();
      // Synthetic webhook is real ingress into this goal, not a fake Worker assignment.
      const ingress=await page.request.post(ui.origin+'/api/workstreams/email-ops/events',{
        headers:{Origin:ui.origin},data:{eventId:'fixture-incoming-message',summary:'收到合成新消息',payload:{fixture:true}}});
      assert.ok(ingress.ok());assert.equal((await ingress.json()).accepted,true);
      await goal('email-ops').getByText(/暂无空闲槽位/).waitFor();
      const queued=e.store.tasks.listActive().find(t=>t.scopeId==='ws:email-ops');
      assert.equal(queued.status,'queued');assert.equal(queued.workerAssignment,undefined);
      releases[0].resolve();await until(()=>prompts.length===2);
      await goal('email-ops').locator('[data-goal-worker="'+w1.id+'"]').waitFor();
      assert.equal(e.store.tasks.getById(prompts[1].taskId).workerAssignment.workerId,w1.id);
      assert.notEqual(prompts[0].scopeId,prompts[1].scopeId);
      await goal('email-ops').locator('[data-goal-worker="'+w1.id+'"]').click();
      await worker(w1.id).locator('[data-worker-state=busy]').waitFor();
      await worker(w1.id).locator('[data-worker-history] > summary').click();
      await worker(w1.id).locator('[data-worker-history-body] .worker-run').first().waitFor();
      releases[1].resolve();await until(()=>e.taskLane.activeRunCount()===0);
      await worker(w1.id).locator('[data-worker-state=available]').waitFor();
      assert.equal(e.store.workers.history(w1.id).filter(r=>r.finishedAt).length,2);
      page.once('dialog',d=>d.accept());await worker(w1.id).locator('[data-toggle-worker]').click();
      await worker(w1.id).locator('[data-worker-state=disabled]').waitFor();
      const w2=await createWorker('接替执行者 B');
      await page.locator('[data-view=goals]').click();
      await goal('csdn-job').locator('[data-goal-action=trigger]').click();await until(()=>prompts.length===3);
      await goal('csdn-job').locator('[data-goal-worker="'+w2.id+'"]').waitFor();
      const lastTask=prompts[2].taskId;assert.equal(e.store.tasks.getById(lastTask).workerAssignment.workerId,w2.id);
      await goal('csdn-job').locator('[data-goal-worker="'+w2.id+'"]').click();
      releases[2].resolve();await until(()=>e.taskLane.activeRunCount()===0);
      await worker(w2.id).locator('[data-worker-state=available]').waitFor();
      await worker(w2.id).locator('[data-edit-worker]').click();
      const edit=page.locator('.worker-edit-dialog');await edit.locator('[name=maxConcurrency]').fill('2');
      assert.equal(await edit.locator('[name=offerModel]').isChecked(),false,'old profile defaults to no offer');
      await edit.locator('[name=offerModel]').check();
      await edit.getByRole('button',{name:'保存 Worker'}).click();await edit.waitFor({state:'hidden'});
      assert.equal(e.store.workers.get(w2.id).maxConcurrency,2);
      assert.equal(e.store.workers.get(w2.id).offerModel,true);
      await worker(w2.id).getByText(/可为未指定模型的任务提供/).waitFor();
      await worker(w2.id).locator('[data-edit-worker]').click();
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
      await worker(w2.id).locator('[data-worker-history] > summary').click();
      await worker(w2.id).locator('[data-worker-history-body] .worker-run').first().waitFor();
      // Show the Work page itself at narrow viewport, with no fake worker online state.
      await page.setViewportSize({width:390,height:844});
      for(const [system,setting] of [['dark','light dark'],['light','light dark'],['dark','light'],['light','dark']]){
        await page.emulateMedia({colorScheme:system});await page.evaluate(v=>document.querySelector('meta[name=color-scheme]').setAttribute('content',v),setting);
        const contrast=await page.locator('#view-work button.btn:visible:enabled').evaluateAll(buttons=>{
          const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d',{willReadFrequently:true});
          function rgba(c){ctx.clearRect(0,0,1,1);ctx.fillStyle='transparent';ctx.fillStyle=c;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data];}
          function lum([r,g,b]){const l=x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;};return .2126*l(r)+.7152*l(g)+.0722*l(b);}
          return buttons.map(b=>{const s=getComputedStyle(b),a=rgba(s.backgroundColor),f=rgba(s.color),x=lum(a),y=lum(f);return {label:b.textContent.trim(),ratio:(Math.max(x,y)+.05)/(Math.min(x,y)+.05),opaque:a[3]===255&&f[3]===255};});
        });
        assert.ok(contrast.length>=5);
        for(const c of contrast)assert.ok(c.opaque&&c.ratio>=4.5,JSON.stringify(c));
      }
      assert.equal(await page.locator('#worker-pool').evaluate(e=>e.scrollWidth<=e.clientWidth+2),true);
      if(process.env.KITH_WORKER_SCREENSHOT)await page.screenshot({path:process.env.KITH_WORKER_SCREENSHOT,animations:'disabled'});
      assert.deepEqual(errors,[],'no uncaught page errors');
    }finally{
      releases.forEach(r=>r.resolve());await browser?.close();await ui?.web.stop();await h.close();
    }
  });
});
