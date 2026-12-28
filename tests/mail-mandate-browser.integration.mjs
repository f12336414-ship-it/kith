// Optional real-browser integration; supply an installed Chromium and Playwright ESM module.
// No production dependency; no SMTP, personal profiles, or off-loopback network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './mail-mandate-management-fixture.mjs';

test('真实 Chromium：配对 → 设置 → 邮件委托 → 预览/显式签发 → 目标子集派单 → 撤销',async t=>{
  const {chromium}=await import(process.env.KITH_PLAYWRIGHT_MODULE||'playwright');
  const h=await fixture(t);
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
  await page.getByRole('button',{name:'邮件委托'}).click();
  await page.getByText('添加发信限制',{exact:true}).click();
  const limit=page.locator('[data-restrict]');
  await limit.locator('[name=accountId]').selectOption('office');
  await limit.getByText('立即生效').click();
  await page.locator('[data-restrictions] [data-lift]').waitFor();
  assert.equal(h.local.listActive()[0].mailTarget.account,'owner@example.test');
  page.once('dialog',d=>d.accept());
  await page.getByText('撤销此限制').click();
  await page.getByText('暂无显式邮件限制。',{exact:true}).waitFor();
  assert.equal(h.local.listActive().length,0);
  const unknown=page.locator('[data-settle]');
  await unknown.locator('[name=status]').selectOption('confirmed');
  await unknown.locator('[name=evidence]').fill('Checked a synthetic receipt; no network send.');
  await unknown.getByRole('button',{name:'记录人工核验'}).click();
  await page.getByRole('status').filter({hasText:'不会触发重发'}).waitFor();
  assert.equal(h.store.actions.getById('ui-uncertain').evidenceSource,'user_reconcile');
  assert.equal(h.issuedTasks.length,0);
  await page.getByText('新建邮件委托',{exact:true}).click();
  const create=page.locator('[data-create]');
  await create.locator('[name=accountId]').selectOption('office');
  await create.locator('[name=recipients]').fill('first@example.test, second@example.test');
  const expires=new Date(Date.now()+7*86400000).toISOString().slice(0,16);
  await create.locator('[name=expiresAt]').fill(expires);await create.getByText('预览委托').click();
  await page.locator('[data-issue]').waitFor();
  assert.equal(h.store.mailMandates.list().length,0);
  await create.locator('[name=dailyLimit]').fill('2');
  assert.equal(await page.locator('[data-issue]').count(),0);
  await create.getByText('预览委托').click();await page.getByRole('button',{name:'确认并签发此委托'}).click();
  const summary=page.locator('[data-list] summary');
  await summary.filter({hasText:'生效中'}).waitFor();await summary.click();
  const dispatch=page.locator('[data-dispatch]');await dispatch.getByLabel('first@example.test').check();
  await dispatch.locator('[name=objective]').fill('Synthetic exercise. No actual messages.');
  await dispatch.getByRole('button',{name:'派发邮件任务'}).click();
  await page.getByRole('status').filter({hasText:'派单不等于已发送'}).waitFor();
  assert.deepEqual(h.issuedTasks[0].payload.mailRequest.recipients,['first@example.test']);
  assert.equal(h.issuedTasks[0].payload.mailRequest.mandateId,h.store.mailMandates.list()[0].id);
  await summary.click();await page.getByRole('button',{name:'立即撤销委托'}).click();
  await page.locator('[data-list] summary').filter({hasText:'已撤销'}).waitFor();
  assert.equal(h.store.mailMandates.list()[0].status,'revoked');
});
