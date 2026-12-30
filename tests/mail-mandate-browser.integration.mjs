// Uses a real locally installed Chromium; all accounts/tasks are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './mail-mandate-management-fixture.mjs';

test('真实 Chromium：目标草拟、一次确认授权、待我决定、停发核验、停止目标（没有旧规则 UI）',async t=>{
  const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE||'playwright');
  const h=await fixture(t,{browser:true});
  h.store.actions.reserve({id:'ui-uncertain',scopeId:'main',taskId:'synthetic-task',platform:'email',account:'owner@example.test',
    actionType:'send',contentHash:'synthetic-only',title:'test receipt',targetHint:'recipient@example.test'});
  h.store.actions.markAllReservedUncertain('synthetic SMTP uncertainty');
  h.store.localConstraints.upsert({scopeKey:'global',actionKey:'mail',effect:'ask',sourceText:'历史用户限制：发信须确认',sourceMessageId:'migration-fixture'});
  const browser=await chromium.launch({executablePath:process.env.KITH_TEST_CHROMIUM||undefined,headless:true,args:['--disable-dev-shm-usage','--disable-gpu']});
  t.after(()=>browser.close());
  const page=await browser.newPage();page.setDefaultTimeout(9000);
  page.on('pageerror',e=>t.diagnostic('page error: '+e.message));
  await page.route('**/*',r=>r.request().url().startsWith(h.origin+'/')?r.continue():r.abort());
  await page.goto(h.origin+'/');await page.locator('#code').fill(h.sessions.issue());
  await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'配对并打开 Kith'}).click()]);
  async function openCenter(){
    if(!(await page.locator('#view-goals').evaluate(el=>el.classList.contains('active'))))
      await page.locator('[data-view=goals]').click();
    await page.locator('#btn-open-goals').click();
  }
  await openCenter();
  const center=page.locator('.goal-center'),goals=page.locator('[data-goals]');
  await goals.getByText('还没有正在生效的目标授权',{exact:true}).waitFor();
  assert.equal(await center.locator('[data-perm-tab],[data-mode],[data-rule],[data-key],[data-grant]').count(),0);
  assert.equal(await center.locator('details[data-limit-details]').evaluate(e=>e.open),false);
  assert.equal(await center.locator('details[data-history-details]').evaluate(e=>e.open),false);
  const failMail=route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'synthetic temporarily unavailable'})});
  await page.route('**/api/mail-mandates',failMail);
  await goals.locator('[data-goals-reload]').click();
  await goals.getByText(/读取已交给 Kith 的事情失败/).waitFor();
  await page.unroute('**/api/mail-mandates',failMail);
  await goals.locator('[data-goals-reload]').click();
  await goals.getByText('还没有正在生效的目标授权',{exact:true}).waitFor();
  const intake=goals.locator('[data-goal-intake]');
  await intake.locator('[name=goal]').fill('停止发送邮件');
  await intake.getByRole('button',{name:'准备授权草稿'}).click();
  await goals.getByText(/不应创建新授权/).waitFor();
  await goals.locator('[data-open-limits]').click();
  await center.locator('[data-limit-details][open]').waitFor();
  assert.equal(h.store.mailMandates.list().length,0);
  await intake.locator('[name=goal]').fill('帮我在北京找到合适的工作');
  await intake.getByRole('button',{name:'准备授权草稿'}).click();
  await goals.getByText(/这个目标还没有可直接签发/).waitFor();
  assert.equal(h.store.mailMandates.list().length,0);
  await intake.getByRole('button',{name:'先聊聊'}).click();
  assert.match(await page.locator('#chat-input').inputValue(),/北京找到合适的工作/);
  assert.equal(h.chatTurns.length,0,'draft into chat does not send a user message');
  await openCenter();
  await page.locator('.goal-center').waitFor();
  const pending=page.locator('[data-decisions]');
  await pending.locator('[data-pending] pre').filter({hasText:'private draft'}).waitFor();
  assert.match(await pending.innerText(),/private@example.test/);
  assert.equal(await pending.locator('[data-grant]').count(),0);
  await pending.locator('[data-no]').click();
  await pending.getByText('目前没有需要你决定的操作。',{exact:true}).waitFor();
  h.offerApproval('next-synthetic-approval');
  await pending.locator('[data-ok=next-synthetic-approval]').waitFor();
  await pending.locator('[data-ok=next-synthetic-approval]').click();
  await pending.getByText('目前没有需要你决定的操作。',{exact:true}).waitFor();
  assert.equal(h.resolutions[1][1],'approved');

  const limits=center.locator('[data-limit-details]'),history=center.locator('[data-history-details]');
  await limits.locator('summary').first().click();
  await limits.getByText('历史用户限制：发信须确认',{exact:true}).waitFor();
  page.once('dialog',d=>d.accept());await limits.getByRole('button',{name:'解除这项限制'}).click();
  await limits.getByText(/没有额外执行限制/).waitFor();
  assert.equal(h.local.listActive().length,0);
  await limits.locator('summary').first().click();
  await history.locator('summary').first().click();
  const unknown=history.locator('[data-settle]');
  await unknown.locator('[name=status]').selectOption('confirmed');
  await unknown.locator('[name=evidence]').fill('Synthetic provider receipt; no actual send.');
  await unknown.getByRole('button',{name:'记录核验结果'}).click();
  await history.getByRole('status').filter({hasText:'不会触发重发'}).waitFor();
  assert.equal(h.store.actions.getById('ui-uncertain').evidenceSource,'user_reconcile');
  assert.equal(h.issuedTasks.length,0);
  await history.getByText(/已确认接收/).waitFor();
  await history.locator('summary').first().click();

  const text='给 first@example.test 和 second@example.test 发邮件汇报项目进展';
  await intake.locator('[name=goal]').fill(text);
  await intake.getByRole('button',{name:'准备授权草稿'}).click();
  const form=goals.locator('[data-create]'),preview=goals.locator('[data-preview]');
  assert.equal(await form.locator('[name=goal]').inputValue(),text);
  assert.match(await form.locator('[name=recipients]').inputValue(),/first@example.test, second@example.test/);
  assert.equal(await form.locator('[name=accountId]').inputValue(),'office');
  assert.equal(await form.locator('[name=sendMode]').inputValue(),'review');
  await form.getByRole('button',{name:'看看最终授权卡'}).click();
  await preview.locator('[data-issue]').waitFor();
  assert.match(await preview.innerText(),/每封先给我确认/);
  assert.equal(h.store.mailMandates.list().length,0);
  await preview.locator('[data-cancel-preview]').click();
  assert.equal(await preview.locator('[data-issue]').count(),0);
  await form.locator('[name=sendMode]').selectOption('automatic');
  await form.getByRole('button',{name:'看看最终授权卡'}).click();
  await preview.locator('[data-issue]').waitFor();
  await form.locator('[data-edit-boundaries] summary').click();
  await form.locator('[name=dailyLimit]').fill('2');
  assert.equal(await preview.locator('[data-issue]').count(),0);
  await form.getByRole('button',{name:'看看最终授权卡'}).click();
  await preview.getByRole('button',{name:'确认这份授权'}).click();
  await goals.getByText('授权已保存',{exact:true}).waitFor();
  const [m]=h.store.mailMandates.list();assert.equal(m.goal,text);assert.equal(m.dailyLimit,2);
  assert.deepEqual(m.recipients,['first@example.test','second@example.test']);
  await limits.locator('summary').first().click();await limits.getByRole('button',{name:'停止所有发信'}).click();
  await goals.getByText(/发信已暂停/).waitFor();
  assert.equal(h.local.listActive()[0].effect,'forbid');
  page.once('dialog',d=>d.accept());await limits.getByRole('button',{name:'解除这项限制'}).click();
  await goals.getByText(/满足边界及其他限制才可自动发/).waitFor();
  await limits.locator('summary').first().click();
  const card=goals.locator('[data-list] .goal-card');
  await card.getByRole('button',{name:'交给 Kith 处理一次'}).click();
  const run=card.locator('[data-dispatch]');await run.getByRole('checkbox',{name:'first@example.test',exact:true}).check();
  await run.getByRole('button',{name:'确认交给 Kith'}).click();
  await goals.getByRole('status').filter({hasText:'尚不代表邮件已发送'}).waitFor();
  assert.deepEqual(h.issuedTasks[0].payload.mailRequest.recipients,['first@example.test']);
  assert.equal(h.issuedTasks[0].payload.mailRequest.mandateId,m.id);
  await goals.getByRole('button',{name:'停止这项授权'}).click();
  await goals.locator('[data-ended] > summary').click();
  await goals.getByText('已停止',{exact:true}).waitFor();
  await goals.locator('[data-ended] > summary').click();
  assert.equal(h.store.mailMandates.list()[0].status,'revoked');

  await page.setViewportSize({width:390,height:844});
  const box=await center.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));
  assert.ok(box.scroll<=box.width+2,JSON.stringify(box));
  // Test real painted colors, not mere CSS variable names. Include explicit owner
  // themes that disagree with OS media preference and all enabled button variants.
  await limits.locator('summary').first().click();
  await limits.locator('[data-stop-mail]').waitFor();
  const themeCases=[
    {system:'dark',setting:'light dark'},
    {system:'light',setting:'light dark'},
    {system:'light',setting:'dark'},
    {system:'dark',setting:'light'},
  ];
  const variants=[goals.locator('[data-goal-intake] [type=submit]'),goals.locator('[data-goals-reload]'),limits.locator('[data-stop-mail]')];
  async function verifyContrast(){
    const colors=await center.locator('button.btn:visible:enabled').evaluateAll(buttons=>{
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      function rgba(color){
        ctx.clearRect(0,0,1,1);ctx.fillStyle='transparent';ctx.fillStyle=color;
        ctx.fillRect(0,0,1,1);return Array.from(ctx.getImageData(0,0,1,1).data);
      }
      function luminance([r,g,b]){
        const linear=v=>{v/=255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;};
        return .2126*linear(r)+.7152*linear(g)+.0722*linear(b);
      }
      return buttons.map(b=>{
        const css=getComputedStyle(b),bg=rgba(css.backgroundColor),fg=rgba(css.color),a=luminance(bg),f=luminance(fg);
        return {label:b.textContent.trim(),background:css.backgroundColor,color:css.color,
          opaque:bg[3]===255&&fg[3]===255,contrast:(Math.max(a,f)+.05)/(Math.min(a,f)+.05)};
      });
    });
    assert.ok(colors.length>=5);
    for(const c of colors)assert.ok(c.opaque&&c.contrast>=4.5,JSON.stringify(c));
  }
  for(const {system,setting} of themeCases){
    await page.emulateMedia({colorScheme:system});
    await page.evaluate(value=>document.querySelector('meta[name=color-scheme]').setAttribute('content',value),setting);
    // No artificial wait: controls must remain readable immediately after change.
    await verifyContrast();
    for(const button of variants){await button.hover();await verifyContrast();}
  }
  await page.emulateMedia({colorScheme:'dark'});
  await page.evaluate(()=>document.querySelector('meta[name=color-scheme]').setAttribute('content','light dark'));
  await limits.locator('summary').first().click();
  await page.locator('#goals-root').evaluate(el=>{el.scrollTop=0;});
  if(process.env.KITH_GOAL_SCREENSHOT)await page.screenshot({path:process.env.KITH_GOAL_SCREENSHOT,animations:'disabled'});
  // Old memory shortcut still opens the relevant detail, not the deleted matrix.
  await page.locator('#btn-close-goals').click();
  await page.setViewportSize({width:1200,height:900});
  // Only the unrelated memory page data is synthetic; its real UI shortcut opens the
  // same owner-goal component and actual permissions APIs.
  await page.route('**/api/memory',route=>route.fulfill({status:200,contentType:'application/json',
    body:JSON.stringify({projects:[],lessons:[],skills:[],core:'',inbox:''})}));
  const mem=page.locator('[data-view=memory]');
  if(await mem.count()){
    await mem.first().click();await page.locator('#mem-open-restrictions').click();
    await center.locator('[data-limit-details][open]').waitFor();
  }
});
