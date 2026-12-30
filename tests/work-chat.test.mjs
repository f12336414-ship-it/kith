import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';
import { createWorkChat, renderWorkMessage, workChatText } from '../web/work-chat.js';
import { until } from './wait-for.mjs';

function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'kith-work-chat-'));
  const store = createSqliteStorage(path.join(root, 'kith.db'), root);
  t.after(() => {
    store.close();
    rmSync(root, {recursive:true, force:true, maxRetries:5});
  });
  const ctx = new ChatContextManager({messageRepo: store.messages, maintenance: store.maintenance});
  return {ctx, ...store};
}

const receipt = { taskId:'task_1', scopeId:'ws:blog', status:'done', summary:'a'.repeat(600) };
const next = '\n\n```kith-next\n{"action":"wait","reason":"internal-only"}\n```';

test('Workstream chat keeps the public reply past 600 characters across replay, excluding private control data', t => {
  const {ctx,messages} = setup(t);
  const raw = receipt.summary + '\n\n### 核验结论\n**跨平台核对完毕**\npassword=not-for-display' + next;
  ctx.recordTaskReceiptToScope(receipt, raw);
  ctx.recordTaskReceiptToScope(receipt, 'retry');
  const records = messages.listRecent(60,'ws:blog');
  assert.equal(records.length,1);
  assert.equal(messages.listRecent(60,'ws:other').length,0);
  assert.equal(records[0].artifactPath,undefined);
  assert.match(records[0].content,/跨平台核对完毕/);
  assert.doesNotMatch(records[0].content,/kith-next|internal-only|not-for-display/);
  const html = renderWorkMessage(records[0],'12:00');
  assert.match(html,/<h5>核验结论<\/h5>/);
  assert.match(html,/<strong>跨平台核对完毕<\/strong>/);
  assert.doesNotMatch(html,/历史回执|后台任务回执/);
  assert.equal(messages.searchMessages({scopeId:'ws:blog',query:'跨平台核对完毕'}).length,1);
  ctx.recordTaskReceiptToScope({...receipt,taskId:'task_2',status:'failed',summary:'【博客园】执行失败'}, 'partial success');
  assert.match(messages.listRecent(1,'ws:blog')[0].content,/【博客园】执行失败/);
});

test('Workstream attachments retain searchable text and platform issues without indexing control blocks', t => {
  const {ctx,messages,maintenance} = setup(t);
  const raw = receipt.summary + '大'.repeat(1600) + '附件检索尾部' + next;
  const path = maintenance.offloadArtifact('task_1','result.md',raw);
  ctx.recordTaskReceiptToScope({...receipt,artifactPath:path,platformIssues:[{platform:'掘金',status:'blocked',detail:'待核实'}]},raw);
  const row = messages.listRecent(1,'ws:blog')[0];
  assert.equal(row.artifactPath,path);
  assert.match(renderWorkMessage(row,''),/查看完整内容/);
  assert.match(workChatText(maintenance.readArtifact(path)),/附件检索尾部$/);
  assert.match(messages.searchMessages({scopeId:'ws:blog',query:'附件检索尾部'})[0].content,/掘金·受阻/);
  assert.equal(messages.searchMessages({scopeId:'ws:blog',query:'internal-only'}).length,0);
  ctx.recordTaskReceiptToScope({...receipt,taskId:'task_3'},'a'.repeat(4088));
  const large = messages.listRecent(1,'ws:blog')[0];
  assert.equal(maintenance.readArtifact(large.artifactPath),'a'.repeat(4088));
});

test('Older receipts show a status, preserve safe Markdown, and signal a partial preview without exposing local paths', () => {
  const text = '### 结果\n  - [回执](file:///home/test/receipt.md)\n**完成** [文章](https://example.org/p)\n<img src=x>'.padEnd(587,'文')+'[文件](file:///';
  assert.equal(text.length,600);
  const msg = {role:'system',id:'task-receipt-task_old',content:'[后台任务回执 task_old | done] '+text};
  const html = renderWorkMessage(msg,'12:34');
  assert.match(html,/工位回执 · 已完成/);
  assert.match(html,/历史回执/);
  assert.match(html,/<li>回执<\/li>/);
  assert.match(html,/href="https:\/\/example.org\/p"/);
  assert.doesNotMatch(html,/file:|\/home|后台任务回执|<img/);
  assert.match(renderWorkMessage({...msg,role:'user'},''),/后台任务回执 task_old/);
  const failed = renderWorkMessage({...msg,content:'[后台任务回执 task_old | failed] Task tool budget exhausted.'},'');
  assert.match(failed,/receipt-failed/);
  assert.match(failed,/额度已用完/);
});

test('A pending send stays bound to its desk and an error restores the draft without resending', async () => {
  const sent = [], refreshed = [];
  let reject;
  const chat = createWorkChat({
    api: (_route,opts) => new Promise((_,fail)=>{sent.push(JSON.parse(opts.body));reject=fail;}),
    showToast() {}, render() {}, refresh: slug=>refreshed.push(slug),
  });
  const input = {value:'小窗消息'};
  const btn = {};
  const form = {dataset:{slug:'blog'},querySelector:s=>s==='textarea'?input:btn};
  const root = {querySelector:()=>form};
  const bind = () => chat.syncForm(root,{slug:'blog',title:'博客'},[]);
  bind();
  input.value='小窗消息';
  for(let i=0;i<2;i++) form.onsubmit({preventDefault(){}});
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '小窗消息');
  assert.equal(sent[0].scopeId, 'ws:blog');
  assert.equal(typeof sent[0].requestId, 'string');
  assert.ok(sent[0].requestId.length > 0);
  assert.match(chat.pendingHtml('blog',[]),/小窗消息/);
  assert.equal(chat.pendingHtml('other',[]),'');
  bind();
  assert.equal(btn.disabled,true);
  reject(Error('offline'));
  await until(()=>refreshed.length);
  bind();
  assert.equal(input.value,'小窗消息');
  assert.equal(btn.disabled,false);
  assert.deepEqual(refreshed,['blog']);
});
