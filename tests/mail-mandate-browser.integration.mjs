// Optional real-browser integration; supply an installed Chromium and Playwright ESM module.
// No production dependency; no SMTP, personal profiles, or off-loopback network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './mail-mandate-management-fixture.mjs';

test('真实 Chromium：唯一权限中心的五个页面、审批、限制、回执、高级规则、业务委托的完整流程',async t=>{
  const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE||'playwright');
  const h=await fixture(t,{browser:true});
  h.store.actions.reserve({id:'ui-uncertain',scopeId:'main',taskId:'synthetic-task',platform:'email',account:'owner@example.test',
    actionType:'send',contentHash:'synthetic-only',title:'test receipt',targetHint:'recipient@example.test'});
  h.store.actions.markAllReservedUncertain('synthetic SMTP uncertainty');
  const browser=await chromium.launch({executablePath:process.env.KITH_TEST_CHROMIUM||undefined,
    args:['--disable-dev-shm-usage','--disable-gpu'],headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(9000);
  page.on('pageerror',e=>t.diagnostic('page error: '+e.message));
  await page.route('**/*',r=>r.request().url().startsWith(h.origin+'/')?r.continue():r.abort());
  await page.goto(h.origin+'/');await page.locator('#code').fill(h.sessions.issue());
  await Promise.all([page.waitForNavigation({waitUntil:'load'}),page.getByRole('button',{name:'配对并打开 Kith'}).click()]);
  await page.locator('#btn-open-settings').click();
  await page.getByRole('button',{name:'权限中心'}).click();
  await page.locator('[data-perm-tab=mandates][aria-pressed=true]').waitFor();
  assert.equal(await page.locator('[data-sec=mailMandates]').count(),0);
  assert.equal(await page.locator('[data-key]').count(),0);
  await page.locator('[data-perm-tab=pending]').click();
  await page.locator('[data-pending] pre').filter({hasText:'private draft'}).waitFor();
  assert.match(await page.locator('[data-pending]').innerText(),/private@example.test/);
  assert.match(await page.locator('[data-pending]').innerText(),/检查内容/);
  assert.equal(await page.locator('[data-pending] [data-grant]').count(),0);
  await page.locator('[data-pending] [data-no]').click();
  await page.getByText('目前没有待确认操作',{exact:true}).waitFor();
  assert.equal(h.resolutions[0][1],'denied');
  // A newly queued approval appears in the open unified center via the real SSE stream.
  h.offerApproval('next-synthetic-approval');
  await page.locator('[data-pending] [data-no=next-synthetic-approval]').waitFor();
  await page.locator('[data-pending] [data-no=next-synthetic-approval]').click();
  await page.getByText('目前没有待确认操作',{exact:true}).waitFor();

  await page.locator('[data-perm-tab=restrictions]').click();
  const limit=page.locator('[data-restrict]');
  await limit.locator('[name=accountId]').selectOption('office');
  await limit.getByText('立即生效').click();
  await page.locator('[data-restrictions] [data-lift]').waitFor();
  assert.equal(h.local.listActive()[0].mailTarget.account,'owner@example.test');
  page.once('dialog',d=>d.accept());
  await page.getByText('撤销此限制').click();
  await page.getByText(/暂无显式执行限制/).waitFor();
  assert.equal(h.local.listActive().length,0);
  await page.locator('[data-perm-tab=records]').click();
  const unknown=page.locator('[data-settle]');
  await unknown.locator('[name=status]').selectOption('confirmed');
  await unknown.locator('[name=evidence]').fill('Checked a synthetic receipt; no network send.');
  await unknown.getByRole('button',{name:'记录人工核验'}).click();
  try { await page.getByRole('status').filter({hasText:'不会触发重发'}).waitFor(); }
  catch(e){ t.diagnostic(await page.locator('[data-perm-body]').innerText()); throw e; }
  assert.equal(h.store.actions.getById('ui-uncertain').evidenceSource,'user_reconcile');
  assert.equal(h.issuedTasks.length,0);
  await page.getByText('已确认接收',{exact:true}).waitFor();
  await page.locator('[data-perm-tab=advanced]').click();
  await page.locator('.perm-row').first().waitFor();
  await page.locator('.perm-tabs button').filter({hasText:'外发与回执'}).click();
  await page.locator('[data-rule=mail][data-field=notifications]').waitFor();
  assert.equal(await page.locator('[data-rule=mail][data-field=rules]').count(),0);
  const shellTab=page.locator('.perm-tabs button').filter({hasText:'命令与工具'});
  if(await shellTab.count())await shellTab.click();
  const rule=page.locator('select[data-field=rules][data-rule=unverifiedShell]');
  await rule.selectOption('deny');
  await page.getByRole('button',{name:'保存更改'}).click();
  await page.waitForFunction(()=>document.querySelector('.permission-center form button[type=submit]')?.disabled);
  assert.equal(h.settings.get().approvals.defaults.unverifiedShell,'deny');
  // A different owner session changes another rule before this UI can save its draft.
  const latest=h.settings.get().approvals;
  h.settings.update({approvals:{...latest,defaults:{...latest.defaults,shellRead:'deny'}}});
  await rule.selectOption('ask');
  const reload=page.getByRole('button',{name:'重新读取当前策略'});
  await reload.waitFor();
  assert.ok(await page.getByRole('button',{name:'保存更改'}).isDisabled());
  assert.equal(h.settings.get().approvals.defaults.unverifiedShell,'deny');
  page.once('dialog',d=>d.accept());
  await reload.click();
  await reload.waitFor({state:'hidden'});
  assert.equal(await rule.inputValue(),'deny');
  assert.equal(h.settings.get().approvals.defaults.shellRead,'deny');
  h.store.journal.append({time:new Date().toISOString(),taskId:'old-shell',scopeId:'main',rules:['unverifiedShell'],
    rule:'unverifiedShell',decision:'deny',source:'全局设置',notification:'push',notificationSource:'系统默认',reason:'synthetic'});
  await page.locator('[data-mode=allowAll]').click();
  await page.getByText(/新增自动执行 1/, {exact:false}).waitFor();
  let warning='';
  page.once('dialog',d=>{warning=d.message();return d.dismiss();});
  await page.getByRole('button',{name:'保存更改'}).click();
  assert.match(warning,/deny\/ask/);
  assert.match(warning,/独立本地执行禁令/);
  assert.ok(!h.settings.get().approvals.allowAll);
  await page.getByRole('button',{name:'撤销草稿'}).click();


  await page.locator('[data-perm-tab=mandates]').click();
  await page.getByText('新建邮件委托',{exact:true}).click();
  const create=page.locator('[data-create]');
  await create.locator('[name=accountId]').selectOption('office');
  await create.locator('[name=recipients]').fill('first@example.test, second@example.test');
  const expires=new Date(Date.now()+7*86400000).toISOString().slice(0,16);
  await create.locator('[name=expiresAt]').fill(expires);await create.getByText('预览委托').click();
  await page.locator('[data-issue]').waitFor();
  assert.equal(h.store.mailMandates.list().length,0);
  await page.locator('[data-cancel-preview]').click();
  assert.equal(await page.locator('[data-issue]').count(),0);
  await create.getByText('预览委托').click();
  await page.locator('[data-issue]').waitFor();
  await create.locator('[name=dailyLimit]').fill('2');
  assert.equal(await page.locator('[data-issue]').count(),0);
  await create.getByText('预览委托').click();await page.getByRole('button',{name:'确认并签发此委托'}).click();
  const summary=page.locator('[data-list] summary');
  await summary.filter({hasText:'已签发'}).waitFor();await summary.click();
  const dispatch=page.locator('[data-dispatch]');await dispatch.getByLabel('first@example.test').check();
  await dispatch.locator('[name=objective]').fill('Synthetic exercise. No actual messages.');
  await dispatch.getByRole('button',{name:'派发邮件任务'}).click();
  await page.getByRole('status').filter({hasText:'派单不等于已发送'}).waitFor();
  assert.deepEqual(h.issuedTasks[0].payload.mailRequest.recipients,['first@example.test']);
  assert.equal(h.issuedTasks[0].payload.mailRequest.mandateId,h.store.mailMandates.list()[0].id);
  await summary.click();await page.getByRole('button',{name:'立即撤销委托'}).click();
  await page.locator('[data-list] summary').filter({hasText:'已撤销'}).waitFor();
  assert.equal(h.store.mailMandates.list()[0].status,'revoked');

  // A narrow, dark viewport must retain all five functional tabs without overflowing
  // the content pane; the separate settings category is intentionally absent.
  await page.emulateMedia({colorScheme:'dark'});
  await page.setViewportSize({width:390,height:844});
  await page.locator('[data-perm-tab=restrictions]').click();
  await page.locator('[data-restrict]').waitFor();
  assert.equal(await page.locator('[data-perm-tab]').count(),5);
  const layout=await page.locator('[data-perm-body]').evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));
  assert.ok(layout.scroll<=layout.width+2,JSON.stringify(layout));
});
