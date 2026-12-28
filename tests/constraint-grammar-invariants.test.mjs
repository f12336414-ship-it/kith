import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSqliteStorage } from '../dist/adapters/storage/sqlite-database.js';
import { parseLocalTighteningDirectives } from '../dist/domain/permissions/local-tightening-parser.js';
import { mergeActiveConstraints } from '../dist/runtime/memory/constraint-compaction.js';
import { parseConstraintClause, splitRuleClauses } from '../dist/runtime/memory/constraint-parser.js';
import { ChatContextManager } from '../dist/runtime/sessions/chat-context-manager.js';

const msg = (id, content, minutesAgo = 1) => ({
  id,
  sessionId: 's1',
  scopeId: 'main',
  role: 'user',
  content,
  createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
});

test('longest-match verb lexicon never splits 使用 as 使 + 用', () => {
  const c1 = parseConstraintClause('日报使用 A 方案', 'm1', 0);
  assert.equal(c1.isRule, true);
  assert.equal(c1.object, '日报');
  assert.equal(c1.value, 'a 方案');

  const merged = mergeActiveConstraints([], [
    msg('m1', '日报使用 A 方案，周报采用 B 方案', 5),
    msg('m2', '日报改用 C 方案', 3),
  ]);
  assert.ok(merged.constraints.some((c) => c.includes('日报改用 C 方案')), merged.constraints.join(' | '));
  assert.ok(merged.constraints.some((c) => c.includes('周报采用 B 方案')), merged.constraints.join(' | '));
  assert.ok(!merged.constraints.some((c) => c.includes('A 方案')), merged.constraints.join(' | '));
});

test('subject carry-over binds 日报不用 A 方案了，改用 C 方案 without ambiguity', () => {
  const clauses = splitRuleClauses('日报不用 A 方案了，改用 C 方案');
  assert.equal(clauses.length, 1);
  assert.equal(clauses[0], '日报改用 C 方案');

  const merged = mergeActiveConstraints([], [
    msg('m1', '日报用 A 方案，周报用 B 方案', 5),
    msg('m2', '日报不用 A 方案了，改用 C 方案', 3),
  ]);
  assert.ok(merged.constraints.some((c) => c.includes('日报改用 C 方案') && !c.includes('指代未明确')), merged.constraints.join(' | '));
  assert.ok(merged.constraints.some((c) => c.includes('周报用 B 方案')), merged.constraints.join(' | '));
  assert.ok(!merged.constraints.some((c) => c.includes('A 方案')), merged.constraints.join(' | '));
});

test('handles 改成 / 保持 / parenthetical and plus-sign values', () => {
  const m1 = mergeActiveConstraints([], [
    msg('m1', '日报改成 Markdown 表格，周报保持纯文本', 5),
    msg('m2', '周报改用 JSON 格式', 3),
  ]);
  assert.ok(m1.constraints.some((c) => c.includes('日报改成 Markdown 表格')), m1.constraints.join(' | '));
  assert.ok(m1.constraints.some((c) => c.includes('周报改用 JSON 格式')), m1.constraints.join(' | '));
  assert.ok(!m1.constraints.some((c) => c.includes('纯文本')), m1.constraints.join(' | '));

  const m2 = mergeActiveConstraints([], [
    msg('m1', '日报用 A 方案（含指标）', 5),
    msg('m2', '日报改为 C 方案 + 图表', 3),
  ]);
  assert.ok(m2.constraints.some((c) => c.includes('C 方案 + 图表')), m2.constraints.join(' | '));
  assert.ok(!m2.constraints.some((c) => c.includes('A 方案（含指标）')), m2.constraints.join(' | '));
});

test('questions, hypotheticals, and quoted examples never create or evict constraints', () => {
  const base = mergeActiveConstraints([], [msg('m1', '日报用 A 方案', 10)]).constraints;
  const after = mergeActiveConstraints(base, [
    msg('m2', '日报用 A 方案吗？', 5),
    msg('m3', '如果日报改用 C 方案会怎样？', 4),
    msg('m4', '他说："日报改用 D 方案"', 3),
  ]);
  assert.equal(after.constraints.length, 1);
  assert.ok(after.constraints[0].includes('日报用 A 方案'));
});

test('chained warm-turn revisions A -> C -> D reset warm session at every step', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kith-cg-'));
  const store = createSqliteStorage(path.join(dir, 'kith.db'), dir);
  try {
    const mgr = new ChatContextManager({ messageRepo: store.messages, maintenance: store.maintenance });
    store.messages.saveScopeContext({
      scopeId: 'main',
      constraints: ['[msg:m1] 日报用 A 方案'],
      summaryText: '',
      updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    });
    // Step 1: A -> C supersedes compacted constraint m1 -> resetWarm=true
    const r1 = mgr.resolveTurnScope('main', '日报改用 C 方案');
    assert.equal(r1.resetWarm, true);
    store.messages.append(msg('m2', '日报改用 C 方案', 2));

    // Step 2: C -> D supersedes UNCOMPACTED tail constraint m2 -> resetWarm MUST still be true!
    const r2 = mgr.resolveTurnScope('main', '日报改用 D 方案');
    assert.equal(r2.resetWarm, true);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main stop covers every mail scope even when known email workstreams match the action word', () => {
  const knownWorkstreams = [{slug:'office',platforms:['email']},{slug:'invoices',platforms:['email']}];
  const targets=(text,defaultScopeId)=>parseLocalTighteningDirectives(text,{defaultScopeId,knownWorkstreams})
    .map(d=>[d.scopeKey,d.actionKey,d.effect]);
  assert.deepEqual(targets('禁止自动发送邮件','main'),[['global','mail','ask']]);
  assert.deepEqual(targets('禁止发送邮件','main'),[['global','mail','forbid']]);
  assert.deepEqual(targets('禁止发送邮件','ws:office'),[['ws:office','mail','forbid']]);
  assert.deepEqual(targets('全局禁止发送邮件','ws:office'),[['global','mail','forbid']]);
});

test('trailing temporal adverbs normalize object cleanly and casual narrative chat creates 0 rules', () => {
  const m1 = mergeActiveConstraints([], [
    msg('m1', '日报用 A 方案，周报用 B 方案', 10),
    msg('m2', '日报以后改用 C 方案', 5),
  ]);
  assert.ok(m1.constraints.some((c) => c.includes('日报以后改用 C 方案')), m1.constraints.join(' | '));
  assert.ok(m1.constraints.some((c) => c.includes('周报用 B 方案')), m1.constraints.join(' | '));
  assert.ok(!m1.constraints.some((c) => c.includes('A 方案')), m1.constraints.join(' | '));

  const m2 = mergeActiveConstraints(m1.constraints, [msg('m3', '日报现在改为 D 方案', 2)]);
  assert.ok(m2.constraints.some((c) => c.includes('日报现在改为 D 方案')), m2.constraints.join(' | '));
  assert.ok(!m2.constraints.some((c) => c.includes('C 方案')), m2.constraints.join(' | '));

  const casual = ['我今天用 Python 写了个脚本', '我昨天用手机拍了张照', '他刚才用微信发给我了'];
  for (const line of casual) {
    assert.equal(parseConstraintClause(line, 'mc', 0).isRule, false, `Expected isRule=false for: ${line}`);
  }
  const casualMerged = mergeActiveConstraints([], casual.map((text, idx) => msg(`c${idx}`, text, 3 - idx)));
  assert.equal(casualMerged.constraints.length, 0, casualMerged.constraints.join(' | '));
});

test('mail stop commands stay in their workstream and never promote quoted, hypothetical or recipient-specific speech',()=>{
  const parse=text=>parseLocalTighteningDirectives(text,{defaultScopeId:'ws:office'});
  assert.deepEqual(parse('先别发邮件').map(r=>[r.scopeKey,r.effect]),[['ws:office','forbid']]);
  assert.deepEqual(parse('禁止自动发送邮件').map(r=>r.effect),['ask']);
  for(const text of ['假如我演示一下。先别发邮件。','她说：“先读这句话。别发邮件。”','不确定要不要暂停邮件','别给张三发邮件']) assert.deepEqual(parse(text),[]);
});
